'use client'

/**
 * Analytics: visitors and traffic for each website, from the web server's own
 * access log (GET /api/analytics/[projectId], fed by lib/site-traffic-ingest
 * every 5 minutes). Figures are counts of what was served, never estimates.
 */
import { useState, useEffect, useCallback } from 'react'
import { apiFetch } from '@/store/auth-store'
import {
  BarChart3,
  TrendingUp,
  TrendingDown,
  Clock,
  Users,
  AlertTriangle,
  Eye,
  FileText,
  Globe2,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

type Period = '24h' | '7d' | '30d'

interface Bucket {
  start: string
  requests: number
  pageViews: number
  errors: number
}

interface AnalyticsData {
  period: Period
  granularity: 'hour' | 'day'
  hasData: boolean
  collecting: boolean
  collectingSince: string | null
  lastRequestAt: string | null
  totals: {
    requests: number
    pageViews: number
    visitors: number
    botRequests: number
    errors4xx: number
    errors5xx: number
    bytes: number
    avgResponseMs: number | null
    p95ResponseMs: number | null
    serverErrorRate: number | null
  }
  /** vs the previous period of equal length; null when there is nothing to compare. */
  changes: {
    pageViews: number | null
    visitors: number | null
    avgResponseMs: number | null
    serverErrorRate: number | null
  }
  buckets: Bucket[]
  responseTime: Array<{ start: string; avg: number; p95: number }>
  topPages: Array<{ path: string; views: number; avgMs: number | null }>
  /** Absent from an older API response. */
  countries?: { located: number; top: Array<{ code: string; views: number }> }
}

interface Project {
  id: string
  name: string
  customDomain?: string | null
}

const PERIOD_LABEL: Record<Period, string> = { '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' }

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}K`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`
  return n.toLocaleString('en-US')
}

function formatBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`
  if (b >= 1024) return `${Math.round(b / 1024)} KB`
  return `${b} B`
}

function bucketLabel(iso: string, granularity: 'hour' | 'day'): string {
  const d = new Date(iso)
  return granularity === 'hour'
    ? d.toLocaleTimeString('en-US', { hour: 'numeric' })
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** Change vs the previous period. Shown only when there is a real comparison. */
function Delta({ value, unit = '%', lowerIsBetter = false }: { value: number | null; unit?: string; lowerIsBetter?: boolean }) {
  if (value == null) return <span className="text-xs text-muted-foreground">No earlier period to compare</span>
  if (value === 0) return <span className="text-xs text-muted-foreground">Same as the previous period</span>
  const up = value > 0
  const good = lowerIsBetter ? !up : up
  const Icon = up ? TrendingUp : TrendingDown
  const color = good ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
  return (
    <span className="flex items-center gap-1">
      <Icon className={`size-3 ${color}`} aria-hidden="true" />
      <span className={`text-xs font-medium ${color}`}>
        {up ? '+' : ''}
        {value}
        {unit}
      </span>
      <span className="text-xs text-muted-foreground">vs previous</span>
    </span>
  )
}

function StatCard({
  label,
  icon: Icon,
  value,
  unit,
  note,
  children,
}: {
  label: string
  icon: React.ElementType
  value: string
  unit?: string
  note?: string
  children?: React.ReactNode
}) {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">{label}</p>
          <Icon className="size-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
        </div>
        <p className="mt-2 font-mono text-2xl font-bold tabular-nums">
          {value}
          {unit && <span className="ms-1 text-sm font-normal text-muted-foreground">{unit}</span>}
        </p>
        <div className="mt-1 min-h-4">{children}</div>
        {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
      </CardContent>
    </Card>
  )
}

/** Up to three distinct integer ticks from max down to 0. */
function axisTicks(max: number): number[] {
  if (max <= 0) return [0]
  return [...new Set([max, Math.round(max / 2), 0])]
}

// ── Traffic chart ───────────────────────────────────────────────────────
function TrafficChart({ data, granularity }: { data: Bucket[]; granularity: 'hour' | 'day' }) {
  const peak = Math.max(0, ...data.map((d) => d.requests))
  const max = Math.max(peak, 1)
  // Label every bar up to 8, otherwise about 6 evenly spaced labels.
  const every = data.length <= 8 ? 1 : Math.ceil(data.length / 6)
  const totalViews = data.reduce((s, d) => s + d.pageViews, 0)
  const totalRequests = data.reduce((s, d) => s + d.requests, 0)
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <BarChart3 className="size-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
          Traffic
        </CardTitle>
        <CardDescription>{granularity === 'hour' ? 'Per hour' : 'Per day'}: page views within all requests</CardDescription>
      </CardHeader>
      <CardContent>
        <div
          role="img"
          aria-label={`Traffic ${granularity === 'hour' ? 'per hour' : 'per day'}: ${totalViews} page views and ${totalRequests} requests in all.`}
          className="flex h-48 items-end gap-1"
        >
          <div className="flex h-44 w-9 shrink-0 flex-col justify-between pe-1 text-end font-mono text-[10px] text-muted-foreground" aria-hidden="true">
            {axisTicks(peak).map((t) => (
              <span key={t}>{formatNumber(t)}</span>
            ))}
          </div>
          <div className="flex h-48 flex-1 items-end gap-[3px]" aria-hidden="true">
            {data.map((b, i) => {
              const all = (b.requests / max) * 100
              const views = (b.pageViews / max) * 100
              return (
                <div key={b.start} className="group/bar relative flex h-full min-w-0 flex-1 flex-col items-center justify-end">
                  <div className="relative flex h-44 w-full items-end">
                    <div
                      className="relative w-full rounded-t-sm bg-indigo-200 dark:bg-indigo-500/25"
                      style={{ height: b.requests > 0 ? `${Math.max(all, 1.5)}%` : '0%' }}
                    >
                      <div
                        className="absolute inset-x-0 bottom-0 rounded-t-sm bg-indigo-600 dark:bg-indigo-400"
                        style={{ height: b.requests > 0 ? `${(views / Math.max(all, 0.0001)) * 100}%` : '0%' }}
                      />
                    </div>
                  </div>
                  <div className="pointer-events-none absolute -top-11 z-10 whitespace-nowrap rounded-md bg-foreground px-2 py-1 text-[10px] text-background opacity-0 transition-opacity group-hover/bar:opacity-100">
                    {bucketLabel(b.start, granularity)}: {formatNumber(b.pageViews)} views, {formatNumber(b.requests)} requests
                    {b.errors > 0 ? `, ${formatNumber(b.errors)} errors` : ''}
                  </div>
                  <span className="mt-1 h-3 w-full truncate text-center text-[9px] text-muted-foreground">
                    {i % every === 0 ? bucketLabel(b.start, granularity) : ''}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
        <div className="mt-2 flex items-center gap-4 ps-10 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-indigo-600 dark:bg-indigo-400" aria-hidden="true" />
            Page views
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-indigo-200 dark:bg-indigo-500/25" aria-hidden="true" />
            Other requests (files, bots)
          </span>
        </div>
      </CardContent>
    </Card>
  )
}

// ── Response time chart ─────────────────────────────────────────────────
function ResponseTimeChart({ data, granularity }: { data: AnalyticsData['responseTime']; granularity: 'hour' | 'day' }) {
  if (data.length === 0) return null
  const max = Math.max(...data.map((d) => d.p95), 1)
  const H = 160
  const x = (i: number) => (data.length === 1 ? 50 : (i / (data.length - 1)) * 100)
  const y = (v: number) => H - (v / max) * (H - 6) - 3
  // A single point is drawn as a level line across the chart, so it shows.
  const line = (key: 'avg' | 'p95') =>
    data.length === 1 ? `0,${y(data[0][key])} 100,${y(data[0][key])}` : data.map((d, i) => `${x(i)},${y(d[key])}`).join(' ')
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Clock className="size-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
          Page response time
        </CardTitle>
        <CardDescription>How long the server took to answer page views</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex items-end gap-1">
          <div className="flex w-12 shrink-0 flex-col justify-between pe-1 text-end font-mono text-[10px] text-muted-foreground" style={{ height: H }} aria-hidden="true">
            <span>{max} ms</span>
            <span>{Math.round(max / 2)} ms</span>
            <span>0</span>
          </div>
          <div className="relative flex-1" style={{ height: H }}>
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden="true">
              <div className="border-b border-border/50" />
              <div className="border-b border-border/50" />
              <div className="border-b border-border/50" />
            </div>
            <svg
              className="absolute inset-0 h-full w-full"
              viewBox={`0 0 100 ${H}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={`Average page response ${Math.round(data.reduce((s, d) => s + d.avg, 0) / data.length)} ms; slowest 5% up to ${max} ms.`}
            >
              <polyline fill="none" stroke="#f59e0b" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={line('p95')} />
              <polyline fill="none" stroke="#4f46e5" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={line('avg')} />
            </svg>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 ps-12 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-full bg-indigo-600" aria-hidden="true" />
              Average
            </span>
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-full bg-amber-500" aria-hidden="true" />
              Slowest 5%
            </span>
          </div>
          <span>
            {bucketLabel(data[0].start, granularity)} – {bucketLabel(data[data.length - 1].start, granularity)}
          </span>
        </div>
      </CardContent>
    </Card>
  )
}

// ── Top pages ───────────────────────────────────────────────────────────
function TopPages({ data }: { data: AnalyticsData['topPages'] }) {
  const max = Math.max(...data.map((d) => d.views), 1)
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <FileText className="size-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
          Top pages
        </CardTitle>
        <CardDescription>Most viewed pages</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-2.5">
          {data.map((p) => (
            <li key={p.path}>
              <div className="mb-1 flex items-center justify-between gap-3">
                <code className="min-w-0 truncate font-mono text-xs" title={p.path}>
                  {p.path}
                </code>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  <span className="font-mono text-foreground">{formatNumber(p.views)}</span> views
                  {p.avgMs != null && <span className="ms-2">{p.avgMs} ms</span>}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted/60" aria-hidden="true">
                <div className="h-full rounded-full bg-indigo-500" style={{ width: `${(p.views / max) * 100}%` }} />
              </div>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}

// ── Countries ───────────────────────────────────────────────────────────
const regionNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' })
  } catch {
    return null
  }
})()

function countryName(code: string): string {
  try {
    return regionNames?.of(code) ?? code
  } catch {
    return code
  }
}

function Countries({ data }: { data: NonNullable<AnalyticsData['countries']> }) {
  const max = Math.max(...data.top.map((d) => d.views), 1)
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Globe2 className="size-4 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
          Countries
        </CardTitle>
        <CardDescription>Where page views come from</CardDescription>
      </CardHeader>
      <CardContent>
        {data.located === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Countries appear for visits from now on.</p>
        ) : (
          <ol className="space-y-2.5">
            {data.top.map((c) => (
              <li key={c.code}>
                <div className="mb-1 flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="w-7 shrink-0 rounded border px-1 text-center font-mono text-[10px] text-muted-foreground">
                      {c.code}
                    </span>
                    <span className="truncate">{countryName(c.code)}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    <span className="font-mono text-foreground">{formatNumber(c.views)}</span>
                    <span className="ms-2">{Math.round((c.views / data.located) * 100)}%</span>
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted/60" aria-hidden="true">
                  <div className="h-full rounded-full bg-indigo-500" style={{ width: `${(c.views / max) * 100}%` }} />
                </div>
              </li>
            ))}
          </ol>
        )}
        <p className="mt-4 text-[11px] text-muted-foreground">
          Country data by{' '}
          <a href="https://db-ip.com" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
            DB-IP
          </a>{' '}
          (CC BY 4.0).
        </p>
      </CardContent>
    </Card>
  )
}

function EmptyState({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="border-dashed">
      <CardContent className="flex flex-col items-center justify-center py-16 text-center">
        <BarChart3 className="mb-4 size-12 text-muted-foreground/40" aria-hidden="true" />
        <h3 className="mb-1 text-lg font-semibold">{title}</h3>
        <div className="max-w-md text-sm text-muted-foreground">{children}</div>
      </CardContent>
    </Card>
  )
}

// ── Main panel ──────────────────────────────────────────────────────────
export default function AnalyticsPanel() {
  const [projects, setProjects] = useState<Project[]>([])
  const [projectsLoaded, setProjectsLoaded] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [period, setPeriod] = useState<Period>('7d')

  useEffect(() => {
    apiFetch('/hosting')
      .then((data) => {
        const projs: Project[] = data.projects || []
        setProjects(projs)
        if (projs.length > 0) setSelectedProjectId((cur) => cur ?? projs[0].id)
        else setLoading(false)
      })
      .catch(() => setLoading(false))
      .finally(() => setProjectsLoaded(true))
  }, [])

  const fetchAnalytics = useCallback(async () => {
    if (!selectedProjectId) return
    setLoading(true)
    setFailed(false)
    try {
      setAnalytics(await apiFetch(`/analytics/${selectedProjectId}?period=${period}`))
    } catch {
      setAnalytics(null)
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }, [selectedProjectId, period])

  useEffect(() => {
    fetchAnalytics()
  }, [fetchAnalytics])

  const selectedProject = projects.find((p) => p.id === selectedProjectId)
  const t = analytics?.totals

  if (projectsLoaded && projects.length === 0) {
    return (
      <div className="space-y-6">
        <div>
          <h2 className="text-2xl font-bold">Analytics</h2>
          <p className="mt-1 text-sm text-muted-foreground">Visitors and traffic to your websites</p>
        </div>
        <EmptyState title="No websites yet">Create a website to see who visits it.</EmptyState>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold">Analytics</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {selectedProject ? (
              <>
                <span className="font-medium text-foreground">{selectedProject.name}</span>
                {selectedProject.customDomain && <span className="font-mono"> · {selectedProject.customDomain}</span>}
              </>
            ) : (
              'Visitors and traffic to your websites'
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {projects.length > 1 && (
            <Select value={selectedProjectId || ''} onValueChange={setSelectedProjectId}>
              <SelectTrigger className="h-8 w-48" aria-label="Website">
                <SelectValue placeholder="Select website" />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="flex items-center rounded-lg border bg-muted/30 p-0.5" role="group" aria-label="Period">
            {(['24h', '7d', '30d'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                aria-pressed={period === p}
                className={cn(
                  'rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  period === p ? 'bg-indigo-600 text-white shadow-sm' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {p}
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={fetchAnalytics} className="h-8 text-xs" disabled={loading}>
            {loading ? <Loader2 className="me-1 size-3.5 animate-spin" /> : <RefreshCw className="me-1 size-3.5" />}
            Refresh
          </Button>
        </div>
      </div>

      {loading && !analytics ? (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Card key={i}>
                <CardContent className="p-5">
                  <Skeleton className="mb-2 h-4 w-24" />
                  <Skeleton className="mb-1 h-8 w-32" />
                  <Skeleton className="h-3 w-20" />
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <CardContent className="p-5">
              <Skeleton className="h-56 w-full" />
            </CardContent>
          </Card>
        </>
      ) : failed || !analytics || !t ? (
        <EmptyState title="Analytics could not be loaded">
          <p>Check your connection and try again.</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={fetchAnalytics}>
            Try again
          </Button>
        </EmptyState>
      ) : !analytics.collecting ? (
        <EmptyState title="Recording starts with the next visit">
          This website&apos;s visits are counted from its web server log. The first figures appear here a few minutes
          after someone opens the site.
        </EmptyState>
      ) : !analytics.hasData ? (
        <EmptyState title={`No visits in the ${PERIOD_LABEL[period]}`}>
          Recording since {analytics.collectingSince ? formatWhen(analytics.collectingSince) : 'recently'}. Choose a
          longer period, or check back after the site has had visitors.
        </EmptyState>
      ) : (
        <div className={cn('space-y-6 transition-opacity', loading && 'opacity-60')} aria-busy={loading}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Visitors" icon={Users} value={formatNumber(t.visitors)}>
              <Delta value={analytics.changes.visitors} />
            </StatCard>
            <StatCard label="Page views" icon={Eye} value={formatNumber(t.pageViews)}>
              <Delta value={analytics.changes.pageViews} />
            </StatCard>
            <StatCard
              label="Page response"
              icon={Clock}
              value={t.avgResponseMs == null ? '—' : String(t.avgResponseMs)}
              unit={t.avgResponseMs == null ? undefined : 'ms'}
              note={t.p95ResponseMs != null ? `Slowest 5% up to ${t.p95ResponseMs} ms` : undefined}
            >
              <Delta value={analytics.changes.avgResponseMs} lowerIsBetter />
            </StatCard>
            <StatCard
              label="Server errors"
              icon={AlertTriangle}
              value={t.serverErrorRate == null ? '—' : String(t.serverErrorRate)}
              unit={t.serverErrorRate == null ? undefined : '%'}
              note={`${formatNumber(t.errors5xx)} server errors · ${formatNumber(t.errors4xx)} not found or refused`}
            >
              <Delta value={analytics.changes.serverErrorRate} unit=" pts" lowerIsBetter />
            </StatCard>
          </div>

          <dl className="flex flex-wrap gap-x-6 gap-y-1 rounded-lg border bg-muted/20 px-4 py-2.5 text-sm">
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Requests</dt>
              <dd className="font-mono font-medium tabular-nums">{formatNumber(t.requests)}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Data sent</dt>
              <dd className="font-mono font-medium tabular-nums">{formatBytes(t.bytes)}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Bots and crawlers</dt>
              <dd className="font-mono font-medium tabular-nums">{formatNumber(t.botRequests)}</dd>
            </div>
          </dl>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <TrafficChart data={analytics.buckets} granularity={analytics.granularity} />
            {analytics.responseTime.length > 0 ? (
              <ResponseTimeChart data={analytics.responseTime} granularity={analytics.granularity} />
            ) : (
              analytics.topPages.length > 0 && <TopPages data={analytics.topPages} />
            )}
          </div>
          {((analytics.responseTime.length > 0 && analytics.topPages.length > 0) || analytics.countries) && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {analytics.responseTime.length > 0 && analytics.topPages.length > 0 && <TopPages data={analytics.topPages} />}
              {analytics.countries && <Countries data={analytics.countries} />}
            </div>
          )}

          <p className="text-xs text-muted-foreground">
            {analytics.lastRequestAt && <>Last request {formatWhen(analytics.lastRequestAt)}. </>}
            Updated every 5 minutes from the web server log. Bots are counted in requests, not in visitors or page
            views; visitors are told apart without storing their IP addresses.
          </p>
        </div>
      )}
    </div>
  )
}
