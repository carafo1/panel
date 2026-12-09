import { NextResponse } from 'next/server'
import { verifyToken, extractTokenFromHeader, requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import {
  changeSubscriptionPlan,
  transferSubscription,
  forceCancelSubscription,
} from '@/lib/subscription-changes'
import { renewSubscription } from '@/lib/renewals'
import { resetUsage } from '@/lib/usage'
import {
  isStripeManaged,
  planChangeBlocker,
  conflictIfActivated,
  findDuplicateSubscriptions,
} from '@/lib/subscription-rules'

/**
 * Admin subscription management.
 *
 * With offline payments the admin is the billing system: they need to see
 * who is active/expiring/suspended and be able to extend a period when
 * someone pays late.
 */
async function requireAdmin(request: Request): Promise<{
  decoded: { userId: string; email: string; role: string }
} | null> {
  // SECURITY: role comes from the database, not the 7-day token — see
  // verifyTokenFresh. Also rejects suspended/closed accounts.
  const decoded = await requireAdminRole(request)
  return decoded ? { decoded } : null
}


/** GET /api/admin/subscriptions?status=active|past_due|suspended|all */
export async function GET(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (!auth) {
      return NextResponse.json(
        { error: 'Admin access required' },
        { status: 403 }
      )
    }

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')

    // Safety net: customers paying for two subscriptions in the same slot
    // (e.g. Starter AND Professional hosting). Read-only; recommends which to
    // cancel. scripts/find-duplicate-subscriptions.ts prints the same report.
    if (searchParams.get('view') === 'duplicates') {
      const duplicates = await findDuplicateSubscriptions()
      return NextResponse.json({ duplicates, count: duplicates.length })
    }
    const limit = Math.min(Number(searchParams.get('limit')) || 200, 500)

    const subs = await db.subscription.findMany({
      where: { ...(status && status !== 'all' ? { status } : {}) },
      orderBy: { currentPeriodEnd: 'asc' },
      take: limit,
      include: {
        user: { select: { id: true, name: true, email: true } },
        plan: { select: { id: true, name: true, price: true } },
      },
    })

    const now = Date.now()
    const items = subs.map((s) => {
      const end = new Date(s.currentPeriodEnd)
      const daysLeft = Math.ceil((end.getTime() - now) / (24 * 60 * 60 * 1000))
      return {
        id: s.id,
        status: s.status,
        user: s.user,
        plan: s.plan,
        currentPeriodStart: s.currentPeriodStart,
        currentPeriodEnd: s.currentPeriodEnd,
        cancelAtPeriodEnd: s.cancelAtPeriodEnd,
        createdAt: s.createdAt,
        // Stripe-backed subs are driven by Stripe webhooks — the billing
        // sweep skips them and the admin shouldn't hand-edit their periods.
        // NOTE: checkout stamps a `sub_sim_*` sentinel on locally-simulated
        // subscriptions; those are NOT Stripe-managed and must stay editable.
        managedByStripe: isStripeManaged(s.stripeSubId),
        autoRenew: (s as { autoRenew?: boolean }).autoRenew !== false,
        lastRenewedAt: (s as { lastRenewedAt?: Date | null }).lastRenewedAt ?? null,
        renewalAttempts: (s as { renewalAttempts?: number }).renewalAttempts ?? 0,
        lastRenewalError:
          (s as { lastRenewalError?: string | null }).lastRenewalError ?? null,
        // A scheduled cancellation deliberately keeps status='active', so an
        // operator scanning the list cannot otherwise tell it is leaving.
        endsOn: s.cancelAtPeriodEnd ? s.currentPeriodEnd : null,
        canResume:
          s.cancelAtPeriodEnd &&
          s.status !== 'cancelled' &&
          end.getTime() > now,
        cancelRequestedAt:
          (s as { cancelRequestedAt?: Date | null }).cancelRequestedAt ?? null,
        cancellationReason:
          (s as { cancellationReason?: string | null }).cancellationReason ?? null,
        daysLeft,
        expired: end.getTime() <= now,
        // Plan change is only offered on a running subscription; the UI hides
        // the action and shows why otherwise.
        planChangeBlockedReason: planChangeBlocker(s),
      }
    })
    const duplicates = await findDuplicateSubscriptions().catch(() => [])
    const duplicateIds = new Set(duplicates.flatMap((g) => g.subscriptions.map((x) => x.id)))

    return NextResponse.json({
      subscriptions: items.map((i) => ({ ...i, duplicate: duplicateIds.has(i.id) })),
      duplicateCustomers: duplicates.length,
      counts: {
        active: items.filter((i) => i.status === 'active').length,
        pending: items.filter((i) => i.status === 'pending').length,
        past_due: items.filter((i) => i.status === 'past_due').length,
        suspended: items.filter((i) => i.status === 'suspended').length,
        cancelled: items.filter((i) => i.status === 'cancelled').length,
      },
    })
  } catch (error) {
    console.error('[admin/subscriptions] GET failed:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

/**
 * PATCH /api/admin/subscriptions
 * Body: { id, action: "extend" | "activate" | "suspend" | "cancel", days?: number }
 *
 * "extend" is the common one: a customer paid by bank transfer, so push the
 * period out and put the subscription back to active.
 */
export async function PATCH(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (!auth) {
      return NextResponse.json(
        { error: 'Admin access required' },
        { status: 403 }
      )
    }

    const body = (await request.json().catch(() => ({}))) as {
      id?: string
      action?: string
      days?: number
      planId?: string
      billingCycle?: string
      newUserId?: string
      reason?: string
      prorate?: boolean
      autoRenew?: boolean
    }
    const id = body.id
    const action = (body.action || '').toLowerCase()
    if (!id || !action) {
      return NextResponse.json(
        { error: 'id and action are required' },
        { status: 400 }
      )
    }

    const sub = await db.subscription.findUnique({
      where: { id },
      include: { plan: { select: { name: true } } },
    })
    if (!sub) {
      return NextResponse.json(
        { error: 'Subscription not found' },
        { status: 404 }
      )
    }
    if (isStripeManaged(sub.stripeSubId) && action !== 'cancel') {
      return NextResponse.json(
        {
          error:
            'This subscription is managed by Stripe — change it in Stripe so the two stay in sync.',
        },
        { status: 400 }
      )
    }

    // ── Renew now (raises the next period's invoice) ─────────────────
    if (action === 'renew') {
      const result = await renewSubscription({
        subscriptionId: id,
        force: true,
        adminUserId: auth.decoded.userId,
      })
      if (!result.success) {
        return NextResponse.json(
          { error: result.error || result.skipped || 'Renewal failed' },
          { status: 400 }
        )
      }
      await logAudit({
        userId: auth.decoded.userId,
        action: 'subscription.renew',
        resource: 'subscription',
        resourceId: id,
        req: request,
        metadata: {
          invoiceNumber: result.invoiceNumber ?? null,
          paidFromCredit: result.paidFromCredit ?? false,
        },
      }).catch(() => {})
      return NextResponse.json({
        ...result,
        success: true,
        message: result.paidFromCredit
          ? `Renewed — invoice ${result.invoiceNumber} paid from account credit.`
          : `Renewed — invoice ${result.invoiceNumber} raised.`,
      })
    }

    // ── Reset usage counters ─────────────────────────────────────────
    if (action === 'reset_usage') {
      const result = await resetUsage({
        userId: sub.userId,
        subscriptionId: id,
      })
      await logAudit({
        userId: auth.decoded.userId,
        action: 'subscription.reset_usage',
        resource: 'subscription',
        resourceId: id,
        req: request,
        metadata: { deletedSnapshots: result.deleted },
      }).catch(() => {})
      return NextResponse.json({
        success: true,
        message: `Usage reset — ${result.deleted} snapshot(s) cleared.`,
      })
    }

    // ── Toggle auto-renew ────────────────────────────────────────────
    if (action === 'auto_renew') {
      const enabled = body.autoRenew !== false
      await db.subscription.update({
        where: { id },
        data: { autoRenew: enabled, ...(enabled ? { renewalAttempts: 0 } : {}) },
      })
      await logAudit({
        userId: auth.decoded.userId,
        action: 'subscription.auto_renew',
        resource: 'subscription',
        resourceId: id,
        req: request,
        metadata: { autoRenew: enabled },
      }).catch(() => {})
      return NextResponse.json({
        success: true,
        message: `Auto-renew ${enabled ? 'enabled' : 'disabled'}.`,
      })
    }

    // A billing-cycle change used to re-base the period with no invoice — a
    // free extension. A different cycle is a different plan: change_plan
    // validates it and invoices the difference.
    if (action === 'change_cycle') {
      return NextResponse.json(
        {
          error:
            'Changing the billing cycle directly is no longer supported. Move the subscription to a plan with the wanted cycle using change_plan, which raises the matching invoice.',
          code: 'USE_CHANGE_PLAN',
        },
        { status: 400 }
      )
    }

    // ── Lifecycle actions delegated to the shared library ────────────
    if (
      action === 'change_plan' ||
      action === 'transfer' ||
      action === 'force_cancel'
    ) {
      let result: { success: boolean; error?: string; [key: string]: unknown }

      if (action === 'change_plan') {
        if (!body.planId) {
          return NextResponse.json(
            { error: 'planId is required' },
            { status: 400 }
          )
        }
        result = { ...(await changeSubscriptionPlan({
          subscriptionId: id,
          newPlanId: body.planId,
          prorate: body.prorate,
          adminUserId: auth.decoded.userId,
        })) }
      } else if (action === 'transfer') {
        if (!body.newUserId || typeof body.newUserId !== 'string') {
          return NextResponse.json(
            { error: 'newUserId is required' },
            { status: 400 }
          )
        }
        if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
          return NextResponse.json(
            { error: 'A reason is required to transfer a subscription.' },
            { status: 400 }
          )
        }
        const t = await transferSubscription({
          subscriptionId: id,
          newUserId: body.newUserId,
          reason: body.reason,
        })
        if (!t.success) {
          return NextResponse.json({ error: t.error }, { status: t.status || 400 })
        }
        result = { ...t }
      } else {
        result = await forceCancelSubscription({
          subscriptionId: id,
          reason: body.reason,
        })
      }

      if (!result.success) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }

      await logAudit({
        userId: auth.decoded.userId,
        action: `subscription.${action}`,
        resource: 'subscription',
        resourceId: id,
        req: request,
        metadata: {
          planId: body.planId ?? null,
          billingCycle: body.billingCycle ?? null,
          newUserId: body.newUserId ?? null,
          previousUserId: action === 'transfer' ? sub.userId : null,
          reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : null,
          proration: result.proration ?? null,
          invoiceNumber: result.invoiceNumber ?? null,
          // The audit log is the only record of plan MOVEMENT — the
          // subscription row only ever holds the current plan — so the
          // upgrade/downgrade report reads these fields.
          direction: result.direction ?? null,
          fromPlan: sub.plan?.name ?? null,
          toPlan: result.toPlanName ?? null,
          creditIssued: result.creditIssued ?? null,
          subscriptionUserId: sub.userId,
        },
      }).catch(() => {})

      return NextResponse.json(result)
    }

    let data: Record<string, unknown> = {}
    let message = ''

    // Every action below that leaves the subscription active must not give the
    // customer a second live subscription for the same product.
    if (
      ['extend', 'activate', 'resume'].includes(action) &&
      !['active', 'trialing'].includes(sub.status)
    ) {
      const other = await conflictIfActivated(id)
      if (other) {
        return NextResponse.json(
          {
            error: `The customer already has a live ${other.planName} subscription (${other.status}) for this product. Reactivating this one would bill them twice. Change the plan on that subscription instead.`,
            code: 'DUPLICATE_SUBSCRIPTION',
            conflictingSubscriptionId: other.id,
          },
          { status: 409 }
        )
      }
    }

    if (action === 'extend') {
      const days = Number(body.days)
      if (!Number.isFinite(days) || days <= 0 || days > 3650) {
        return NextResponse.json(
          { error: 'days must be between 1 and 3650' },
          { status: 400 }
        )
      }
      // Extend from whichever is later: now, or the existing end date. That
      // way extending an already-expired sub gives a full period from today
      // rather than silently landing in the past.
      const base = Math.max(
        Date.now(),
        new Date(sub.currentPeriodEnd).getTime()
      )
      const newEnd = new Date(base + days * 24 * 60 * 60 * 1000)
      data = {
        currentPeriodEnd: newEnd,
        status: 'active',
        cancelAtPeriodEnd: false,
      }
      message = `Extended by ${days} day${days === 1 ? '' : 's'} — now active until ${newEnd.toDateString()}.`
    } else if (action === 'activate') {
      data = { status: 'active' }
      message = 'Subscription activated.'
    } else if (action === 'suspend') {
      data = { status: 'suspended' }
      message = 'Subscription suspended.'
    } else if (action === 'cancel') {
      // Schedule, don't terminate. This wrote status='cancelled' AND
      // cancelAtPeriodEnd=true together, which cannot both be true: 'cancelled'
      // is terminal, so the customer lost the service they had already paid
      // for and email-lifecycle suspended their mailboxes within the hour.
      // `force_cancel` above is the deliberate immediate path; this is the
      // one an operator reaches for on a normal "please cancel me" request,
      // and it now behaves exactly like the customer's own Cancel button.
      const alreadyEnded = new Date(sub.currentPeriodEnd) <= new Date()
      data = {
        ...(alreadyEnded ? { status: 'cancelled' } : {}),
        cancelAtPeriodEnd: true,
        autoRenew: false,
        cancelRequestedAt: new Date(),
        cancellationReason:
          typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 500)
            : 'Cancelled by an administrator',
      }
      message = alreadyEnded
        ? 'Subscription cancelled — its billing period had already ended.'
        : `Subscription will end on ${new Date(sub.currentPeriodEnd).toDateString()}. Service continues until then, and this can be undone with "resume".`
    } else if (action === 'resume') {
      // The way back from a scheduled cancellation. Without it an operator's
      // only options were to leave it or force_cancel — there was no undo.
      if (sub.status === 'cancelled') {
        return NextResponse.json(
          {
            error:
              'This subscription has already ended. Use extend, or have the customer purchase again.',
          },
          { status: 409 }
        )
      }
      data = {
        status: 'active',
        cancelAtPeriodEnd: false,
        autoRenew: true,
        cancelRequestedAt: null,
        cancellationReason: null,
      }
      message = 'Cancellation reversed — the subscription will renew as normal.'
    } else {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }

    const updated = await db.subscription.update({ where: { id }, data })

    await logAudit({
      userId: auth.decoded.userId,
      action: `subscription.${action}`,
      resource: 'subscription',
      resourceId: id,
      req: request,
      metadata: { days: body.days ?? null, plan: sub.plan?.name ?? null },
    }).catch(() => {})

    await createNotification({
      userId: sub.userId,
      title:
        action === 'suspend'
          ? 'Subscription Suspended'
          : action === 'cancel'
            ? 'Subscription Cancelled'
            : 'Subscription Updated',
      message:
        action === 'extend'
          ? `Your ${sub.plan?.name || 'hosting'} plan is active until ${new Date(updated.currentPeriodEnd).toDateString()}.`
          : message,
      type:
        action === 'suspend' || action === 'cancel' ? 'warning' : 'success',
      link: '/?tab=billing',
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      message,
      subscription: {
        id: updated.id,
        status: updated.status,
        currentPeriodEnd: updated.currentPeriodEnd,
      },
    })
  } catch (error) {
    console.error('[admin/subscriptions] PATCH failed:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
