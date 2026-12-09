import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { moneyForCurrency, currenciesIn } from '@/lib/revenue'

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    // Check admin role (super_admin OR admin - backward compatible)
    if (decoded.role !== 'admin' && decoded.role !== 'super_admin') {
      return NextResponse.json(
        { error: 'Admin access required' },
        { status: 403 }
      )
    }

    const now = new Date()
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)

    const [
      totalUsers,
      totalProjects,
      totalDomains,
      totalServers,
      activeProjects,
      completedPayments,
      invoices,
      transactions,
      refunds,
    ] = await Promise.all([
      db.user.count(),
      db.project.count(),
      db.domain.count(),
      db.server.count(),
      db.project.count({ where: { status: 'running' } }),
      db.payment.count({ where: { status: 'completed' } }),
      // Money comes from invoices (cash received, per currency) and the
      // completed Transaction ledger — not only checkout Payment rows, which
      // miss bank transfers recorded on invoices and renewals.
      db.invoice.findMany({
        where: { status: { in: ['paid', 'partially_paid', 'refunded'] } },
        select: { status: true, type: true, currency: true, total: true, amountPaid: true, creditApplied: true },
      }),
      db.transaction.findMany({
        where: { status: 'completed', createdAt: { gte: monthStart } },
        select: { amount: true, currency: true, status: true, gateway: true, createdAt: true },
      }),
      db.refund.findMany({ select: { amount: true, currency: true, status: true, createdAt: true } }),
    ])

    // Get recent signups (last 30 days)
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const recentSignups = await db.user.count({
      where: { createdAt: { gte: thirtyDaysAgo } },
    })

    // Get active subscriptions
    const activeSubscriptions = await db.subscription.count({
      where: { status: 'active' },
    })

    const currencies = currenciesIn([invoices, transactions])
    const revenueByCurrency = (currencies.length ? currencies : ['USD']).map((currency) => {
      const m = moneyForCurrency({
        currency,
        since: monthStart,
        invoices,
        transactions,
        refunds,
        subscriptions: [],
      })
      return {
        currency,
        // Net of refunds, cash only (wallet credit spent is not new revenue).
        totalRevenue: m.netRevenueAllTime,
        monthlyRevenue: m.revenuePeriod,
      }
    })
    const primary = revenueByCurrency[0]!

    return NextResponse.json({
      stats: {
        totalUsers,
        recentSignups,
        totalProjects,
        activeProjects,
        totalDomains,
        totalServers,
        activeSubscriptions,
        // Primary (most used) currency; every currency is in revenueByCurrency.
        currency: primary.currency,
        totalRevenue: primary.totalRevenue,
        monthlyRevenue: primary.monthlyRevenue,
        revenueByCurrency,
        totalPayments: completedPayments,
      },
    })
  } catch (error) {
    console.error('Admin stats error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
