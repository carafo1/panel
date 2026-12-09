'use client'

/**
 * Operator home. Alerts first — each one names the problem and links to the
 * place it is fixed — then business figures per currency, then what happened
 * recently. All figures come from GET /api/admin/dashboard.
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertOctagon, AlertTriangle, ArrowRight, CheckCircle2, ChevronRight, RefreshCw } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { AdminSearch } from '@/components/admin/admin-search'
import { cn } from '@/lib/utils'
import type { OperatorDashboard as Data, DashboardAlert } from '@/lib/operator-dashboard'
import { ErrorState, PageHeader, ToneBadge, fmtDateTime, money, relTime, useOperatorNav } from './ui'

function AlertCard({ alert }: { alert: DashboardAlert }) {
  const navigate = useOperatorNav()
  const critical = alert.severity === 'critical'
  const Icon = critical ? AlertOctagon : AlertTriangle
  return (
    <li
      className={cn(
        'rounded-lg border bg-card',
        critical ? 'border-red-300 dark:border-red-900' : 'border-amber-300 dark:border-amber-900'
      )}
    >
      <div className="flex items-start gap-3 p-4">
        <Icon className={cn('mt-0.5 size-5 shrink-0', critical ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400')} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">{alert.title}</h3>
            <ToneBadge tone={critical ? 'danger' : 'warning'}>
              {critical ? 'Critical' : 'Warning'} · {alert.count}
            </ToneBadge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{alert.summary}</p>
          {alert.items.length > 0 && (
            <ul className="mt-2 divide-y rounded-md border text-sm">
              {alert.items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => navigate(item.target)}
                    className="flex w-full items-center gap-3 px-3 py-2 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.label}</span>
                      {item.detail && <span className="block truncate text-xs text-muted-foreground">{item.detail}</span>}
                    </span>
                    {item.at && (
                      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline" title={fmtDateTime(item.at)}>
                        {relTime(item.at)}
                      </span>
                    )}
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </li>
              ))}
              {alert.count > alert.items.length && (
                <li className="px-3 py-2 text-xs text-muted-foreground">and {alert.count - alert.items.length} more</li>
              )}
            </ul>
          )}
        </div>
        <Button size="sm" variant="outline" className="shrink-0" onClick={() => navigate(alert.target)}>
          Open <ArrowRight className="size-4" />
        </Button>
      </div>
    </li>
  )
}

function Kpi({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
    </div>
  )
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6" role="status" aria-busy="true" aria-label="Loading dashboard">
      <Skeleton className="h-24 w-full" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  )
}

export function OperatorDashboard() {
  const navigate = useOperatorNav()
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async (refresh = false) => {
    setError(null)
    if (refresh) setRefreshing(true)
    try {
      setData(await apiFetch<Data>(`/admin/dashboard${refresh ? '?refresh=1' : ''}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the dashboard')
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const header = (
    <PageHeader
      title="Dashboard"
      description={data ? `Updated ${relTime(data.generatedAt)} · figures refresh at most once a minute` : 'What needs attention across the platform.'}
      actions={
        <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={refreshing}>
          <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} /> Refresh
        </Button>
      }
    />
  )

  if (error && !data) {
    return (
      <div className="space-y-6">
        {header}
        <ErrorState message={error} onRetry={() => void load()} />
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-6">
        {header}
        <DashboardSkeleton />
      </div>
    )
  }

  const { alerts, kpis, activity } = data
  const critical = alerts.filter((a) => a.severity === 'critical').length

  return (
    <div className="space-y-6">
      {header}

      <AdminSearch onOpenCustomer={(_email, id) => id && navigate({ section: 'customers', customerId: id })} />

      {/* ── Alerts ─────────────────────────────────────────────── */}
      <section aria-labelledby="alerts-heading" className="space-y-3">
        <div className="flex items-center gap-2">
          <h2 id="alerts-heading" className="text-base font-semibold">Needs attention</h2>
          {alerts.length > 0 && (
            <span className="text-sm text-muted-foreground">
              {alerts.length} {alerts.length === 1 ? 'area' : 'areas'}
              {critical ? `, ${critical} critical` : ''}
            </span>
          )}
        </div>
        {alerts.length === 0 ? (
          <div className="flex items-center gap-3 rounded-lg border border-emerald-300 bg-emerald-50/60 p-4 text-sm dark:border-emerald-900 dark:bg-emerald-950/30" role="status">
            <CheckCircle2 className="size-5 text-emerald-600 dark:text-emerald-400" aria-hidden />
            Nothing needs attention: sites are up, backups are healthy, nothing is overdue or waiting on you.
          </div>
        ) : (
          <ul className="grid gap-3 xl:grid-cols-2">
            {alerts.map((a) => (
              <AlertCard key={a.key} alert={a} />
            ))}
          </ul>
        )}
      </section>

      {/* ── KPIs ───────────────────────────────────────────────── */}
      <section aria-labelledby="kpi-heading" className="space-y-3">
        <h2 id="kpi-heading" className="text-base font-semibold">Business</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Kpi label="Customers" value={kpis.customers.total.toLocaleString()} sub={`${kpis.customers.new30d} new in the last 30 days`} />
          <Kpi label="Active subscriptions" value={kpis.activeSubscriptions.toLocaleString()} sub="active or trialing" />
          <Kpi
            label="Websites running"
            value={`${kpis.websites.running} / ${kpis.websites.total}`}
            sub={kpis.websites.total ? `${kpis.websites.total - kpis.websites.running} not running` : 'no websites yet'}
          />
        </div>
        {kpis.money.length === 0 ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            No revenue, subscriptions or open invoices yet.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[28rem] text-sm">
              <caption className="sr-only">Revenue per currency</caption>
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2 text-start font-medium">Currency</th>
                  <th scope="col" className="px-4 py-2 text-end font-medium">Revenue this month (net)</th>
                  <th scope="col" className="px-4 py-2 text-end font-medium">MRR</th>
                  <th scope="col" className="px-4 py-2 text-end font-medium">Outstanding</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {kpis.money.map((m) => (
                  <tr key={m.currency}>
                    <th scope="row" className="px-4 py-2 text-start font-medium">{m.currency}</th>
                    <td className="px-4 py-2 text-end tabular-nums">{money(m.revenueThisMonth, m.currency)}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{money(m.mrr, m.currency)}</td>
                    <td className="px-4 py-2 text-end tabular-nums">{money(m.outstanding, m.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Activity ───────────────────────────────────────────── */}
      <section aria-labelledby="activity-heading" className="space-y-3">
        <h2 id="activity-heading" className="text-base font-semibold">Recent activity</h2>
        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="gap-0 py-0">
            <CardHeader className="border-b py-3">
              <CardTitle className="text-sm">Audit events</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {activity.audit.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">No audit events yet.</p>
              ) : (
                <ul className="divide-y text-sm">
                  {activity.audit.map((a) => (
                    <li key={a.id} className="flex items-start justify-between gap-3 px-4 py-2">
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-xs">{a.action}</span>
                        <span className="block truncate text-xs text-muted-foreground">{a.actor ?? 'system'}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground" title={fmtDateTime(a.at)}>
                        {a.status !== 'success' && <ToneBadge tone="danger" className="me-1">{a.status}</ToneBadge>}
                        {relTime(a.at)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="gap-0 py-0">
            <CardHeader className="border-b py-3">
              <CardTitle className="text-sm">New sign-ups</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {activity.signups.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">No customers yet.</p>
              ) : (
                <ul className="divide-y text-sm">
                  {activity.signups.map((u) => (
                    <li key={u.id}>
                      <button
                        type="button"
                        onClick={() => navigate({ section: 'customers', customerId: u.id })}
                        className="flex w-full items-center justify-between gap-3 px-4 py-2 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{u.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {u.email}
                            {!u.emailVerified && ' · unverified'}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground" title={fmtDateTime(u.at)}>
                          {relTime(u.at)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="gap-0 py-0">
            <CardHeader className="border-b py-3">
              <CardTitle className="text-sm">Payments received</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {activity.payments.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">No payments recorded yet.</p>
              ) : (
                <ul className="divide-y text-sm">
                  {activity.payments.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => navigate({ section: 'customers', customerId: p.userId, customerTab: 'invoices' })}
                        className="flex w-full items-center justify-between gap-3 px-4 py-2 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="min-w-0">
                          <span className="block font-medium tabular-nums">{money(p.amount, p.currency)}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {p.email ?? 'customer'} · {p.gateway}
                            {p.invoiceNumber ? ` · ${p.invoiceNumber}` : ''}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground" title={fmtDateTime(p.at)}>
                          {relTime(p.at)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </section>
    </div>
  )
}
