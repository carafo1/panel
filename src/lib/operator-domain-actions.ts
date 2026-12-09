/**
 * Operator actions on a customer's domain, for the console's domain page.
 * Each reuses an existing library function; no new registrar call is made.
 * Every action needs a written reason and is audited with the acting operator.
 *
 *   recheck_verification  run the ownership check now (TXT challenge, platform
 *                         evidence, our nameservers) — lib/domain-verification
 *   mark_verified         SUPER ADMIN ONLY, for support cases where the owner
 *                         proved control another way. Refused while another
 *                         account references the zone.
 *   resend_reminder       email + notify the owner of the expiry now
 *                         (registrar-managed domains with an expiry date)
 *   set_auto_renew        billed auto-renew on/off, as the customer's own
 *                         toggle (registrar-side auto-renew stays off)
 *   sync_registrar        refresh status, expiry and nameservers from the
 *                         registrar (registrar-managed only)
 */
import { db } from '@/lib/db'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import { isRegistrarManaged } from '@/lib/domain-ownership'
import { markClaimVerified, proveDomainControl, zoneReferencedByOtherAccount } from '@/lib/domain-verification'
import { dynadotService } from '@/lib/dynadot-service'
import { getDomainInfo } from '@/lib/dynadot'
import { REASON_MAX, REASON_MIN, type ActionOutcome, type Actor } from '@/lib/operator-website-actions'

export const DOMAIN_ACTIONS = ['recheck_verification', 'mark_verified', 'resend_reminder', 'set_auto_renew', 'sync_registrar'] as const
export type DomainAction = (typeof DOMAIN_ACTIONS)[number]

export type DomainActionOutcome = ActionOutcome & { body: ActionOutcome['body'] & { verified?: boolean; autoRenew?: boolean } }

const DAY = 86_400_000
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const done = (message: string, extra: Partial<DomainActionOutcome['body']> = {}): DomainActionOutcome => ({
  status: 200,
  body: { success: true, message, ...extra },
})
const refuse = (status: number, error: string, code?: string): DomainActionOutcome => ({
  status,
  body: { success: false, error, ...(code ? { code } : {}) },
})

/** Same mapping as the customer's sync (api/domains/[id]/sync). */
function mapRegistrarStatus(s: string, current: string): string {
  const lower = s.toLowerCase()
  if (lower.includes('active') || lower.includes('ok')) return 'active'
  if (lower.includes('expired')) return 'expired'
  if (lower.includes('transfer')) return 'transferring'
  if (lower.includes('pending')) return 'pending'
  return current
}

export async function runDomainAction(input: {
  domainId: string
  action: DomainAction
  reason: string
  enabled?: unknown
  actor: Actor
  req: Request
}): Promise<DomainActionOutcome> {
  const { domainId, action, actor, req } = input
  const reason = input.reason.trim().slice(0, REASON_MAX)
  if (reason.length < REASON_MIN) return refuse(400, 'A reason is required for every operator action on a domain.')

  const domain = await db.domain.findUnique({
    where: { id: domainId },
    select: {
      id: true, userId: true, name: true, status: true, provider: true, registrar: true, externalId: true,
      expiresAt: true, autoRenew: true, nameservers: true,
      user: { select: { email: true } },
      verification: { select: { verified: true, verificationCode: true } },
    },
  })
  if (!domain) return refuse(404, 'Domain not found')
  if (domain.status === 'deleted') return refuse(409, 'This domain was removed from the panel.')

  const managed = isRegistrarManaged(domain)
  const log = (act: string, status: 'success' | 'failed', message: string) =>
    db.domainLog
      .create({ data: { domainId: domain.id, userId: actor.userId, action: act, status, message: `${message} (operator ${actor.email}: ${reason})` } })
      .catch(() => {})

  let outcome: DomainActionOutcome
  try {
    outcome = await perform()
  } catch (error) {
    console.error(`[operator-domain] ${action} ${domainId} failed:`, error)
    outcome = refuse(500, 'The action failed on the server. Nothing else was changed.')
  }

  await logAudit({
    userId: actor.userId,
    action: `admin.domain.${action}`,
    resource: 'domain',
    resourceId: domain.id,
    req,
    status: outcome.body.success ? 'success' : 'failure',
    metadata: {
      reason,
      name: domain.name,
      owner: domain.userId,
      ownerEmail: domain.user.email,
      result: outcome.body.message ?? outcome.body.error,
      ...(action === 'set_auto_renew' ? { enabled: input.enabled } : {}),
    },
  }).catch(() => {})
  return outcome

  async function perform(): Promise<DomainActionOutcome> {
    const d = domain!
    switch (action) {
      case 'recheck_verification': {
        if (managed) return refuse(409, 'This domain is registered through our registrar account; it needs no verification.')
        if (d.status === 'active' && d.verification?.verified) return refuse(409, 'This domain is already verified.')
        const proof = await proveDomainControl(d.userId, d.name, { code: d.verification?.verificationCode })
        if (proof.verified && proof.method) {
          await markClaimVerified(d.id, d.userId, d.name, proof.method)
          await log('verify_recheck', 'success', `Verification re-checked: verified (${proof.method})`)
          return done(`Verified (${proof.method}). The domain is now active.`, { verified: true })
        }
        await log('verify_recheck', 'failed', `Verification re-checked: not verified`)
        return done(proof.reason || 'Not verified yet.', { verified: false })
      }

      case 'mark_verified': {
        if (actor.role !== 'super_admin') return refuse(403, 'Only a super admin can mark a domain verified by hand.')
        if (managed) return refuse(409, 'This domain is registered through our registrar account; it needs no verification.')
        if (d.status === 'active' && d.verification?.verified) return refuse(409, 'This domain is already verified.')
        if (await zoneReferencedByOtherAccount(d.userId, d.name)) {
          return refuse(409, 'Another account also uses this domain. Resolve which account owns it before marking it verified.', 'contested')
        }
        await markClaimVerified(d.id, d.userId, d.name, 'operator')
        await log('verify_manual', 'success', 'Marked verified by hand')
        return done(`${d.name} marked verified and active.`, { verified: true })
      }

      case 'resend_reminder': {
        if (!managed) return refuse(409, 'Expiry reminders are only for domains registered through us; external domains renew at their own registrar.')
        if (!d.expiresAt) return refuse(409, 'This domain has no expiry date on record. Sync it from the registrar first.')
        const daysLeft = Math.ceil((d.expiresAt.getTime() - Date.now()) / DAY)
        const when = daysLeft < 0 ? `expired ${-daysLeft} day${daysLeft === -1 ? '' : 's'} ago` : daysLeft <= 1 ? 'expires tomorrow' : `expires in ${daysLeft} days`
        const title = `${d.name} ${when}`
        const message = `${d.name} ${when} (${d.expiresAt.toDateString()}).${d.autoRenew ? ' Auto-renew is on: pay the renewal invoice before then.' : ' Auto-renew is off: renew it from Domains to keep it.'}`
        await createNotification({ userId: d.userId, title, message, type: 'warning', link: '/?tab=domains' }).catch(() => {})
        const sent = await sendEmail({ to: d.user.email, subject: title, html: `<p>${escapeHtml(message)}</p><p>Manage it under Domains in your control panel.</p>` }).catch(() => null)
        const delivered = (sent as { success?: boolean } | null)?.success !== false && sent !== null
        await db.domainLog
          .create({
            data: {
              domainId: d.id, userId: actor.userId, action: 'expiry_reminder_manual', status: delivered ? 'success' : 'failed',
              message: `Expiry reminder re-sent by operator ${actor.email}: ${reason}`,
              metadata: JSON.stringify({ daysLeft, expiresAt: d.expiresAt.toISOString(), emailed: delivered }),
            },
          })
          .catch(() => {})
        return done(delivered ? `Reminder sent to ${d.user.email} (in the panel and by email).` : 'Reminder shown in the panel; the email could not be sent. Check the mail settings.')
      }

      case 'set_auto_renew': {
        if (typeof input.enabled !== 'boolean') return refuse(400, 'enabled (true or false) is required.')
        if (!managed) return refuse(409, 'Only a domain registered through us can be renewed (and billed) here.')
        if (d.autoRenew === input.enabled) return refuse(409, `Auto-renew is already ${input.enabled ? 'on' : 'off'}.`)
        // As the customer's toggle: the registrar's unbilled auto-renew stays off.
        try {
          await dynadotService.disableAutoRenew(d.name)
        } catch (err) {
          console.error('[operator-domain] registrar auto-renew not confirmed off:', err instanceof Error ? err.message : err)
        }
        await db.domain.update({ where: { id: d.id }, data: { autoRenew: input.enabled } })
        await log('auto_renew', 'success', input.enabled ? 'Auto-renew turned on' : 'Auto-renew turned off')
        return done(input.enabled ? 'Auto-renew is on: a renewal invoice is raised before expiry.' : 'Auto-renew is off.', { autoRenew: input.enabled })
      }

      case 'sync_registrar': {
        if (!managed) return refuse(409, 'Only domains registered through us can be synced from the registrar.')
        let info: Awaited<ReturnType<typeof getDomainInfo>>
        try {
          info = await getDomainInfo(d.name)
        } catch (err) {
          await log('sync', 'failed', 'Registrar sync failed')
          console.error('[operator-domain] sync failed:', err instanceof Error ? err.message : err)
          return refuse(502, 'The registrar could not be reached or is not configured. Nothing was changed.', 'registrar_unavailable')
        }
        const status = mapRegistrarStatus(info.status, d.status)
        const expiresAt = info.expiry ? new Date(info.expiry) : d.expiresAt
        const nameservers = info.nameservers.length ? JSON.stringify(info.nameservers) : d.nameservers
        await db.domain.update({ where: { id: d.id }, data: { status, expiresAt, nameservers } })
        await log('sync', 'success', `Synced from the registrar: ${status}, expires ${expiresAt ? expiresAt.toDateString() : 'unknown'}`)
        return done('Synced from the registrar.')
      }
    }
  }
}
