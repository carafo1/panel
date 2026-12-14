/**
 * Changing the account email address.
 *
 * The new address is NOT applied when the customer asks for it. A request
 * (EmailChangeRequest) holds it; a single-use link goes to the NEW address and
 * a notice to the OLD one. Only opening the link applies the change, so:
 *   - a typo cannot lock the customer out of their own account, and
 *   - someone with a stolen session (who already had to know the password and
 *     2FA code to ask) still cannot move the account to their own mailbox
 *     without the old owner being told first.
 * Only a SHA-256 of the token is stored. Links expire after 24 hours.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { panelBaseUrl } from '@/lib/brand-config'
import { sendEmail, escapeHtml } from '@/lib/email'
import { invalidateUserAuthCache } from '@/lib/auth'
import { securityNoticeHtml } from '@/lib/security-notices'

export const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000

export const hashToken = (token: string) => crypto.createHash('sha256').update(token, 'utf8').digest('hex')

/** Create (or replace) the pending change and email both addresses. */
export async function requestEmailChange(user: { id: string; email: string; name: string }, newEmail: string): Promise<void> {
  const taken = await db.user.findUnique({ where: { email: newEmail }, select: { id: true } })
  if (taken) {
    // Do not reveal that the address has an account; nothing is sent to it,
    // the request simply cannot complete. The old address still gets the
    // notice, so an attacker probing addresses is visible to the owner.
    await db.emailChangeRequest.deleteMany({ where: { userId: user.id } })
  } else {
    const token = crypto.randomBytes(32).toString('hex')
    await db.emailChangeRequest.upsert({
      where: { userId: user.id },
      create: { userId: user.id, newEmail, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS) },
      update: { newEmail, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS), createdAt: new Date() },
    })
    const url = `${panelBaseUrl()}?email_change=${token}`
    await sendEmail({
      to: newEmail,
      subject: 'Confirm your new {{brand}} email address',
      html: `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;font-size:15px;line-height:1.6">
<h1 style="font-size:20px">Confirm your new email address</h1>
<p>Hi ${escapeHtml(user.name || 'there')},</p>
<p>You asked to use this address for your {{brand}} account. Open the link below to confirm. Until you do, your account keeps its current address.</p>
<p style="text-align:center;margin:28px 0"><a href="${escapeHtml(url)}" style="background:#706fd3;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;display:inline-block">Confirm email address</a></p>
<p style="color:#6b7280;font-size:13px">The link works once and expires in 24 hours. If you did not ask for this, ignore this email.</p>
</div>`,
      text: `Confirm your new {{brand}} email address: ${url}\n\nThe link works once and expires in 24 hours.`,
    }).catch((err) => console.error('[email-change] confirmation email failed:', err instanceof Error ? err.message : err))
  }

  await sendEmail({
    to: user.email,
    subject: 'Security notice: email address change requested',
    html: securityNoticeHtml(
      user.name,
      'Email address change requested',
      `Someone signed in to your account asked to change its email address to ${newEmail}. The change only happens if the link sent to that address is opened.`
    ),
    text: `Someone asked to change your {{brand}} account email to ${newEmail}. If this was not you, change your password and contact support.`,
  }).catch((err) => console.error('[email-change] notice failed:', err instanceof Error ? err.message : err))
}

export type ConfirmResult =
  | { ok: true; userId: string; oldEmail: string; newEmail: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'taken' }

/** Apply a pending change from its emailed token. Single use. */
export async function confirmEmailChange(token: string): Promise<ConfirmResult> {
  if (!/^[a-f0-9]{64}$/.test(token)) return { ok: false, reason: 'invalid' }
  const req = await db.emailChangeRequest.findFirst({ where: { tokenHash: hashToken(token) } })
  if (!req) return { ok: false, reason: 'invalid' }
  if (req.expiresAt <= new Date()) {
    await db.emailChangeRequest.deleteMany({ where: { id: req.id } })
    return { ok: false, reason: 'expired' }
  }
  const user = await db.user.findUnique({ where: { id: req.userId }, select: { id: true, email: true, name: true } })
  if (!user) return { ok: false, reason: 'invalid' }

  try {
    await db.$transaction(async (tx) => {
      // Single use: the delete must hit exactly this request.
      const { count } = await tx.emailChangeRequest.deleteMany({ where: { id: req.id, tokenHash: req.tokenHash } })
      if (count !== 1) throw new Error('used')
      await tx.user.update({ where: { id: user.id }, data: { email: req.newEmail, emailVerified: true } })
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg === 'used') return { ok: false, reason: 'invalid' }
    if (/Unique constraint/i.test(msg)) {
      await db.emailChangeRequest.deleteMany({ where: { id: req.id } }).catch(() => {})
      return { ok: false, reason: 'taken' }
    }
    throw err
  }
  invalidateUserAuthCache(user.id)

  await sendEmail({
    to: user.email,
    subject: 'Security notice: your email address was changed',
    html: securityNoticeHtml(user.name, 'Your email address was changed', `Your {{brand}} account now uses ${req.newEmail}. This address will no longer receive account email.`),
    text: `Your {{brand}} account email was changed to ${req.newEmail}. If this was not you, contact support immediately.`,
  }).catch(() => {})

  return { ok: true, userId: user.id, oldEmail: user.email, newEmail: req.newEmail }
}
