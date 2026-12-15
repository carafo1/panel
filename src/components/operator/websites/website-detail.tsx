'use client'

/**
 * One website, for operators. Deep-linkable: /?tab=websites&site=<id>.
 * The database view loads first; the container's live state is read from the
 * server separately (bounded server-side), so a slow server never blocks it.
 */
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, ExternalLink, RefreshCw, ShieldAlert } from 'lucide-react'
import { apiFetch, ApiRequestError } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { EmptyState, ErrorState, FieldList, InlineSpinner, LoadingRows, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime, useOperatorNav } from '../ui'
import { WebsiteActions } from './website-actions'
import { BackupsTab, DeploymentsTab, DomainsSslTab, MonitorsTab, WebsiteAuditTab } from './website-tabs'
import { fmtGB, fmtMB, type WebsiteDetail, type WebsiteLive } from './types'
import { hasCompletedRun, managedAppName, siteTypeLabel, usesDeployPipeline } from '@/lib/site-type'

/** Where a coded app's files come from (Project.deploymentSource). */
const SOURCE_LABEL: Record<string, string> = {
  git: 'Git repository',
  zip: 'Uploaded ZIP',
  manual: 'Starter files',
  template: 'Template',
  imported: 'Imported site',
}

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'deployments', label: 'Deployments' },
  { id: 'backups', label: 'Backups' },
  { id: 'domains', label: 'Domains & SSL' },
  { id: 'monitors', label: 'Uptime' },
  { id: 'audit', label: 'Audit' },
] as const

function Meter({ label, used, allotted }: { label: string; used: string | null; allotted: string }) {
  return (
    <div className="rounded-lg border bg-card px-3 py-2">
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular-nums">
        {used ?? <span className="font-normal text-muted-foreground">not measured</span>}
        <span className="font-normal text-muted-foreground"> of {allotted}</span>
      </p>
    </div>
  )
}

function LivePanel({ data, live, error }: { data: WebsiteDetail; live: WebsiteLive | null; error: string | null }) {
  const w = data.website
  const c = live?.container
  return (
    <section aria-labelledby="live-heading" className="space-y-3 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="live-heading" className="text-sm font-semibold">Container</h2>
        {live?.simulated && <ToneBadge tone="neutral" title="This server runs in demo mode; nothing real is running.">Simulated server</ToneBadge>}
      </div>
      {error ? (
        <ErrorState message={error} />
      ) : !live ? (
        <InlineSpinner label="Reading the container from the server" />
      ) : !c ? (
        <p className="text-sm text-muted-foreground">{live.containerError}</p>
      ) : (
        <FieldList
          items={[
            ['State', <StatusBadge key="s" status={c.state === 'exited' ? 'stopped' : c.state === 'not_found' ? 'error' : c.state} title={c.status} />],
            ['Docker status', c.status || '—'],
            ['Container', <span key="n" className="font-mono text-xs">{c.name}</span>],
            ['Image', <span key="i" className="font-mono text-xs">{c.image || '—'}</span>],
            ['Ports', c.ports.length ? c.ports.join(', ') : '—'],
            ['Created', c.createdAt ? fmtDateTime(c.createdAt) : '—'],
          ]}
        />
      )}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Meter label="Memory" used={live?.usage ? fmtMB(live.usage.ramUsedMB) : null} allotted={fmtMB(w.resourceRamMB)} />
        <Meter label="Disk" used={live?.usage ? fmtGB(live.usage.storageUsedGB) : null} allotted={w.resourceStorageGB != null ? `${w.resourceStorageGB} GB` : '—'} />
        <Meter label="CPU" used={live?.usage ? `${live.usage.cpuPercent.toFixed(1)} %` : null} allotted={w.resourceCpuCores != null ? `${w.resourceCpuCores} core${w.resourceCpuCores === 1 ? '' : 's'}` : '—'} />
      </div>
    </section>
  )
}

export function WebsiteDetailView({ siteId }: { siteId: string }) {
  const navigate = useOperatorNav()
  const [data, setData] = useState<WebsiteDetail | null>(null)
  const [error, setError] = useState<{ message: string; status?: number } | null>(null)
  const [live, setLive] = useState<WebsiteLive | null>(null)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [tab, setTab] = useState<string>('overview')

  const load = useCallback(async () => {
    setRefreshing(true)
    setError(null)
    const base = `/admin/websites/${encodeURIComponent(siteId)}`
    try {
      setData(await apiFetch<WebsiteDetail>(base))
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : 'Could not load the website', status: e instanceof ApiRequestError ? e.status : undefined })
      setRefreshing(false)
      return
    }
    setRefreshing(false)
    setLive(null)
    setLiveError(null)
    try {
      setLive(await apiFetch<WebsiteLive>(`${base}?live=1`))
    } catch (e) {
      setLiveError(e instanceof Error ? e.message : 'Could not read the container')
    }
  }, [siteId])

  useEffect(() => {
    void load()
  }, [load])

  /** The page's data only (no live container read): for polling a running backup. */
  const refreshData = useCallback(async () => {
    try {
      setData(await apiFetch<WebsiteDetail>(`/admin/websites/${encodeURIComponent(siteId)}`))
    } catch {
      /* the next poll or a manual refresh tries again */
    }
  }, [siteId])

  // A backup is running (or uploading off-site): refresh quietly until it ends.
  const backupBusy = !!data && (data.backupRunning || data.backups.some((b) => b.status === 'running' || b.offsiteStatus === 'pending' || b.offsiteStatus === 'uploading'))
  useEffect(() => {
    if (!backupBusy) return
    const t = setInterval(() => void refreshData(), 5000)
    return () => clearInterval(t)
  }, [backupBusy, refreshData])

  const back = (
    <Button variant="ghost" size="sm" className="-ms-2" onClick={() => navigate({ section: 'websites' })}>
      <ArrowLeft className="size-4" /> All websites
    </Button>
  )

  if (error && !data) {
    return (
      <div className="space-y-4">
        {back}
        {error.status === 404 ? <EmptyState title="Website not found" body="It does not exist or was deleted." /> : <ErrorState message={error.message} onRetry={() => void load()} />}
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-4">
        {back}
        <LoadingRows rows={8} label="Loading website" />
      </div>
    )
  }

  const w = data.website
  // A managed WordPress site is installed, then has its settings re-applied:
  // its "deployments" are an install and settings changes (lib/site-type).
  const pipeline = usesDeployPipeline(w)
  const app = managedAppName(w)
  const tabs = TABS.map((t) => (t.id === 'deployments' && !pipeline ? { ...t, label: 'Installs & settings' } : t))
  const counts: Record<string, number> = {
    deployments: w.deployments.length,
    backups: data.backups.length,
    domains: w.websiteDomains.length,
    monitors: w.monitors.length,
    audit: data.audit.length,
  }
  const latestBackup = data.backups[0]

  return (
    <div className="space-y-5">
      {back}
      <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{w.name}</h1>
          {w.address ? (
            <a
              href={`https://${w.address}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex max-w-full items-center gap-1 truncate text-sm text-muted-foreground hover:text-foreground hover:underline"
            >
              {w.address} <ExternalLink className="size-3.5 shrink-0" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : (
            <p className="text-sm text-muted-foreground">No domain connected: visitors cannot reach this site.</p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            <StatusBadge status={w.status} />
            <ToneBadge tone="neutral">{siteTypeLabel(w)}</ToneBadge>
            {w.environment !== 'production' && <ToneBadge tone="neutral">{w.environment}</ToneBadge>}
            {latestBackup?.status === 'failed' && <ToneBadge tone="danger">Last backup failed</ToneBadge>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing} aria-label="Reload website">
            <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
          </Button>
          <WebsiteActions data={data} reload={load} />
        </div>
      </header>

      {w.status === 'suspended' && (
        <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            {data.suspension ? (
              <>
                Suspended {fmtDateTime(data.suspension.at)} by {data.suspension.by ?? 'an operator'}
                {data.suspension.reason ? <>: {data.suspension.reason}</> : null}. The customer cannot {pipeline ? 'redeploy' : 'apply settings to'} or restart it.
              </>
            ) : (
              'Suspended with the owner’s account or plan (unpaid invoice or account suspension). Restoring the account or settling the invoice brings it back.'
            )}
          </p>
        </div>
      )}

      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <TabsList className="w-max" aria-label="Website sections">
            {tabs.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
                {counts[t.id] ? <span className="ms-1 text-xs text-muted-foreground tabular-nums">{counts[t.id]}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="overview" className="mt-0 space-y-4">
          <section className="rounded-lg border bg-card p-4">
            <FieldList
              items={[
                [
                  'Owner',
                  <button
                    key="o"
                    type="button"
                    className="max-w-full truncate rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => navigate({ section: 'customers', customerId: w.user.id, customerTab: 'websites' })}
                  >
                    {w.user.name} · {w.user.email}
                  </button>,
                ],
                ['Plan', w.plans.length ? w.plans.map((p) => `${p.name}${p.status !== 'active' ? ` (${p.status.replace(/_/g, ' ')})` : ''}`).join(', ') : 'No hosting plan'],
                ['Stack', [w.stack, w.runtime && `${w.runtime}${w.runtimeVersion ? ` ${w.runtimeVersion}` : ''}`].filter(Boolean).join(' · ')],
                ['Server', w.server ? `${w.server.name} (${w.server.region}, ${w.server.healthStatus})` : 'Not on a server'],
                [
                  'Source',
                  pipeline
                    ? w.repoUrl
                      ? `${w.repoUrl} @ ${w.sourceBranch ?? 'main'}`
                      : SOURCE_LABEL[w.deploymentSource ?? ''] ?? w.deploymentSource ?? '—'
                    : w.deploymentSource === 'imported'
                      ? `${app} (imported site)`
                      : `${app} (one-click install)`,
                ],
                [
                  pipeline ? 'Last deploy' : 'Last install or settings change',
                  w.lastDeployedAt
                    ? `${relTime(w.lastDeployedAt)} (${fmtDateTime(w.lastDeployedAt)})`
                    : pipeline
                      ? 'Never'
                      : hasCompletedRun({ deployments: w.deployments })
                        ? 'Installed'
                        : 'Not installed yet',
                ],
                ['Created', fmtDate(w.createdAt)],
                ['Staging copy', data.staging ? `${data.staging.subdomain} (${data.staging.status})` : 'None'],
              ]}
            />
          </section>
          <LivePanel data={data} live={live} error={liveError} />
          <Button variant="outline" size="sm" onClick={() => navigate({ section: 'websites', ownerId: w.user.id })}>
            All websites of this owner
          </Button>
        </TabsContent>
        <TabsContent value="deployments" className="mt-0">
          <DeploymentsTab data={data} pipeline={pipeline} />
        </TabsContent>
        <TabsContent value="backups" className="mt-0">
          <BackupsTab data={data} reload={refreshData} />
        </TabsContent>
        <TabsContent value="domains" className="mt-0">
          <DomainsSslTab data={data} />
        </TabsContent>
        <TabsContent value="monitors" className="mt-0">
          <MonitorsTab data={data} />
        </TabsContent>
        <TabsContent value="audit" className="mt-0">
          <WebsiteAuditTab data={data} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
