/**
 * Domain expiry: reminders and BILLED auto-renewal.
 *
 * Registrar-side auto-renew renews at our expense whether or not the customer
 * ever pays, so it stays off (see /api/domains/:id/auto-renew). Instead this
 * sweep, run hourly by the worker:
 *
 *   1. reminds the owner at 30, 7 and 1 day(s) before expiry (in-app + email)
 *      and emits the `domain.expiring` webhook event, once per stage per
 *      expiry date;
 *   2. for domains with auto-renew on, raises ONE renewal order + invoice per
 *      expiry date (createDomainOrder kind 'renew', invoice only), settles it
 *      from wallet credit when the balance covers it, and fulfils it — the
 *      registrar is called only for a paid order (fulfilDomainOrderForInvoice);
 *      otherwise the customer is asked to pay the invoice before expiry.
 *
 * Idempotent: reminders are keyed on (stage, expiresAt) in DomainLog and
 * renewal orders on `autoRenewFor` = expiresAt in the order metadata, so a
 * re-run (or two overlapping runs) never double-notifies or double-bills.
 */
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import { emitWebhookEvent } from '@/lib/webhook-delivery'
import { createDomainOrder, maxRenewYears } from '@/lib/domain-checkout'
import { applyCreditToInvoice } from '@/lib/credit'
import { fulfilDomainOrderForInvoice } from '@/lib/invoices'
import { formatDay } from '@/lib/format-day'

const DAY = 24 * 60 * 60 * 1000

/** Reminder stages, in days before expiry. */
export const REMINDER_STAGES = [30, 7, 1] as const
/** Auto-renewal orders are raised this many days before expiry. */
export const AUTO_RENEW_LEAD_DAYS = 30

/** Which reminder stage applies `daysLeft` days before expiry (null = none). */
export function reminderStage(daysLeft: number): (typeof REMINDER_STAGES)[number] | null {
  if (daysLeft < 0) return null
  if (daysLeft <= 1) return 1
  if (daysLeft <= 7) return 7
  if (daysLeft <= 30) return 30
  return null
}

export interface RenewalSweepDeps {
  now: () => Date
  notify: (userId: string, title: string, message: string) => Promise<void>
  email: (userId: string, subject: string, html: string) => Promise<void>
  webhook: typeof emitWebhookEvent
  createOrder: typeof createDomainOrder
  applyCredit: typeof applyCreditToInvoice
  fulfil: typeof fulfilDomainOrderForInvoice
}

const liveDeps: RenewalSweepDeps = {
  now: () => new Date(),
  notify: async (userId, title, message) => {
    await createNotification({ userId, title, message, type: 'warning', link: '/?tab=domains' }).catch(() => {})
  },
  email: async (userId, subject, html) => {
    const user = await db.user.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null)
    if (!user?.email) return
    await sendEmail({ to: user.email, subject, html }).catch(() => {})
  },
  webhook: emitWebhookEvent,
  createOrder: createDomainOrder,
  applyCredit: applyCreditToInvoice,
  fulfil: fulfilDomainOrderForInvoice,
}

export interface RenewalSweepResult {
  checked: number
  reminders: number
  ordersCreated: number
  paidFromCredit: number
  awaitingPayment: number
  errors: number
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export async function runDomainExpirySweep(overrides: Partial<RenewalSweepDeps> = {}): Promise<RenewalSweepResult> {
  const deps = { ...liveDeps, ...overrides }
  const now = deps.now()
  const out: RenewalSweepResult = { checked: 0, reminders: 0, ordersCreated: 0, paidFromCredit: 0, awaitingPayment: 0, errors: 0 }

  // Registrar-managed, live, expiring within the window.
  const domains = await db.domain.findMany({
    where: {
      provider: 'dynadot',
      externalId: { not: null },
      status: 'active',
      expiresAt: { gt: now, lte: new Date(now.getTime() + 31 * DAY) },
    },
    select: { id: true, userId: true, name: true, expiresAt: true, autoRenew: true, projectId: true },
    orderBy: { expiresAt: 'asc' },
    take: 500,
  })

  for (const d of domains) {
    out.checked++
    try {
      const expiresAt = d.expiresAt as Date
      const expiryKey = expiresAt.toISOString()
      const daysLeft = Math.ceil((expiresAt.getTime() - now.getTime()) / DAY)

      // ── 2. Billed auto-renewal (before the reminder, so it can mention it)
      let renewalNote = ''
      if (d.autoRenew && daysLeft <= AUTO_RENEW_LEAD_DAYS && maxRenewYears(expiresAt, now) >= 1) {
        const existing = await db.domainOrder.findFirst({
          where: { domainId: d.id, type: 'renew', metadata: { contains: expiryKey } },
          select: { id: true, status: true },
        })
        if (!existing) {
          const user = await db.user.findUnique({ where: { id: d.userId }, select: { email: true } })
          const order = await deps.createOrder({
            userId: d.userId,
            email: user?.email ?? '',
            domain: d.name,
            years: 1,
            kind: 'renew',
            method: 'invoice',
            domainId: d.id,
            invoiceOnly: true,
            autoRenewFor: expiryKey,
          })
          if (!order.success || !order.invoiceId || !order.orderId) {
            out.errors++
            await db.domainLog.create({
              data: {
                domainId: d.id, userId: d.userId, action: 'auto_renew', status: 'failed',
                message: `Automatic renewal could not be ordered: ${order.error || 'unknown error'}`,
                metadata: JSON.stringify({ expiresAt: expiryKey }),
              },
            })
            renewalNote = ' Automatic renewal could not be started, so please renew it yourself.'
          } else {
            out.ordersCreated++
            const credit = await deps.applyCredit({ invoiceId: order.invoiceId }).catch(() => null)
            const invoice = await db.invoice.findUnique({
              where: { id: order.invoiceId },
              select: { id: true, number: true, orderId: true, userId: true, status: true },
            })
            if (invoice?.status === 'paid') {
              out.paidFromCredit++
              // Credit settlement does not trigger fulfilment on its own.
              await deps.fulfil(invoice, 'credit')
              renewalNote = ` It has been renewed automatically and invoice ${invoice.number} was paid from your account credit.`
            } else {
              out.awaitingPayment++
              const partial = credit && credit.success && (credit.applied ?? 0) > 0
              renewalNote = ` Auto-renew is on: we raised invoice ${order.invoiceNumber}${
                partial ? ' (part paid from your credit)' : ''
              }. Pay it before the domain expires and it renews automatically.`
              await deps.notify(
                d.userId,
                `Renewal invoice for ${d.name}`,
                `Invoice ${order.invoiceNumber} renews ${d.name} for 1 year. Pay it before ${formatDay(expiresAt)} to keep the domain.`
              )
            }
            await db.domainLog.create({
              data: {
                domainId: d.id, userId: d.userId, action: 'auto_renew', status: 'success',
                message: `Renewal order raised for expiry ${formatDay(expiresAt)} (invoice ${order.invoiceNumber})`,
                metadata: JSON.stringify({ expiresAt: expiryKey, orderId: order.orderId, paid: invoice?.status === 'paid' }),
              },
            })
          }
        } else if (existing.status === 'pending_payment') {
          renewalNote = ' Its renewal invoice is still unpaid: pay it before the domain expires.'
        }
      }

      // ── 1. Reminder for the current stage, once per expiry date ─────────
      const stage = reminderStage(daysLeft)
      if (stage === null) continue
      const marker = `"stage":${stage},"expiresAt":"${expiryKey}"`
      const sent = await db.domainLog.findFirst({
        where: { domainId: d.id, action: 'expiry_reminder', metadata: { contains: marker } },
        select: { id: true },
      })
      if (sent) continue

      const when = daysLeft <= 1 ? 'tomorrow' : `in ${daysLeft} days`
      const base = `${d.name} expires ${when} (${formatDay(expiresAt)}).`
      const message =
        base + (renewalNote || (d.autoRenew ? '' : ' Auto-renew is off: renew it from Domains to keep it.'))
      await deps.notify(d.userId, `${d.name} expires ${when}`, message)
      await deps.email(
        d.userId,
        `${d.name} expires ${when}`,
        `<p>${escapeHtml(message)}</p><p>Manage it under Domains in your control panel.</p>`
      )
      await deps.webhook(
        d.userId,
        'domain.expiring',
        {
          domain: {
            id: d.id,
            name: d.name,
            expiresAt: expiryKey,
            daysLeft,
            autoRenew: d.autoRenew,
          },
        },
        { projectId: d.projectId }
      )
      await db.domainLog.create({
        data: {
          domainId: d.id, userId: d.userId, action: 'expiry_reminder', status: 'success',
          message: `Expiry reminder sent (${stage} day${stage === 1 ? '' : 's'})`,
          metadata: JSON.stringify({ stage, expiresAt: expiryKey }),
        },
      })
      out.reminders++
    } catch (err) {
      out.errors++
      console.error(`[domain-renewals] ${d.name}:`, err instanceof Error ? err.message : err)
    }
  }
  return out
}
