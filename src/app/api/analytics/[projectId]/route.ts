import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'

/**
 * GET /api/analytics/[projectId]?period=24h|7d|30d
 *
 * Traffic figures computed from recorded AnalyticsEvent rows only. Nothing is
 * estimated or invented:
 *  - totals and the error count are exact counts over the period;
 *  - every "change" figure compares with the period of the same length just
 *    before it, and is null when that period had no data;
 *  - bandwidth is not reported (no byte counts are recorded);
 *  - charts and top paths use the most recent SAMPLE_LIMIT events, and say so
 *    with `sampled: true`.
 *
 * Websites do not write access logs today (the Caddy site blocks have no
 * `log` directive), so most projects get `hasData: false` and the UI shows an
 * honest "not collected yet" state.
 */
const SAMPLE_LIMIT = 5000
const PERIODS = { '24h': 1, '7d': 7, '30d': 30 } as const
type Period = keyof typeof PERIODS

function dayKey(d: Date): string {
  return d.toISOString().split('T')[0]
}

function pctChange(current: number, previous: number): number | null {
  if (previous <= 0) return null
  return Math.round(((current - previous) / previous) * 1000) / 10
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    const token = extractTokenFromHeader(req.headers.get('authorization'))
    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const payload = await verifyTokenFresh(token)
    if (!payload) return NextResponse.json({ error: 'Invalid token' }, { status: 401 })

    const { projectId } = await params
    // Owner, any team member, admin.
    const access = await requireProjectAccess(payload, projectId, 'view')
    if (!access.ok) return access.response

    const rawPeriod = req.nextUrl.searchParams.get('period') || '7d'
    const period: Period = rawPeriod in PERIODS ? (rawPeriod as Period) : '7d'
    const days = PERIODS[period]
    const now = new Date()
    const spanMs = days * 24 * 60 * 60 * 1000
    const since = new Date(now.getTime() - spanMs)
    const prevSince = new Date(since.getTime() - spanMs)

    const cur = { projectId, timestamp: { gte: since } }
    const prev = { projectId, timestamp: { gte: prevSince, lt: since } }
    const errorWhere = { OR: [{ type: 'error' }, { status: { gte: 400 } }] }

    const [
      totalRequests,
      prevRequests,
      errorCount,
      prevErrorCount,
      avgCur,
      avgPrev,
      visitorsCur,
      visitorsPrev,
    ] = await Promise.all([
      db.analyticsEvent.count({ where: cur }),
      db.analyticsEvent.count({ where: prev }),
      db.analyticsEvent.count({ where: { ...cur, ...errorWhere } }),
      db.analyticsEvent.count({ where: { ...prev, ...errorWhere } }),
      db.analyticsEvent.aggregate({ where: { ...cur, duration: { not: null } }, _avg: { duration: true } }),
      db.analyticsEvent.aggregate({ where: { ...prev, duration: { not: null } }, _avg: { duration: true } }),
      db.analyticsEvent.groupBy({ by: ['ip'], where: { ...cur, ip: { not: null } } }),
      db.analyticsEvent.groupBy({ by: ['ip'], where: { ...prev, ip: { not: null } } }),
    ])

    // Day buckets cover the whole period, so the chart never collapses.
    const requestsByDay: Array<{ date: string; count: number; errors: number }> = []
    for (let i = days - 1; i >= 0; i--) {
      requestsByDay.push({ date: dayKey(new Date(now.getTime() - i * 86400000)), count: 0, errors: 0 })
    }

    const emptyShape = {
      period,
      hasData: false,
      sampled: false,
      totalRequests: 0,
      avgResponseTime: null as number | null,
      errorRate: null as number | null,
      uniqueVisitors: 0,
      changes: { requests: null, avgResponseTime: null, errorRate: null, uniqueVisitors: null } as Record<
        string,
        number | null
      >,
      lastEventAt: null as string | null,
      requestsByDay,
      topPaths: [] as Array<{ path: string; count: number; avgTime: number | null }>,
      responseTimeByDay: [] as Array<{ date: string; avg: number; p95: number }>,
      geoDistribution: [] as Array<{ country: string; count: number }>,
    }
    if (totalRequests === 0) return NextResponse.json(emptyShape)

    const events = await db.analyticsEvent.findMany({
      where: cur,
      orderBy: { timestamp: 'desc' },
      take: SAMPLE_LIMIT,
      select: { type: true, path: true, status: true, duration: true, country: true, timestamp: true },
    })

    const byDay = new Map(requestsByDay.map((d) => [d.date, d]))
    const rt = new Map<string, number[]>()
    const paths = new Map<string, { count: number; total: number; timed: number }>()
    const geo = new Map<string, number>()
    for (const e of events) {
      const key = dayKey(e.timestamp)
      const bucket = byDay.get(key)
      const isError = e.type === 'error' || (e.status ?? 0) >= 400
      if (bucket) {
        bucket.count++
        if (isError) bucket.errors++
      }
      if (e.duration) rt.set(key, [...(rt.get(key) ?? []), e.duration])
      if (e.path) {
        const p = paths.get(e.path) ?? { count: 0, total: 0, timed: 0 }
        p.count++
        if (e.duration) {
          p.total += e.duration
          p.timed++
        }
        paths.set(e.path, p)
      }
      if (e.country) geo.set(e.country, (geo.get(e.country) ?? 0) + 1)
    }

    const errorRate = Math.round((errorCount / totalRequests) * 10000) / 100
    const prevErrorRate = prevRequests > 0 ? (prevErrorCount / prevRequests) * 100 : null
    const avgResponseTime = avgCur._avg.duration != null ? Math.round(avgCur._avg.duration) : null
    const prevAvg = avgPrev._avg.duration

    return NextResponse.json({
      ...emptyShape,
      hasData: true,
      sampled: totalRequests > events.length,
      totalRequests,
      avgResponseTime,
      errorRate,
      uniqueVisitors: visitorsCur.length,
      changes: {
        requests: pctChange(totalRequests, prevRequests),
        avgResponseTime: avgResponseTime != null && prevAvg ? pctChange(avgResponseTime, prevAvg) : null,
        // Percentage points, not percent.
        errorRate: prevErrorRate == null ? null : Math.round((errorRate - prevErrorRate) * 100) / 100,
        uniqueVisitors: pctChange(visitorsCur.length, visitorsPrev.length),
      },
      lastEventAt: events[0]?.timestamp.toISOString() ?? null,
      requestsByDay,
      topPaths: [...paths.entries()]
        .map(([path, p]) => ({ path, count: p.count, avgTime: p.timed ? Math.round(p.total / p.timed) : null }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 8),
      responseTimeByDay: [...rt.entries()]
        .map(([date, ds]) => {
          const sorted = [...ds].sort((a, b) => a - b)
          const avg = Math.round(ds.reduce((s, d) => s + d, 0) / ds.length)
          return { date, avg, p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] }
        })
        .sort((a, b) => a.date.localeCompare(b.date)),
      geoDistribution: [...geo.entries()]
        .map(([country, count]) => ({ country, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
    })
  } catch (error) {
    console.error('Analytics summary error:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
