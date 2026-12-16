/**
 * Invoice reminders: one "due soon" message a few days before an unpaid
 * invoice falls due, and one "overdue" message shortly after it passes.
 *
 * Until now only the subscription itself was chased (renewal-due, expired,
 * suspended in /api/billing/sweep). Invoices raised for domain orders, admin
 * invoices and renewal invoices had no reminder at all: the customer heard
 * once when the invoice was raised and then nothing until a service stopped.
 *
 * Run from the hourly billing sweep. Each stage is sent at most once per
 * invoice: Invoice.remindedDueSoonAt / remindedOverdueAt are claimed with a
 * conditional update before anything is sent, so two sweeps running at once,
 * or a customer who switched off in-app billing notices, never cause a repeat.
 *
 * A plan's renewal invoice gets only the due-soon reminder here: once it is
 * overdue the billing sweep itself tells the customer (with the date the plan
 * will be suspended), so sending ours too would be a duplicate.
 *
 * Windows are bounded on purpose: an invoice that was already long overdue
 * when this shipped is not suddenly emailed about; the subscription lifecycle
 * (past due → suspension) already speaks for those.
 */
import { db } from '@/lib/db'
import { notifyInvoiceReminder } from '@/lib/billing-notifications'
import { balanceDue } from '@/lib/invoice-payment'
import { NOT_STRIPE_MANAGED } from '@/lib/renewals'

const DAY = 24 * 60 * 60 * 1000
/** "Due soon" goes out when the due date is at most this far away. */
export const REMIND_BEFORE_DAYS = 3
/** "Overdue" goes out once the invoice is this late… */
export const OVERDUE_AFTER_DAYS = 1
/** …and not at all once it is later than this. */
export const OVERDUE_WINDOW_DAYS = 14

export type ReminderStage = 'soon' | 'overdue'

/** Which reminder, if any, an unpaid invoice is due for right now. */
export function reminderStage(dueDate: Date, now: Date): ReminderStage | null {
  const untilDue = dueDate.getTime() - now.getTime()
  if (untilDue > 0 && untilDue <= REMIND_BEFORE_DAYS * DAY) return 'soon'
  const late = -untilDue
  if (late >= OVERDUE_AFTER_DAYS * DAY && late <= OVERDUE_WINDOW_DAYS * DAY) return 'overdue'
  return null
}

export async function runInvoiceReminders(now = new Date()): Promise<{ soon: number; overdue: number }> {
  const candidates = await db.invoice.findMany({
    where: {
      status: { in: ['unpaid', 'partially_paid'] },
      type: { not: 'credit_note' },
      dueDate: {
        gte: new Date(now.getTime() - OVERDUE_WINDOW_DAYS * DAY),
        lte: new Date(now.getTime() + REMIND_BEFORE_DAYS * DAY),
      },
      // Stripe collects its own invoices automatically and emails about them.
      OR: [{ subscriptionId: null }, { subscription: { is: NOT_STRIPE_MANAGED } }],
    },
    select: {
      id: true,
      number: true,
      userId: true,
      total: true,
      creditApplied: true,
      amountPaid: true,
      currency: true,
      dueDate: true,
      subscriptionId: true,
      remindedDueSoonAt: true,
      remindedOverdueAt: true,
    },
    orderBy: { dueDate: 'asc' },
    take: 500,
  })

  const sent = { soon: 0, overdue: 0 }
  for (const inv of candidates) {
    if (!inv.dueDate) continue
    const stage = reminderStage(inv.dueDate, now)
    if (!stage) continue
    if (stage === 'overdue' && inv.subscriptionId) continue // the sweep's own overdue notice covers it
    const balance = balanceDue(inv)
    if (balance <= 0) continue

    const field = stage === 'soon' ? 'remindedDueSoonAt' : 'remindedOverdueAt'
    if (inv[field]) continue
    // Claim the reminder first; only the run that sets it sends it.
    const claimed = await db.invoice.updateMany({
      where: { id: inv.id, [field]: null },
      data: { [field]: now },
    })
    if (claimed.count !== 1) continue

    await notifyInvoiceReminder({
      userId: inv.userId,
      invoiceId: inv.id,
      invoiceNumber: inv.number,
      balance,
      currency: inv.currency,
      dueDate: inv.dueDate,
      stage,
    }).catch(() => {})
    sent[stage]++
  }
  return sent
}
