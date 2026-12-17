import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { histP95, parseCountries, parseHist, parseTopPaths } from '@/lib/site-traffic'

/**
 * GET /api/analytics/[projectId]?period=24h|7d|30d
 *
 * Website traffic from the site's own access log, as stored hourly by
 * lib/site-traffic-ingest. Every figure is a count of what the web server
 * served; nothing is estimated:
 *  - visitors are distinct (hashed address + browser) over the whole period;
 *  - response time is measured on page views (p95 from a histogram, so it is
 *    the upper edge of the bucket it falls in);
 *  - every change compares with the period of the same length just before,
 *    and is null when that period has no data (or visitor ids have expired);
 *  - 24h is shown by hour, 7d and 30d by day (UTC).
 */
const PERIODS = { '24h': 1, '7d': 7, '30d': 30 } as const
type Period = keyof typeof PERIODS
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Visitor ids are kept this long (lib/site-traffic-ingest). */
const VISITOR_DAYS = 35

function pctChange(current: number, previous: number | null): number | null {
  if (previous == null || previous <= 0) return null
  return Math.round(((current - previous) / previous) * 1000) / 10
}

type HourRow = {
  hour: Date
  requests: number
  pageViews: number
  botRequests: number
  errors4xx: number
  errors5xx: number
  bytesSent: bigint
  timed: number
  durationMsSum: number
  durationHist: string
  topPaths: string
  lastRequestAt: Date | null
}

function sum(rows: HourRow[]) {
  const hist = parseHist('[]')
  const t = { requests: 0, pageViews: 0, botRequests: 0, errors4xx: 0, errors5xx: 0, bytes: 0, timed: 0, msSum: 0 }
  for (const r of rows) {
    t.requests += r.requests
    t.pageViews += r.pageViews
    t.botRequests += r.botRequests
    t.errors4xx += r.errors4xx
    t.errors5xx += r.errors5xx
    t.bytes += Number(r.bytesSent)
    t.timed += r.timed
    t.msSum += r.durationMsSum
    parseHist(r.durationHist).forEach((v, i) => (hist[i] += v))
  }
  return {
    ...t,
    avgResponseMs: t.timed ? Math.round(t.msSum / t.timed) : null,
    p95ResponseMs: histP95(hist),
    serverErrorRate: t.requests ? Math.round((t.errors5xx / t.requests) * 10000) / 100 : null,
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ projectId: string }> }) {
  try {
    const token = extractTokenFromHeader(req.headers.get('authorization'))
    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const payload = await verifyTokenFresh(token)
    if (!payload) return NextResponse.json({ error: 'Invalid token' }, { status: 401 })

    const { projectId } = await params
    // Owner, any team member, admin.
    const access = await requireProjectAccess(payload, projectId, 'view')
    if (!access.ok) return access.response

    const rawPeriod = new URL(req.url).searchParams.get('period') || '7d'
    const period: Period = rawPeriod in PERIODS ? (rawPeriod as Period) : '7d'
    const days = PERIODS[period]
    const hourly = period === '24h'
    const step = hourly ? HOUR : DAY
    const now = Date.now()
    // Buckets end with the current hour/day, so the latest one is partial.
    const end = hourly ? Math.floor(now / HOUR) * HOUR + HOUR : Math.floor(now / DAY) * DAY + DAY
    const count = hourly ? 24 : days
    const since = new Date(end - count * step)
    const prevSince = new Date(since.getTime() - count * step)

    const select = {
      hour: true,
      requests: true,
      pageViews: true,
      botRequests: true,
      errors4xx: true,
      errors5xx: true,
      bytesSent: true,
      timed: true,
      durationMsSum: true,
      durationHist: true,
      topPaths: true,
      countries: true,
      lastRequestAt: true,
    } as const
    const visitorsPrevKnown = prevSince.getTime() >= now - VISITOR_DAYS * DAY
    const [cur, prev, visitorsCur, visitorsPrev, first, cursor] = await Promise.all([
      db.siteTrafficHour.findMany({ where: { projectId, hour: { gte: since } }, select, orderBy: { hour: 'asc' } }),
      db.siteTrafficHour.findMany({ where: { projectId, hour: { gte: prevSince, lt: since } }, select }),
      db.siteTrafficVisitor.groupBy({ by: ['visitor'], where: { projectId, hour: { gte: since } } }),
      visitorsPrevKnown
        ? db.siteTrafficVisitor.groupBy({ by: ['visitor'], where: { projectId, hour: { gte: prevSince, lt: since } } })
        : Promise.resolve(null),
      db.siteTrafficHour.findFirst({ where: { projectId }, orderBy: { hour: 'asc' }, select: { hour: true } }),
      db.accessLogCursor.findUnique({ where: { projectId }, select: { updatedAt: true } }),
    ])

    const totals = sum(cur)
    const before = prev.length ? sum(prev) : null

    const buckets = Array.from({ length: count }, (_, i) => ({
      start: new Date(since.getTime() + i * step).toISOString(),
      requests: 0,
      pageViews: 0,
      errors: 0,
    }))
    const timing = new Map<number, { hist: number[]; ms: number; n: number }>()
    const pages = new Map<string, { views: number; ms: number; n: number }>()
    const countries = new Map<string, number>()
    let lastRequestAt = 0
    for (const r of cur) {
      const i = Math.floor((r.hour.getTime() - since.getTime()) / step)
      const b = buckets[i]
      if (b) {
        b.requests += r.requests
        b.pageViews += r.pageViews
        b.errors += r.errors4xx + r.errors5xx
      }
      if (r.timed) {
        const t = timing.get(i) ?? { hist: parseHist('[]'), ms: 0, n: 0 }
        parseHist(r.durationHist).forEach((v, k) => (t.hist[k] += v))
        t.ms += r.durationMsSum
        t.n += r.timed
        timing.set(i, t)
      }
      for (const [path, views, ms, n] of parseTopPaths(r.topPaths)) {
        const p = pages.get(path) ?? { views: 0, ms: 0, n: 0 }
        p.views += views
        p.ms += ms
        p.n += n
        pages.set(path, p)
      }
      for (const [c, n] of parseCountries(r.countries)) countries.set(c, (countries.get(c) ?? 0) + n)
      if (r.lastRequestAt && r.lastRequestAt.getTime() > lastRequestAt) lastRequestAt = r.lastRequestAt.getTime()
    }
    const located = [...countries.values()].reduce((a, b) => a + b, 0)

    return NextResponse.json({
      period,
      granularity: hourly ? 'hour' : 'day',
      hasData: totals.requests > 0,
      /** Whether this site's access log has been read at all. */
      collecting: Boolean(cursor || first),
      collectingSince: first?.hour.toISOString() ?? null,
      lastRequestAt: lastRequestAt ? new Date(lastRequestAt).toISOString() : null,
      totals: {
        requests: totals.requests,
        pageViews: totals.pageViews,
        visitors: visitorsCur.length,
        botRequests: totals.botRequests,
        errors4xx: totals.errors4xx,
        errors5xx: totals.errors5xx,
        bytes: totals.bytes,
        avgResponseMs: totals.avgResponseMs,
        p95ResponseMs: totals.p95ResponseMs,
        serverErrorRate: totals.serverErrorRate,
      },
      changes: {
        pageViews: before ? pctChange(totals.pageViews, before.pageViews) : null,
        visitors: visitorsPrev && before ? pctChange(visitorsCur.length, visitorsPrev.length) : null,
        avgResponseMs:
          before && totals.avgResponseMs != null ? pctChange(totals.avgResponseMs, before.avgResponseMs) : null,
        // Percentage points, not percent.
        serverErrorRate:
          before && totals.serverErrorRate != null && before.serverErrorRate != null
            ? Math.round((totals.serverErrorRate - before.serverErrorRate) * 100) / 100
            : null,
      },
      buckets,
      responseTime: [...timing.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([i, t]) => ({ start: buckets[i]?.start, avg: Math.round(t.ms / t.n), p95: histP95(t.hist) ?? 0 }))
        .filter((r) => r.start),
      topPages: [...pages.entries()]
        .map(([path, p]) => ({ path, views: p.views, avgMs: p.n ? Math.round(p.ms / p.n) : null }))
        .sort((a, b) => b.views - a.views)
        .slice(0, 10),
      // Page views by visitor country (lib/geoip). Only hours counted since
      // country data started have it, so located can be below pageViews.
      countries: {
        located,
        top: [...countries.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([code, views]) => ({ code, views })),
      },
    })
  } catch (error) {
    console.error('Analytics summary error:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
