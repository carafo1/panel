/**
 * Billing enforcement — what happens when a renewal invoice is not paid, and
 * what happens when it finally is.
 *
 * Renewal raises the next period's invoice and keeps the service running while
 * that invoice is inside its payment window (the usual hosting model). Before
 * this module nothing ever looked at the invoice again: the next sweep simply
 * renewed the subscription once more, set it back to 'active', and an unpaid
 * customer kept their services forever. Now:
 *
 *   invoice overdue                → subscription past_due (grace starts)
 *   overdue for longer than grace  → suspended: websites stopped, mail paused
 *   invoice paid (any gateway)     → active again, mail and websites restored
 *
 * Nothing here deletes data. Stopping is reversible, and most suspensions end
 * with the customer paying.
 */
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import { EMAIL_PLANS } from '@/lib/email-hosting'
import {
  suspendEmailForSubscription,
  resumeEmailForSubscription,
} from '@/lib/email-lifecycle'
import {
  stopUserWebsites,
  restoreUserWebsites,
} from '@/lib/account-suspension'
import { activateIfSlotFree, type SlotHolder } from '@/lib/subscription-rules'
import { adjustCredit } from '@/lib/credit'

/** Days an invoice may stay overdue before the subscription is suspended. */
export const OVERDUE_GRACE_DAYS = 7

/** Subscription statuses that still entitle the customer to service. */
const IN_GOOD_STANDING = ['active', 'trialing', 'past_due']

const EMAIL_PLAN_SLUGS = new Set(EMAIL_PLANS.map((p) => p.slug))

/** True for an email-hosting plan, whose suspension must not touch websites. */
export function isEmailPlanSlug(slug: string | null | undefined): boolean {
  return !!slug && EMAIL_PLAN_SLUGS.has(slug)
}

/**
 * The unpaid invoice for a subscription with the earliest due date, if any.
 * Invoices without a due date are skipped: SQLite sorts NULL first, so one of
 * those would otherwise hide a genuinely overdue invoice.
 */
export async function oldestUnpaidInvoice(subscriptionId: string) {
  return db.invoice.findFirst({
    // partially_paid still owes money: it must not escape overdue/suspension.
    where: { subscriptionId, status: { in: ['unpaid', 'partially_paid'] }, dueDate: { not: null } },
    orderBy: { dueDate: 'asc' },
    select: { id: true, number: true, total: true, currency: true, dueDate: true },
  })
}

/**
 * Whether the user has a hosting subscription other than `exceptId` that is
 * still in good standing — in which case their websites must stay up.
 */
export async function hasOtherHostingInGoodStanding(
  userId: string,
  exceptId: string
): Promise<boolean> {
  const others = await db.subscription.findMany({
    where: { userId, id: { not: exceptId }, status: { in: IN_GOOD_STANDING } },
    select: { plan: { select: { slug: true } } },
  })
  return others.some((s) => !isEmailPlanSlug(s.plan?.slug))
}

export interface SuspensionResult {
  websitesStopped: number
  emailSuspended: number
  failures: string[]
}

/**
 * Suspend a subscription for non-payment and take its services offline.
 * Safe to call on an already-suspended subscription (it only stops what is
 * still running).
 */
export async function suspendSubscriptionForNonPayment(
  subscriptionId: string,
  reason: string
): Promise<SuspensionResult> {
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    include: {
      plan: { select: { name: true, slug: true } },
      user: { select: { id: true, name: true, email: true } },
    },
  })
  const result: SuspensionResult = { websitesStopped: 0, emailSuspended: 0, failures: [] }
  if (!sub) return result

  const wasSuspended = sub.status === 'suspended'
  if (!wasSuspended) {
    await db.subscription.update({
      where: { id: sub.id },
      data: { status: 'suspended' },
    })
  }

  const stoppedMail = await suspendEmailForSubscription(sub.id).catch((err) => {
    result.failures.push(`email: ${err instanceof Error ? err.message : String(err)}`)
    return [] as string[]
  })
  result.emailSuspended = stoppedMail.length

  // Websites belong to the user, not to one subscription, so only take them
  // down when no other hosting subscription still pays for them.
  if (
    !isEmailPlanSlug(sub.plan?.slug) &&
    !(await hasOtherHostingInGoodStanding(sub.userId, sub.id))
  ) {
    const cascade = await stopUserWebsites(sub.userId)
    result.websitesStopped = cascade.projectsStopped.length
    result.failures.push(...cascade.failures)
  }

  if (!wasSuspended) {
    const planName = sub.plan?.name || 'hosting'
    await createNotification({
      userId: sub.userId,
      title: 'Subscription Suspended',
      message: `Your ${planName} plan has been suspended: ${reason}. Your websites are offline and email sign-in is paused. Nothing has been deleted — pay the outstanding invoice and everything comes back.`,
      type: 'error',
      link: '/?tab=billing',
    }).catch(() => {})
    if (sub.user?.email) {
      await sendEmail({
        to: sub.user.email,
        subject: `Your ${planName} plan has been suspended`,
        html: `<p>Hi ${escapeHtml(sub.user.name || 'there')},</p>
<p>Your <strong>${escapeHtml(planName)}</strong> plan has been suspended: ${escapeHtml(reason)}.</p>
<p>Your websites are offline and email sign-in is paused. <strong>Nothing has been deleted.</strong> Pay the outstanding invoice from the Billing page and your services are restored automatically.</p>
<p>— Apsamo Technology</p>`,
      }).catch(() => {})
    }
  }

  if (result.failures.length) {
    console.error('[billing-enforcement] suspension incomplete for', sub.id, result.failures)
  }
  return result
}

/**
 * Bring a past-due or suspended subscription back once nothing is overdue.
 * Called whenever an invoice is settled, by whatever route the money arrived.
 */
export async function reactivateSubscriptionIfSettled(
  subscriptionId: string,
  /** The invoice whose settlement triggered this, when known. */
  settledInvoiceId?: string | null
): Promise<{ reactivated: boolean; websitesRestored: number; heldForReview?: boolean }> {
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    include: { plan: { select: { name: true, slug: true } } },
  })
  if (!sub || (sub.status !== 'past_due' && sub.status !== 'suspended')) {
    return { reactivated: false, websitesRestored: 0 }
  }

  // Another invoice still overdue: paying one of two does not clear the debt.
  const stillOverdue = await db.invoice.findFirst({
    where: { subscriptionId, status: { in: ['unpaid', 'partially_paid'] }, dueDate: { lte: new Date() } },
    select: { id: true },
  })
  if (stillOverdue) return { reactivated: false, websitesRestored: 0 }

  const wasSuspended = sub.status === 'suspended'
  // Same slot rule as every other activation, checked and written atomically:
  // a customer who bought a replacement while this one was suspended must not
  // end up with two live subscriptions because the old invoice got paid.
  const outcome = await activateIfSlotFree({
    subscriptionId: sub.id,
    fromStatuses: ['past_due', 'suspended'],
    data: { renewalAttempts: 0, lastRenewalError: null },
  })
  if (!outcome.activated) {
    if (outcome.conflict) {
      await holdDuplicateSettlement(sub, outcome.conflict, settledInvoiceId ?? null)
      return { reactivated: false, websitesRestored: 0, heldForReview: true }
    }
    return { reactivated: false, websitesRestored: 0 }
  }

  await resumeEmailForSubscription(sub.id).catch((err) =>
    console.error('[billing-enforcement] email resume failed:', err)
  )

  let websitesRestored = 0
  if (wasSuspended && !isEmailPlanSlug(sub.plan?.slug)) {
    const cascade = await restoreUserWebsites(sub.userId)
    websitesRestored = cascade.projectsRestored.length
  }

  await createNotification({
    userId: sub.userId,
    title: 'Payment received — service restored',
    message: wasSuspended
      ? `Thanks! Your ${sub.plan?.name || 'hosting'} plan is active again. Email works immediately; websites are being rebuilt and will be back online shortly.`
      : `Thanks! Your ${sub.plan?.name || 'hosting'} plan is up to date again.`,
    type: 'success',
    link: '/?tab=billing',
  }).catch(() => {})

  return { reactivated: true, websitesRestored }
}

/** Hook for every place an invoice becomes paid. Never throws. */
export async function onInvoiceSettled(invoiceId: string): Promise<void> {
  try {
    const invoice = await db.invoice.findUnique({
      where: { id: invoiceId },
      select: { subscriptionId: true, status: true },
    })
    if (invoice?.status === 'paid' && invoice.subscriptionId) {
      await reactivateSubscriptionIfSettled(invoice.subscriptionId, invoiceId)
      // A paid plan-change invoice is what switches an upgrade on. Lazy
      // import: plan-change pulls in credit/tax/email-hosting.
      const { applyPaidPlanChange } = await import('@/lib/plan-change')
      await applyPaidPlanChange(invoiceId)
    }
  } catch (err) {
    console.error('[billing-enforcement] onInvoiceSettled failed for', invoiceId, err)
  }
}

/**
 * A settled invoice for a subscription that cannot come back because the
 * customer already holds that slot with another subscription: the money paid
 * on the invoice goes to wallet credit (once — the invoice is claimed as
 * refunded with a conditional update) and the subscription is flagged.
 */
async function holdDuplicateSettlement(
  sub: { id: string; userId: string },
  conflict: SlotHolder,
  invoiceId: string | null
): Promise<void> {
  const flag = `DUPLICATE_SLOT: customer already holds ${conflict.planName} (${conflict.id}); not reactivated — review.`
  await db.subscription
    .update({ where: { id: sub.id }, data: { lastRenewalError: flag.slice(0, 500) } })
    .catch(() => {})
  if (!invoiceId) return
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId } })
  if (!invoice || invoice.status !== 'paid') return
  const received = Math.round(((invoice.amountPaid || 0) + (invoice.creditApplied || 0) - (invoice.amountRefunded || 0)) * 100) / 100
  if (received <= 0) return
  const claimed = await db.invoice.updateMany({
    where: { id: invoice.id, status: 'paid', amountRefunded: invoice.amountRefunded },
    data: { status: 'refunded', amountRefunded: (invoice.amountRefunded || 0) + received, refundedAt: new Date() },
  })
  if (claimed.count !== 1) return
  const res = await adjustCredit({
    userId: sub.userId,
    amount: received,
    type: 'refund',
    description: `Invoice ${invoice.number} paid for a subscription you already hold under ${conflict.planName}; kept as credit (under review)`,
    invoiceId: invoice.id,
    currency: invoice.currency,
  }).catch((err) => {
    console.error('[billing-enforcement] duplicate-slot credit failed', invoice.number, err)
    return null
  })
  if (!res?.success) {
    // Put the invoice back so the money is not lost from view; the flag stays.
    await db.invoice
      .updateMany({
        where: { id: invoice.id, status: 'refunded' },
        data: { status: 'paid', amountRefunded: invoice.amountRefunded, refundedAt: invoice.refundedAt },
      })
      .catch(() => {})
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ── Preview (read-only) ──────────────────────────────────────────────────

/** Days past the period end before a lapsed, non-renewing plan is suspended. */
export const EXPIRY_GRACE_DAYS = 7

export type PreviewAction =
  | 'renew' // period ended; a renewal invoice will be raised (customer emailed)
  | 'past_due' // invoice overdue or period expired: warning sent, still online
  | 'suspend' // websites stopped, mail paused
  | 'end_cancelled' // scheduled cancellation completes; websites stopped

export interface PreviewRow {
  subscriptionId: string
  userId: string
  email: string | null
  name: string | null
  plan: string
  status: string
  action: PreviewAction
  reason: string
  invoiceNumber: string | null
  amountDue: string | null
  dueDate: string | null
  /** Websites that would go offline (0 for email plans / other plan covers them). */
  websitesAffected: number
}

/**
 * What the next billing sweep would do, without doing any of it.
 *
 * Mirrors the order of decisions in /api/billing/sweep (auto-renew first,
 * then cancellations, overdue invoices, expiry). Used by the sweep's GET
 * dry-run and by scripts/billing-preview.ts, so an operator can see who will
 * be warned or suspended BEFORE deploying a change to these rules.
 */
export async function previewEnforcement(now = new Date()): Promise<PreviewRow[]> {
  const { NOT_STRIPE_MANAGED } = await import('@/lib/renewals')
  const DAY = 24 * 60 * 60 * 1000
  const rows: PreviewRow[] = []

  const subs = await db.subscription.findMany({
    where: { status: { in: ['active', 'past_due', 'trialing'] }, ...NOT_STRIPE_MANAGED },
    include: {
      plan: { select: { name: true, slug: true, billingCycle: true } },
      user: { select: { id: true, email: true, name: true } },
    },
    orderBy: { currentPeriodEnd: 'asc' },
  })

  const websitesAt = async (sub: (typeof subs)[number]) => {
    if (isEmailPlanSlug(sub.plan?.slug)) return 0
    if (await hasOtherHostingInGoodStanding(sub.userId, sub.id)) return 0
    return db.project.count({
      where: { userId: sub.userId, status: { in: ['running', 'deploying', 'creating', 'error'] } },
    })
  }

  for (const sub of subs) {
    const end = new Date(sub.currentPeriodEnd)
    const base = {
      subscriptionId: sub.id,
      userId: sub.userId,
      email: sub.user?.email ?? null,
      name: sub.user?.name ?? null,
      plan: sub.plan?.name ?? '(no plan)',
      status: sub.status,
      invoiceNumber: null as string | null,
      amountDue: null as string | null,
      dueDate: null as string | null,
      websitesAffected: 0,
    }

    if (sub.cancelAtPeriodEnd) {
      if (end <= now) {
        rows.push({
          ...base,
          action: 'end_cancelled',
          reason: `cancellation requested; period ended ${end.toDateString()}`,
          websitesAffected: await websitesAt(sub),
        })
      }
      continue
    }

    const overdue = await oldestUnpaidInvoice(sub.id)
    const due = overdue?.dueDate ?? null

    // Auto-renew runs first in the sweep: a lapsed plan with nothing unpaid
    // gets a new invoice instead of a past-due notice.
    const lifetime = (sub.plan?.billingCycle || 'monthly') === 'lifetime'
    if (
      end <= now &&
      sub.autoRenew &&
      !lifetime &&
      sub.renewalAttempts < 3 &&
      !overdue
    ) {
      rows.push({
        ...base,
        action: 'renew',
        reason: `period ended ${end.toDateString()}; renewal invoice will be raised`,
      })
      continue
    }

    if (overdue && due && due <= now) {
      const inv = {
        invoiceNumber: overdue.number,
        amountDue: `${overdue.total.toFixed(2)} ${overdue.currency}`,
        dueDate: due.toISOString().slice(0, 10),
      }
      if (sub.status === 'active' || sub.status === 'trialing') {
        rows.push({ ...base, ...inv, action: 'past_due', reason: `invoice ${overdue.number} overdue since ${due.toDateString()}` })
      } else if (sub.status === 'past_due' && due.getTime() <= now.getTime() - OVERDUE_GRACE_DAYS * DAY) {
        rows.push({
          ...base,
          ...inv,
          action: 'suspend',
          reason: `invoice ${overdue.number} unpaid more than ${OVERDUE_GRACE_DAYS} days past due`,
          websitesAffected: await websitesAt(sub),
        })
      }
      continue
    }

    if ((sub.status === 'active' || sub.status === 'trialing') && end <= now) {
      rows.push({ ...base, action: 'past_due', reason: `plan expired ${end.toDateString()} and will not renew` })
    } else if (sub.status === 'past_due' && end.getTime() <= now.getTime() - EXPIRY_GRACE_DAYS * DAY) {
      rows.push({
        ...base,
        action: 'suspend',
        reason: `plan expired ${end.toDateString()} and was not renewed`,
        websitesAffected: await websitesAt(sub),
      })
    }
  }
  return rows
}
