/**
 * /api/billing/subscription
 *
 *   GET    — every subscription the customer has, live ones first, grouped by
 *            product, plus wallet credit and whether the Stripe portal exists.
 *            It used to return only the NEWEST row, so a customer paying for
 *            two plans saw one, and a pending (unpaid or rejected) order was
 *            shown as the current plan.
 *   POST   — gone (410). It created active subscriptions without taking any
 *            payment as soon as Stripe was configured. Plans are bought through
 *            /api/billing/checkout and changed through /api/billing/plan-change.
 *   DELETE — cancel ONE subscription, named by id: schedule the end of a live
 *            plan, or withdraw an unpaid order.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { cancelSubscription, isStripeDemoMode } from '@/lib/stripe'
import { createNotification } from '@/lib/notifications'
import {
  OCCUPYING_STATUSES,
  isStripeManaged,
  planChangeBlocker,
  slotOf,
} from '@/lib/subscription-rules'
import { hostingUsage, openPlanChangeInvoice, voidStalePlanChanges } from '@/lib/plan-change'
import { balanceDue } from '@/lib/invoice-payment'
import { OVERDUE_GRACE_DAYS } from '@/lib/billing-enforcement'

const DAY = 24 * 60 * 60 * 1000

async function authed(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  if (!token) return null
  return verifyTokenFresh(token)
}

const unauthorised = () =>
  NextResponse.json({ error: 'Authorization token required' }, { status: 401 })

/** Display order: live first, then unpaid orders, then recently ended. */
const ORDER: Record<string, number> = {
  active: 0,
  trialing: 0,
  past_due: 1,
  suspended: 1,
  pending: 2,
  cancelled: 3,
}

function limitOrNull(v: number | null | undefined) {
  return typeof v === 'number' && v > 0 ? v : null
}

export async function GET(request: Request) {
  try {
    const decoded = await authed(request)
    if (!decoded) return unauthorised()
    const userId = decoded.userId

    const since = new Date(Date.now() - 60 * DAY)
    const [subs, user] = await Promise.all([
      db.subscription.findMany({
        where: {
          userId,
          OR: [
            { status: { in: [...OCCUPYING_STATUSES, 'pending'] } },
            // Recently ended ones stay visible, clearly marked as ended.
            { status: 'cancelled', updatedAt: { gte: since } },
          ],
        },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      }),
      db.user.findUnique({ where: { id: userId }, select: { creditBalance: true } }),
    ])

    const hasHosting = subs.some(
      (s) => (OCCUPYING_STATUSES as readonly string[]).includes(s.status) && (s.plan?.planType || 'hosting') === 'hosting'
    )
    const usage = hasHosting ? await hostingUsage(userId) : null
    const now = new Date()

    const rows: Array<
      { status: string; type: string; mailDomain: string | null; createdAt: Date; isCurrent: boolean } & Record<string, unknown>
    > = []
    for (const s of subs) {
      const slot = await slotOf(s)
      const live = (OCCUPYING_STATUSES as readonly string[]).includes(s.status)
      const stripe = isStripeManaged(s.stripeSubId)

      // The latest payment tells a "pending" order apart from a rejected one.
      const lastPayment =
        s.status === 'pending'
          ? await db.payment.findFirst({
              where: { subscriptionId: s.id },
              orderBy: { createdAt: 'desc' },
              select: { status: true, method: true, transactionId: true, createdAt: true },
            })
          : null

      const pendingChange = live ? await openPlanChangeInvoice(s.id) : null
      let pendingChangeTarget: string | null = null
      if (pendingChange?.planId) {
        const p = await db.plan.findUnique({ where: { id: pendingChange.planId }, select: { name: true } })
        pendingChangeTarget = p?.name ?? null
      }

      const overdue =
        s.status === 'past_due' || s.status === 'suspended' || s.status === 'active'
          ? await db.invoice.findFirst({
              where: {
                subscriptionId: s.id,
                status: { in: ['unpaid', 'partially_paid'] },
                type: { not: 'plan_change' },
              },
              orderBy: { createdAt: 'asc' },
            })
          : null

      const cancelled = s.status === 'cancelled'
      const willCharge = live && !s.cancelAtPeriodEnd && s.autoRenew && s.plan.billingCycle !== 'lifetime'
      const currency = (s.plan.currency || 'USD').toUpperCase()
      const blocked = planChangeBlocker(s, now)

      rows.push({
        id: s.id,
        type: slot.type,
        mailDomain: slot.mailDomain,
        status: s.status,
        /** What to show: never "current" for pending, rejected or ended. */
        displayStatus: cancelled
          ? 'ended'
          : s.status === 'pending'
            ? lastPayment?.status === 'failed'
              ? 'payment_rejected'
              : 'awaiting_payment'
            : s.cancelAtPeriodEnd
              ? 'cancelling'
              : s.status,
        isCurrent: live,
        managedBy: stripe ? 'stripe' : 'panel',
        currentPeriodStart: s.currentPeriodStart,
        currentPeriodEnd: s.currentPeriodEnd,
        cancelAtPeriodEnd: s.cancelAtPeriodEnd,
        endsOn: s.cancelAtPeriodEnd ? s.currentPeriodEnd : null,
        canResume: s.cancelAtPeriodEnd && !cancelled && new Date(s.currentPeriodEnd) > now,
        canCancel: live && !s.cancelAtPeriodEnd,
        canWithdrawOrder: s.status === 'pending',
        cancelRequestedAt: s.cancelRequestedAt,
        cancellationReason: s.cancellationReason,
        autoRenew: s.autoRenew,
        // Stripe drives its own renewals; the toggle would disagree with it.
        autoRenewEditable: live && !stripe && !s.cancelAtPeriodEnd,
        lastRenewedAt: s.lastRenewedAt,
        lastRenewalError: s.lastRenewalError ? 'The last renewal attempt failed.' : null,
        nextCharge: willCharge ? { amount: s.plan.price, currency, on: s.currentPeriodEnd } : null,
        lapsesOn: live && !s.autoRenew && !s.cancelAtPeriodEnd ? s.currentPeriodEnd : null,
        canChangePlan: !blocked && !pendingChange,
        planChangeBlockedReason: blocked ?? (pendingChange ? `Invoice ${pendingChange.number} for a plan change is still unpaid.` : null),
        pendingPlanChange: pendingChange
          ? {
              invoiceId: pendingChange.id,
              invoiceNumber: pendingChange.number,
              toPlanName: pendingChangeTarget,
              balanceDue: balanceDue(pendingChange),
              currency: (pendingChange.currency || currency).toUpperCase(),
            }
          : null,
        // Dunning: the bill holding this subscription up, and what happens next.
        openInvoice: overdue
          ? {
              id: overdue.id,
              number: overdue.number,
              balanceDue: balanceDue(overdue),
              currency: (overdue.currency || currency).toUpperCase(),
              dueDate: overdue.dueDate,
              overdue: !!overdue.dueDate && overdue.dueDate < now,
              suspendOn:
                s.status === 'past_due' && overdue.dueDate
                  ? new Date(overdue.dueDate.getTime() + OVERDUE_GRACE_DAYS * DAY)
                  : null,
            }
          : null,
        order:
          s.status === 'pending' && lastPayment
            ? {
                paymentStatus: lastPayment.status,
                method: lastPayment.method,
                reference: lastPayment.transactionId,
                createdAt: lastPayment.createdAt,
              }
            : null,
        usage:
          live && slot.type === 'hosting' && usage
            ? [
                { key: 'websites', label: 'Websites', used: usage.websites, limit: limitOrNull(s.plan.projects) },
                { key: 'databases', label: 'Databases', used: usage.databases, limit: limitOrNull(s.plan.maxDatabases) },
                { key: 'domains', label: 'Domains', used: usage.domains, limit: limitOrNull(s.plan.maxDomains) },
                { key: 'ftp', label: 'FTP accounts', used: usage.ftpAccounts, limit: limitOrNull(s.plan.maxFtpAccounts) },
                { key: 'cron', label: 'Cron jobs', used: usage.cronJobs, limit: limitOrNull(s.plan.maxCronJobs) },
              ]
            : null,
        createdAt: s.createdAt,
        plan: {
          id: s.plan.id,
          name: s.plan.name,
          slug: s.plan.slug,
          planType: s.plan.planType,
          price: s.plan.price,
          annualPrice: s.plan.annualPrice,
          currency,
          billingCycle: s.plan.billingCycle,
          ram: s.plan.ram,
          cpu: s.plan.cpu,
          storage: s.plan.storage,
          bandwidth: s.plan.bandwidth,
          projects: s.plan.projects,
          emailMailboxes: s.plan.emailMailboxes,
        },
      })
    }

    rows.sort(
      (a, b) =>
        (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) ||
        (a.type === b.type ? 0 : a.type === 'hosting' ? -1 : 1) ||
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )

    const live = rows.filter((r) => r.isCurrent)
    const counts = new Map<string, number>()
    for (const r of live) {
      const key = r.type === 'email' ? `email:${r.mailDomain}` : r.type
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }

    return NextResponse.json({
      subscriptions: rows,
      // Back-compat for older callers: the customer's current hosting plan
      // (or their only live one). Never a pending or ended subscription.
      subscription: live.find((r) => r.type === 'hosting') ?? live[0] ?? null,
      // More than one live subscription for the same product: shown to the
      // customer as "we are looking into this", and to admins as a flag.
      hasDuplicates: [...counts.values()].some((n) => n > 1),
      creditBalance: Math.round((user?.creditBalance || 0) * 100) / 100,
      // The Stripe portal only exists for a real Stripe customer.
      portalAvailable: !isStripeDemoMode() && subs.some((s) => !!s.stripeCustomerId && isStripeManaged(s.stripeSubId)),
    })
  } catch (error) {
    console.error('Get subscription error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * Removed: created subscriptions (active, with a fabricated payment) without
 * charging anything once Stripe was configured, and cancelled every other
 * active subscription as a side effect.
 */
export async function POST() {
  return NextResponse.json(
    {
      error:
        'This endpoint has been removed. Buy a plan with POST /api/billing/checkout, or change plan with POST /api/billing/plan-change.',
      code: 'GONE',
    },
    { status: 410 }
  )
}

const deleteSchema = z.object({
  subscriptionId: z.string().min(1).optional(),
  immediate: z.boolean().optional(),
  reason: z.string().max(2000).optional(),
})

/**
 * DELETE /api/billing/subscription  { subscriptionId, reason?, immediate? }
 *
 * A live subscription is scheduled to end at its period end (status stays
 * active until then; resume undoes it). A pending order is withdrawn: its
 * invoice is voided and an outstanding bank-transfer reference is closed.
 */
export async function DELETE(request: Request) {
  try {
    const decoded = await authed(request)
    if (!decoded) return unauthorised()

    const parsed = deleteSchema.safeParse(await request.json().catch(() => ({})))
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
    }
    const body = parsed.data

    let subscription = body.subscriptionId
      ? await db.subscription.findUnique({ where: { id: body.subscriptionId }, include: { plan: true } })
      : null
    if (body.subscriptionId && (!subscription || subscription.userId !== decoded.userId)) {
      return NextResponse.json({ error: 'Subscription not found' }, { status: 404 })
    }
    if (!subscription) {
      // Older clients send no id: allowed only when it is unambiguous.
      const live = await db.subscription.findMany({
        where: { userId: decoded.userId, status: { in: ['active', 'past_due', 'trialing'] }, cancelAtPeriodEnd: false },
        include: { plan: true },
      })
      if (live.length !== 1) {
        return NextResponse.json(
          {
            error: live.length ? 'Say which subscription to cancel (subscriptionId).' : 'No active subscription to cancel',
            code: live.length ? 'SUBSCRIPTION_REQUIRED' : 'NOT_FOUND',
          },
          { status: live.length ? 400 : 404 }
        )
      }
      subscription = live[0]!
    }

    // ── Withdraw an unpaid order ─────────────────────────────────────
    if (subscription.status === 'pending') {
      // A card or Waafi session may still be completed by the customer in
      // another tab; withdrawing now would take the money for nothing.
      const inFlight = await db.payment.findFirst({
        where: {
          subscriptionId: subscription.id,
          status: 'pending',
          method: { in: ['stripe', 'waafi'] },
          createdAt: { gte: new Date(Date.now() - DAY) },
        },
        select: { id: true },
      })
      if (inFlight) {
        return NextResponse.json(
          {
            error:
              'A card payment for this order may still be completing. If you abandoned it, you can withdraw the order 24 hours after you started it.',
            code: 'PAYMENT_IN_FLIGHT',
          },
          { status: 409 }
        )
      }
      const withdrawn = await db.subscription.updateMany({
        where: { id: subscription.id, status: 'pending' },
        data: { status: 'cancelled', cancelRequestedAt: new Date(), cancellationReason: 'Order withdrawn before payment' },
      })
      if (withdrawn.count !== 1) {
        return NextResponse.json({ error: 'This order changed while withdrawing it. Reload and try again.' }, { status: 409 })
      }
      await db.invoice.updateMany({
        where: { subscriptionId: subscription.id, status: 'unpaid', amountPaid: 0, creditApplied: 0 },
        data: { status: 'void' },
      })
      // Bank-transfer references for this order are closed, so an admin is not
      // asked to confirm money for an order the customer withdrew.
      const manual = await db.payment.findMany({
        where: { subscriptionId: subscription.id, status: 'pending', method: 'manual' },
        select: { id: true, metadata: true },
      })
      for (const p of manual) {
        let m: Record<string, unknown> = {}
        try {
          m = p.metadata ? JSON.parse(p.metadata) : {}
        } catch {
          m = {}
        }
        await db.payment.updateMany({
          where: { id: p.id, status: 'pending' },
          data: {
            status: 'failed',
            metadata: JSON.stringify({ ...m, withdrawnByCustomer: true, withdrawnAt: new Date().toISOString() }),
          },
        })
      }
      await logAudit({
        userId: decoded.userId,
        action: 'subscription.order_withdrawn',
        resource: 'subscription',
        resourceId: subscription.id,
        req: request,
        metadata: { planId: subscription.planId, planName: subscription.plan.name },
      }).catch(() => {})
      return NextResponse.json({ cancelled: true, withdrawn: true, immediate: true, canResume: false })
    }

    if (subscription.status === 'cancelled') {
      return NextResponse.json({ error: 'This subscription has already ended.' }, { status: 409 })
    }

    let cancelledViaStripe = false
    if (isStripeManaged(subscription.stripeSubId) && !isStripeDemoMode()) {
      try {
        await cancelSubscription(subscription.stripeSubId!)
        cancelledViaStripe = true
      } catch (err) {
        console.error('[subscription] cancelSubscription failed:', err)
      }
    }

    const immediate = Boolean(body.immediate)
    const reason = body.reason?.trim() ? body.reason.trim().slice(0, 500) : null
    const periodEnded = new Date(subscription.currentPeriodEnd) <= new Date()

    // Scheduling a cancellation must NOT set status='cancelled': the customer
    // has paid to the period end, and 'cancelled' is terminal (the sweep stops
    // visiting it and email-lifecycle suspends its mail within the hour).
    await db.subscription.update({
      where: { id: subscription.id },
      data: {
        ...(immediate || periodEnded ? { status: 'cancelled' } : {}),
        cancelAtPeriodEnd: true,
        autoRenew: false,
        cancelRequestedAt: new Date(),
        cancellationReason: reason,
      },
    })
    // An unpaid upgrade quote on a cancelled plan is moot.
    if (immediate || periodEnded) {
      await voidStalePlanChanges(subscription.id).catch(() => 0)
    }

    await createNotification({
      userId: decoded.userId,
      title: immediate || periodEnded ? 'Subscription cancelled' : 'Subscription set to cancel',
      message:
        immediate || periodEnded
          ? `Your ${subscription.plan.name} subscription has been cancelled and the services on it are being wound down.`
          : `Your ${subscription.plan.name} subscription will end on ${new Date(subscription.currentPeriodEnd).toLocaleDateString()}. Everything keeps working until then, and you can undo this at any point before that date.`,
      type: 'warning',
      link: '/?tab=billing',
    }).catch(() => {})

    await logAudit({
      userId: decoded.userId,
      action: 'subscription.cancel',
      resource: 'subscription',
      resourceId: subscription.id,
      req: request,
      metadata: {
        planId: subscription.planId,
        planName: subscription.plan.name,
        cancelledViaStripe,
        immediate: immediate || periodEnded,
      },
    }).catch(() => {})

    return NextResponse.json({
      cancelled: true,
      immediate: immediate || periodEnded,
      cancelAtPeriodEnd: true,
      cancelledViaStripe,
      activeUntil: subscription.currentPeriodEnd,
      canResume: !(immediate || periodEnded),
    })
  } catch (error) {
    console.error('Cancel subscription error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
