/**
 * Subscription lifecycle changes: plan upgrade/downgrade with proration,
 * billing-cycle changes, ownership transfer and immediate cancellation.
 *
 * Proration model (the standard one):
 *   ratio        = daysRemaining / daysInPeriod
 *   unusedCredit = oldPlanPrice * ratio     (what they already paid for and won't use)
 *   newCost      = newPlanPrice * ratio     (what the new plan costs for that same window)
 *   netCharge    = newCost - unusedCredit
 *
 * The period END never moves on a plan change — only the price differs — so the
 * customer's renewal date stays predictable.
 */
import { db } from '@/lib/db'
import { createSubscriptionInvoice, cycleDays } from '@/lib/invoices'
import { createNotification } from '@/lib/notifications'
import { adjustCredit } from '@/lib/credit'
import { notifyPlanChanged } from '@/lib/billing-notifications'
import { planChangeBlocker, productTypeOf, conflictIfActivated } from '@/lib/subscription-rules'
import { paidSlices, remainingPaidValue } from '@/lib/plan-change'

export interface ProrationResult {
  daysRemaining: number
  daysInPeriod: number
  ratio: number
  unusedCredit: number
  newCost: number
  netCharge: number // > 0 = customer owes; <= 0 = customer is in credit
  prorated: boolean // false for lifetime / non-time-based plans
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

export function calculateProration(
  sub: { currentPeriodStart: Date; currentPeriodEnd: Date },
  oldPrice: number,
  newPrice: number,
  now = new Date()
): ProrationResult {
  const start = new Date(sub.currentPeriodStart).getTime()
  const end = new Date(sub.currentPeriodEnd).getTime()
  const dayMs = 24 * 60 * 60 * 1000

  const daysInPeriod = Math.max(1, Math.round((end - start) / dayMs))
  const daysRemaining = Math.max(0, Math.ceil((end - now.getTime()) / dayMs))

  // A period longer than ~50 years is our "lifetime" sentinel — nothing to prorate.
  if (daysInPeriod > 365 * 50) {
    return {
      daysRemaining,
      daysInPeriod,
      ratio: 0,
      unusedCredit: 0,
      newCost: round2(newPrice),
      netCharge: round2(newPrice),
      prorated: false,
    }
  }

  const ratio = Math.min(1, Math.max(0, daysRemaining / daysInPeriod))
  const unusedCredit = round2(oldPrice * ratio)
  const newCost = round2(newPrice * ratio)

  return {
    daysRemaining,
    daysInPeriod,
    ratio,
    unusedCredit,
    newCost,
    netCharge: round2(newCost - unusedCredit),
    prorated: true,
  }
}

export interface ChangePlanResult {
  success: boolean
  error?: string
  proration?: ProrationResult
  invoiceId?: string
  invoiceNumber?: string
  creditNote?: string
  /** Wallet credit actually issued for a downgrade's unused days. */
  creditIssued?: number
  direction?: 'upgrade' | 'downgrade' | 'same'
  /** Name of the plan moved to, for audit/reporting. */
  toPlanName?: string
}

/**
 * Move a subscription onto a different plan.
 *
 * - Upgrade (net > 0): raises an invoice for the difference, due immediately.
 * - Downgrade (net <= 0): switches the plan and records the credit amount as a
 *   note. NOTE: there is no wallet yet (that's Phase 4), so the credit is not
 *   automatically refunded or applied — it's recorded so an admin can honour it.
 */
export async function changeSubscriptionPlan(opts: {
  subscriptionId: string
  newPlanId: string
  prorate?: boolean
  adminUserId?: string
}): Promise<ChangePlanResult> {
  const sub = await db.subscription.findUnique({
    where: { id: opts.subscriptionId },
    include: { plan: true, user: { select: { id: true, email: true, name: true } } },
  })
  if (!sub) return { success: false, error: 'Subscription not found' }
  // Incident: a plan change on a CANCELLED duplicate wrote status 'active'
  // with a period already in the past, creating a second live subscription the
  // sweep would have renewed and charged. Only a running subscription can
  // change plan, and the change never touches its status.
  const blocked = planChangeBlocker(sub)
  if (blocked) return { success: false, error: blocked }

  const newPlan = await db.plan.findUnique({ where: { id: opts.newPlanId } })
  if (!newPlan) return { success: false, error: 'Target plan not found' }
  if (newPlan.id === sub.planId) {
    return { success: false, error: 'Subscription is already on that plan' }
  }
  // Hidden plans are admin-assignable by design; retired or disabled ones are not.
  if (newPlan.archived || !newPlan.active) {
    return { success: false, error: 'Cannot move a customer onto an archived or disabled plan' }
  }
  if (productTypeOf(newPlan) !== productTypeOf(sub.plan)) {
    return { success: false, error: 'That plan is for a different product (hosting vs email).' }
  }
  if ((newPlan.currency || 'USD').toUpperCase() !== (sub.plan?.currency || 'USD').toUpperCase()) {
    return { success: false, error: 'That plan is priced in a different currency.' }
  }
  // The slot rule: this subscription must not become a second one alongside
  // another live subscription for the same product.
  const other = await conflictIfActivated(sub.id)
  if (other) {
    return {
      success: false,
      error: `This customer already has another ${other.planName} subscription (${other.status}) for this product. Cancel the duplicate first, then change the plan on the one that stays.`,
    }
  }

  const oldPrice = sub.plan?.price ?? 0
  const newPrice = newPlan.price
  const direction: 'upgrade' | 'downgrade' | 'same' =
    newPrice > oldPrice ? 'upgrade' : newPrice < oldPrice ? 'downgrade' : 'same'

  const proration = calculateProration(sub, oldPrice, newPrice)
  const shouldProrate = opts.prorate !== false && proration.prorated

  // Conditional on the plan and a still-changeable status; never sets status.
  const moved = await db.subscription.updateMany({
    where: { id: sub.id, planId: sub.planId, status: { in: ['active', 'trialing'] } },
    data: { planId: newPlan.id },
  })
  if (moved.count !== 1) {
    return { success: false, error: 'The subscription changed while this was being applied. Reload and retry.' }
  }

  let invoiceId: string | undefined
  let invoiceNumber: string | undefined
  let creditNote: string | undefined
  let creditIssued: number | undefined

  if (shouldProrate && proration.netCharge > 0) {
    const inv = await createSubscriptionInvoice({
      userId: sub.userId,
      subscriptionId: sub.id,
      planId: newPlan.id,
      planName: newPlan.name,
      amount: proration.netCharge,
      currency: (newPlan as { currency?: string }).currency || 'USD',
      // Not a new billing period — this covers the remainder of the current one.
      periodStart: null,
      periodEnd: sub.currentPeriodEnd,
      dueInDays: 3,
      description: `${direction === 'upgrade' ? 'Upgrade' : 'Plan change'} to ${newPlan.name} — prorated for ${proration.daysRemaining} remaining day(s)`,
      notes: `Prorated change from ${sub.plan?.name || 'previous plan'}: new cost ${proration.newCost} less unused credit ${proration.unusedCredit}.`,
    })
    invoiceId = inv?.id
    invoiceNumber = inv?.number
  } else if (shouldProrate && proration.netCharge < 0) {
    // Downgrade: the customer has already paid for a more expensive plan they
    // are no longer using. A wallet now exists, so credit them for real rather
    // than only noting it — money owed that is merely "recorded" is money kept.
    // Credit only what was actually paid for the unused remainder: a free or
    // unpaid period earns nothing back.
    const paidRemaining = remainingPaidValue(await paidSlices(sub), new Date())
    const owed =
      Math.round(
        Math.min(Math.abs(proration.netCharge), Math.max(0, paidRemaining - proration.newCost)) * 100
      ) / 100
    const credited = owed <= 0 ? null : await adjustCredit({
      userId: sub.userId,
      amount: owed,
      type: 'adjustment',
      description: `Unused portion of ${sub.plan?.name || 'previous plan'} after downgrade to ${newPlan.name} (${proration.daysRemaining} day(s) remaining)`,
      adminUserId: opts.adminUserId,
      // The plan-change notification below covers this.
      notify: false,
    }).catch(() => null)

    creditNote = owed <= 0
      ? `No credit issued: nothing was paid for the unused part of this period.`
      : credited?.success
      ? `${owed.toFixed(2)} credited to the customer's account balance for ${proration.daysRemaining} unused day(s). New balance: ${credited.balance?.toFixed(2)}.`
      : `Customer is owed ${owed.toFixed(2)} for ${proration.daysRemaining} unused day(s), but the credit could not be applied automatically${credited?.error ? ` (${credited.error})` : ''} — apply it manually.`
    if (credited?.success) creditIssued = owed
  }

  await notifyPlanChanged({
    userId: sub.userId,
    fromPlan: sub.plan?.name || 'your previous plan',
    toPlan: newPlan.name,
    direction: direction === 'same' ? 'change' : direction,
    prorationAmount: shouldProrate
      ? creditIssued
        ? -creditIssued
        : proration.netCharge > 0
          ? proration.netCharge
          : undefined
      : undefined,
    currency: (newPlan as { currency?: string }).currency || 'USD',
    invoiceNumber: invoiceNumber ?? null,
  }).catch(() => {})

  return {
    success: true,
    proration,
    invoiceId,
    invoiceNumber,
    creditNote,
    creditIssued,
    direction,
    toPlanName: newPlan.name,
  }
}

/**
 * Switch billing cycle (e.g. monthly → annual). Re-bases the current period
 * from today using the new cycle length; the next invoice reflects it.
 */
export async function changeBillingCycle(opts: {
  subscriptionId: string
  billingCycle: string
}): Promise<{ success: boolean; error?: string; newPeriodEnd?: Date }> {
  const sub = await db.subscription.findUnique({
    where: { id: opts.subscriptionId },
  })
  if (!sub) return { success: false, error: 'Subscription not found' }
  // Same rule as a plan change: re-basing the period of a cancelled or lapsed
  // subscription used to revive it as active.
  const blocked = planChangeBlocker(sub)
  if (blocked) return { success: false, error: blocked }

  const days = cycleDays(opts.billingCycle)
  const now = new Date()
  const newPeriodEnd = days
    ? new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
    : new Date(now.getFullYear() + 100, now.getMonth(), now.getDate())

  await db.subscription.update({
    where: { id: sub.id },
    data: {
      currentPeriodStart: now,
      currentPeriodEnd: newPeriodEnd,
    },
  })
  return { success: true, newPeriodEnd }
}

/** Move a subscription to a different customer. */
export async function transferSubscription(opts: {
  subscriptionId: string
  newUserId: string
}): Promise<{ success: boolean; error?: string }> {
  const sub = await db.subscription.findUnique({
    where: { id: opts.subscriptionId },
  })
  if (!sub) return { success: false, error: 'Subscription not found' }

  const target = await db.user.findUnique({ where: { id: opts.newUserId } })
  if (!target) return { success: false, error: 'Target user not found' }
  if (target.id === sub.userId) {
    return { success: false, error: 'Subscription already belongs to that user' }
  }

  await db.subscription.update({
    where: { id: sub.id },
    data: { userId: target.id },
  })

  await createNotification({
    userId: target.id,
    title: 'Subscription transferred to you',
    message: 'A subscription has been transferred to your account.',
    type: 'info',
    link: '/?tab=billing',
  }).catch(() => {})

  return { success: true }
}

/**
 * Cancel immediately (as opposed to the existing cancel-at-period-end):
 * ends the period now so the billing sweep won't keep it alive.
 */
export async function forceCancelSubscription(opts: {
  subscriptionId: string
  reason?: string | null
}): Promise<{ success: boolean; error?: string }> {
  const sub = await db.subscription.findUnique({
    where: { id: opts.subscriptionId },
  })
  if (!sub) return { success: false, error: 'Subscription not found' }

  await db.subscription.update({
    where: { id: sub.id },
    data: {
      status: 'cancelled',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: new Date(), // ends now, not at period end
    },
  })

  await createNotification({
    userId: sub.userId,
    title: 'Subscription cancelled',
    message:
      opts.reason ||
      'Your subscription has been cancelled and access has ended.',
    type: 'warning',
    link: '/?tab=billing',
  }).catch(() => {})

  return { success: true }
}
