import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { moneyForCurrency, currenciesIn, cashReceived, cur } from '@/lib/revenue'

/**
 * Billing reports: financial, subscription and customer metrics.
 *
 * All figures are derived from real rows (paid invoices, active subscriptions,
 * recorded payments) — nothing here is estimated or fabricated. Where a metric
 * genuinely can't be computed yet it is returned as 0 rather than invented.
 */
async function requireAdmin(request: Request): Promise<{
  decoded: { userId: string; email: string; role: string }
} | null> {
  // SECURITY: role comes from the database, not the 7-day token — see
  // verifyTokenFresh. Also rejects suspended/closed accounts.
  const decoded = await requireAdminRole(request)
  return decoded ? { decoded } : null
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

/**
 * GET /api/admin/reports?days=30&currency=USD
 *
 * Every money figure is for ONE currency (`currency`, default: the most used
 * one); `currencies` lists the others. Counts are across all currencies.
 */
export async function GET(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (!auth) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
    }

    const { searchParams } = new URL(request.url)
    const days = Math.min(Math.max(Number(searchParams.get('days')) || 30, 1), 365)
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    const now = new Date()

    const [subs, invoices, payments, refunds, planChangeLogs, transactions] = await Promise.all([
      db.subscription.findMany({
        include: { plan: { select: { price: true, billingCycle: true, name: true, currency: true } } },
      }),
      db.invoice.findMany({
        select: {
          total: true,
          tax: true,
          discount: true,
          status: true,
          type: true,
          paidAt: true,
          dueDate: true,
          createdAt: true,
          currency: true,
          userId: true,
          amountPaid: true,
          creditApplied: true,
        },
      }),
      db.payment.findMany({
        select: {
          id: true,
          amount: true,
          currency: true,
          status: true,
          method: true,
          metadata: true,
          createdAt: true,
          userId: true,
        },
      }),
      db.refund.findMany({
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: {
          id: true,
          invoiceId: true,
          userId: true,
          amount: true,
          currency: true,
          destination: true,
          reason: true,
          status: true,
          createdAt: true,
        },
      }),
      // Plan movement isn't stored on the subscription (it only holds the
      // CURRENT plan), so upgrade/downgrade history comes from the audit log.
      db.auditLog.findMany({
        where: {
          action: { in: ['subscription.change_plan', 'subscription.change_cycle'] },
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: {
          id: true,
          userId: true,
          resourceId: true,
          metadata: true,
          createdAt: true,
        },
      }),
      db.transaction.findMany({
        where: { status: 'completed', createdAt: { gte: since } },
        select: { amount: true, currency: true, status: true, gateway: true, createdAt: true },
      }),
    ])

    const currencies = currenciesIn([invoices, payments, refunds, subs.map((x) => ({ currency: x.plan?.currency }))])
    const requested = (searchParams.get('currency') || '').trim().toUpperCase()
    const currency = requested && /^[A-Z]{3}$/.test(requested) ? requested : currencies[0] || 'USD'
    const money = moneyForCurrency({
      currency,
      since,
      now,
      invoices,
      transactions,
      refunds,
      subscriptions: subs,
    })

    // ── Subscription health ──────────────────────────────────────────
    const byStatus: Record<string, number> = {}
    for (const s of subs) byStatus[s.status] = (byStatus[s.status] || 0) + 1

    const newSubs = subs.filter((s) => new Date(s.createdAt) >= since).length
    const cancelledInPeriod = subs.filter(
      (s) =>
        s.status === 'cancelled' &&
        s.updatedAt &&
        new Date(s.updatedAt) >= since
    ).length
    const activeCount = (byStatus.active || 0) + (byStatus.trialing || 0)
    // Churn = cancellations in the period / (active at end + those cancellations).
    const churnBase = activeCount + cancelledInPeriod
    const churnRate = churnBase > 0 ? round2((cancelledInPeriod / churnBase) * 100) : 0

    const expiringSoon = subs.filter((s) => {
      if (s.status !== 'active') return false
      const end = new Date(s.currentPeriodEnd).getTime()
      return end > now.getTime() && end <= now.getTime() + 7 * 24 * 60 * 60 * 1000
    }).length

    // ── Gateway performance ──────────────────────────────────────────
    const gateways: Record<
      string,
      { total: number; completed: number; failed: number; pending: number; volume: number }
    > = {}
    for (const p of payments) {
      const g = p.method || 'unknown'
      gateways[g] ||= { total: 0, completed: 0, failed: 0, pending: 0, volume: 0 }
      gateways[g].total++
      if (p.status === 'completed') {
        gateways[g].completed++
        if (cur(p.currency) === currency) gateways[g].volume = round2(gateways[g].volume + (p.amount || 0))
      } else if (p.status === 'failed') gateways[g].failed++
      else if (p.status === 'pending') gateways[g].pending++
    }
    const gatewayRows = Object.entries(gateways).map(([name, g]) => ({
      gateway: name,
      ...g,
      successRate: g.total > 0 ? round2((g.completed / g.total) * 100) : 0,
    }))

    // ── Refunds ──────────────────────────────────────────────────────
    // Refunds reduce net revenue, so reporting gross revenue alone overstates
    // what the business actually kept.
    const refundsInCurrency = refunds.filter((r) => cur(r.currency) === currency)
    const refundsInPeriod = refundsInCurrency.filter(
      (r) => new Date(r.createdAt) >= since
    )
    const refundsByDestination: Record<string, { count: number; amount: number }> = {}
    for (const r of refundsInCurrency) {
      const d = r.destination || 'unknown'
      refundsByDestination[d] ||= { count: 0, amount: 0 }
      refundsByDestination[d].count++
      refundsByDestination[d].amount = round2(
        refundsByDestination[d].amount + (r.amount || 0)
      )
    }

    // ── Failed payments ──────────────────────────────────────────────
    const failedPayments = payments.filter((p) => p.status === 'failed')
    const failedInPeriod = failedPayments.filter(
      (p) => new Date(p.createdAt) >= since
    )
    const failedValuePeriod = round2(
      failedInPeriod.filter((p) => cur(p.currency) === currency).reduce((s, p) => s + (p.amount || 0), 0)
    )
    const attemptedInPeriod = payments.filter(
      (p) => new Date(p.createdAt) >= since
    )
    const failureRate =
      attemptedInPeriod.length > 0
        ? round2((failedInPeriod.length / attemptedInPeriod.length) * 100)
        : 0
    // Rejection reasons, where an admin recorded one.
    const failureReasons: Record<string, number> = {}
    for (const p of failedInPeriod) {
      let reason = 'Not specified'
      try {
        const m = p.metadata ? JSON.parse(p.metadata) : {}
        if (typeof m?.rejectionReason === 'string' && m.rejectionReason.trim()) {
          reason = m.rejectionReason.trim().slice(0, 120)
        }
      } catch {
        /* unparseable metadata just counts as unspecified */
      }
      failureReasons[reason] = (failureReasons[reason] || 0) + 1
    }

    // ── Plan movement (upgrades / downgrades) ────────────────────────
    let upgrades = 0
    let downgrades = 0
    let cycleChanges = 0
    let upgradeRevenue = 0
    let downgradeCredit = 0
    const planMovements: Array<Record<string, unknown>> = []
    for (const log of planChangeLogs) {
      let m: Record<string, unknown> = {}
      try {
        m = log.metadata ? JSON.parse(log.metadata) : {}
      } catch {
        m = {}
      }
      if (m.billingCycle) {
        cycleChanges++
        continue
      }
      const direction = String(m.direction || 'same')
      const proration = (m.proration || {}) as { netCharge?: number }
      const net = Number(proration.netCharge || 0)
      if (direction === 'upgrade') {
        upgrades++
        if (net > 0) upgradeRevenue = round2(upgradeRevenue + net)
      } else if (direction === 'downgrade') {
        downgrades++
        const credited = Number(m.creditIssued || 0)
        if (credited > 0) downgradeCredit = round2(downgradeCredit + credited)
      }
      planMovements.push({
        at: log.createdAt,
        subscriptionId: log.resourceId,
        direction,
        fromPlan: m.fromPlan ?? null,
        toPlan: m.toPlan ?? null,
        prorationNet: round2(net),
        creditIssued: m.creditIssued ?? null,
        invoiceNumber: m.invoiceNumber ?? null,
      })
    }

    // ── Top customers by lifetime value ──────────────────────────────
    const ltvByUser: Record<string, number> = {}
    for (const i of invoices) {
      if (cur(i.currency) !== currency) continue
      const cash = cashReceived(i)
      if (cash > 0) ltvByUser[i.userId] = round2((ltvByUser[i.userId] || 0) + cash)
    }
    const topIds = Object.entries(ltvByUser)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
    const topUsers = topIds.length
      ? await db.user.findMany({
          where: { id: { in: topIds.map(([id]) => id) } },
          select: { id: true, name: true, email: true },
        })
      : []
    const topCustomers = topIds.map(([id, value]) => {
      const u = topUsers.find((x) => x.id === id)
      return { userId: id, name: u?.name || null, email: u?.email || '—', lifetimeValue: value }
    })

    return NextResponse.json({
      periodDays: days,
      currency,
      currencies,
      // Cash received (amountPaid), never wallet credit; gross includes
      // refunded invoices and each refund is subtracted once (net).
      financial: {
        mrr: money.mrr,
        arr: money.arr,
        revenueAllTime: money.revenueAllTime,
        revenuePeriod: money.revenuePeriod,
        taxCollected: money.taxCollected,
        discountsGiven: money.discountsGiven,
        outstanding: money.outstanding,
        outstandingCount: money.outstandingCount,
        overdueCount: money.overdueCount,
        lifetimeSubsExcludedFromMrr: money.lifetimeSubsExcludedFromMrr,
        refundedAllTime: money.refundedAllTime,
        refundedPeriod: money.refundedPeriod,
        netRevenueAllTime: money.netRevenueAllTime,
        netRevenuePeriod: money.netRevenuePeriod,
      },
      refunds: {
        countAllTime: refundsInCurrency.length,
        countInPeriod: refundsInPeriod.length,
        amountAllTime: money.refundedAllTime,
        amountInPeriod: money.refundedPeriod,
        byDestination: Object.entries(refundsByDestination).map(
          ([destination, v]) => ({ destination, ...v })
        ),
        recent: refundsInCurrency.slice(0, 20),
      },
      failedPayments: {
        countAllTime: failedPayments.length,
        countInPeriod: failedInPeriod.length,
        valueInPeriod: failedValuePeriod,
        attemptsInPeriod: attemptedInPeriod.length,
        failureRatePercent: failureRate,
        reasons: Object.entries(failureReasons)
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count),
      },
      planMovement: {
        upgrades,
        downgrades,
        cycleChanges,
        upgradeRevenue,
        downgradeCredit,
        netMoves: upgrades - downgrades,
        recent: planMovements.slice(0, 20),
      },
      subscriptions: {
        total: subs.length,
        byStatus,
        active: activeCount,
        newInPeriod: newSubs,
        cancelledInPeriod,
        churnRatePercent: churnRate,
        expiringNext7Days: expiringSoon,
      },
      gateways: gatewayRows,
      topCustomers,
    })
  } catch (error) {
    console.error('[admin/reports] GET failed:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
