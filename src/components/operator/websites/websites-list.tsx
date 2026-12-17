'use client'

/**
 * Every customer's websites: server-side search (site, domain, owner email),
 * filters, sort and pagination. A row opens the website page.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, Loader2, Search, X, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { useReasonDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  EmptyState,
  ErrorState,
  FilterSelect,
  LoadingRows,
  PageHeader,
  Pager,
  StatusBadge,
  ToneBadge,
  fmtDateTime,
  relTime,
  useOperatorNav,
} from '../ui'
import { isSuccessfulRun, siteTypeLabel } from '@/lib/site-type'
import { fmtMB, type WebsiteListResponse, type WebsiteRow } from './types'

const SORTS = [
  { value: 'created_desc', label: 'Newest first' },
  { value: 'created_asc', label: 'Oldest first' },
  { value: 'name_asc', label: 'Name A–Z' },
  { value: 'deployed_desc', label: 'Recently updated' },
  { value: 'owner_asc', label: 'Owner A–Z' },
]
const STATUSES = [
  { value: '', label: 'Any status' },
  { value: 'running', label: 'Running' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'error', label: 'Error' },
  { value: 'suspended', label: 'Suspended' },
  { value: 'deploying', label: 'Deploying' },
  { value: 'creating', label: 'Creating' },
]

function Ssl({ w }: { w: WebsiteRow }) {
  if (!w.customDomain) return <span className="text-xs text-muted-foreground">No domain</span>
  if (!w.ssl.enabled) return <ToneBadge tone="neutral">Off</ToneBadge>
  const tone = w.ssl.status === 'issued' ? 'success' : w.ssl.status === 'failed' ? 'danger' : w.ssl.status === 'none' ? 'neutral' : 'warning'
  return (
    <ToneBadge tone={tone} title={w.ssl.expiresAt ? `Expires ${fmtDateTime(w.ssl.expiresAt)}` : undefined}>
      {w.ssl.status}
    </ToneBadge>
  )
}

function Backup({ w }: { w: WebsiteRow }) {
  if (!w.lastBackup) return <span className="text-xs text-muted-foreground">None</span>
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-xs" title={fmtDateTime(w.lastBackup.at)}>
      {w.lastBackup.failed ? <ToneBadge tone="danger">Failed</ToneBadge> : null}
      <span className="text-muted-foreground">{relTime(w.lastBackup.at)}</span>
    </span>
  )
}

function Deploy({ w }: { w: WebsiteRow }) {
  if (!w.lastDeploy) return <span className="text-xs text-muted-foreground">Never</span>
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-xs" title={fmtDateTime(w.lastDeploy.at)}>
      {!isSuccessfulRun(w.lastDeploy.status) && <StatusBadge status={w.lastDeploy.status} />}
      <span className="text-muted-foreground">{relTime(w.lastDeploy.at)}</span>
    </span>
  )
}

const BULK = [
  { value: 'backup', label: 'Back up', help: 'A manual backup of each site, in the background.' },
  { value: 'restart', label: 'Restart', help: 'Restart each site’s container.' },
  { value: 'redeploy', label: 'Redeploy / apply settings', help: 'Coded apps are rebuilt from their source; WordPress sites get their settings re-applied to the same files and database. One after another.' },
  { value: 'suspend', label: 'Suspend', help: 'Take each site offline; owners are notified.' },
  { value: 'unsuspend', label: 'Unsuspend', help: 'Bring each suspended site back; owners are notified.' },
] as const
type BulkValue = (typeof BULK)[number]['value']
interface BulkResult { id: string; name: string | null; success: boolean; status: number; message: string }

/** Select rows → one action, one reason → per-site results. */
function BulkBar({ selected, clear, done }: { selected: string[]; clear: () => void; done: () => void }) {
  const [action, setAction] = useState<BulkValue>('backup')
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<{ action: string; rows: BulkResult[] } | null>(null)
  const [askReason, reasonDialog] = useReasonDialog()
  const def = BULK.find((b) => b.value === action)!

  const run = async () => {
    const reason = await askReason({
      title: `${def.label} ${selected.length} website${selected.length === 1 ? '' : 's'}?`,
      body: `${def.help} Every site is audited separately with this reason.`,
      cta: def.label,
      destructive: action === 'suspend',
      label: 'Reason',
    })
    if (!reason) return
    setBusy(true)
    try {
      const r = await apiFetch<{ results: BulkResult[]; summary: { ok: number; failed: number } }>('/admin/websites/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids: selected, action, reason }),
      })
      setResults({ action: def.label, rows: r.results })
      if (r.summary.failed === 0) toast.success(`${def.label}: done for ${r.summary.ok} website(s)`)
      else toast.warning(`${def.label}: ${r.summary.ok} done, ${r.summary.failed} not done`)
      clear()
      done()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'The bulk action failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {selected.length > 0 && (
        <div role="region" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-2.5">
          <span className="text-sm font-medium tabular-nums">{selected.length} selected</span>
          <label htmlFor="bulk-action" className="sr-only">Action</label>
          <select id="bulk-action" className="h-8 rounded-md border border-input bg-background px-2 text-sm" value={action} onChange={(e) => setAction(e.target.value as BulkValue)}>
            {BULK.map((b) => (
              <option key={b.value} value={b.value}>{b.label}</option>
            ))}
          </select>
          <Button size="sm" onClick={() => void run()} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {busy ? 'Working…' : 'Apply'}
          </Button>
          <Button size="sm" variant="ghost" onClick={clear} disabled={busy}>Clear selection</Button>
        </div>
      )}
      {reasonDialog}
      <Dialog open={!!results} onOpenChange={(o) => !o && setResults(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{results?.action}: results</DialogTitle>
            <DialogDescription>
              {results ? `${results.rows.filter((r) => r.success).length} of ${results.rows.length} done.` : ''}
            </DialogDescription>
          </DialogHeader>
          <ul className="max-h-[50vh] divide-y overflow-y-auto rounded-lg border text-sm">
            {results?.rows.map((r) => (
              <li key={r.id} className="flex items-start gap-2 px-3 py-2">
                {r.success ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-label="Done" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-red-600" aria-label="Not done" />}
                <span className="min-w-0">
                  <span className="block truncate font-medium">{r.name ?? r.id}</span>
                  <span className="block text-xs text-muted-foreground">{r.message}</span>
                </span>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  )
}

// Only the limits that are set; a missing one is left out rather than shown as "— GB".
const resources = (w: WebsiteRow) => {
  const parts = [
    w.resources.ramMB != null ? `${fmtMB(w.resources.ramMB)} RAM` : null,
    w.resources.storageGB != null ? `${w.resources.storageGB} GB disk` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : '—'
}

export function WebsitesList({ ownerId }: { ownerId?: string }) {
  const navigate = useOperatorNav()
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [status, setStatus] = useState('')
  const [framework, setFramework] = useState('')
  const [serverId, setServerId] = useState('')
  const [sort, setSort] = useState('created_desc')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<WebsiteListResponse | null>(null)
  const [facets, setFacets] = useState<NonNullable<WebsiteListResponse['facets']> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const facetsLoaded = useRef(false)
  const [selected, setSelected] = useState<string[]>([])
  const toggle = (id: string, on: boolean) => setSelected((s) => (on ? [...new Set([...s, id])] : s.filter((x) => x !== id)))

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250)
    return () => clearTimeout(t)
  }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const sp = new URLSearchParams({ page: String(page), pageSize: '25', sort })
    if (debouncedQ) sp.set('q', debouncedQ)
    if (status) sp.set('status', status)
    if (framework) sp.set('framework', framework)
    if (serverId) sp.set('serverId', serverId)
    if (ownerId) sp.set('ownerId', ownerId)
    if (!facetsLoaded.current) sp.set('facets', '1')
    try {
      const res = await apiFetch<WebsiteListResponse>(`/admin/websites?${sp}`)
      setData(res)
      if (res.facets) {
        facetsLoaded.current = true
        setFacets(res.facets)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load websites')
    } finally {
      setLoading(false)
    }
  }, [page, sort, debouncedQ, status, framework, serverId, ownerId])

  useEffect(() => {
    void load()
  }, [load])

  const reset = (set: (v: string) => void) => (v: string) => {
    set(v)
    setPage(1)
  }
  const filtered = !!(debouncedQ || status || framework || serverId || ownerId)
  const open = (id: string) => navigate({ section: 'websites', siteId: id })
  const openOwner = (id: string) => navigate({ section: 'customers', customerId: id, customerTab: 'websites' })
  const ownerEmail = ownerId ? data?.websites[0]?.owner.email : undefined

  return (
    <div className="space-y-4">
      <PageHeader
        title="Websites"
        description={data ? `${data.total.toLocaleString()} ${filtered ? 'matching' : data.total === 1 ? 'hosted website across all customers' : 'hosted websites across all customers'}` : 'Every hosted website across all customers.'}
      />

      <div className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))]">
        <div className="space-y-1 sm:col-span-2 lg:col-span-1">
          <Label htmlFor="web-q" className="text-xs">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              id="web-q"
              type="search"
              className="ps-9"
              placeholder="Site, domain or owner email"
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(1)
              }}
            />
          </div>
        </div>
        <FilterSelect id="web-status" label="Status" value={status} onChange={reset(setStatus)} options={STATUSES} />
        <FilterSelect
          id="web-framework"
          label="Type"
          value={framework}
          onChange={reset(setFramework)}
          options={[{ value: '', label: 'Any type' }, ...(facets?.frameworks ?? []).map((f) => ({ value: f.id, label: `${siteTypeLabel({ framework: f.id })} (${f.count})` }))]}
        />
        <FilterSelect
          id="web-server"
          label="Server"
          value={serverId}
          onChange={reset(setServerId)}
          options={[
            { value: '', label: 'Any server' },
            { value: 'none', label: 'Not on a server' },
            ...(facets?.servers ?? []).map((s) => ({ value: s.id, label: s.name })),
          ]}
        />
        <FilterSelect id="web-sort" label="Sort" value={sort} onChange={reset(setSort)} options={SORTS} />
        {(filtered || ownerId) && (
          <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-5">
            {ownerId && (
              <ToneBadge tone="info">Owner: {ownerEmail ?? 'one customer'}</ToneBadge>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQ('')
                setDebouncedQ('')
                setStatus('')
                setFramework('')
                setServerId('')
                setPage(1)
                if (ownerId) navigate({ section: 'websites' })
              }}
            >
              <X className="size-4" /> Clear filters
            </Button>
          </div>
        )}
      </div>

      <BulkBar selected={selected} clear={() => setSelected([])} done={() => void load()} />

      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={8} label="Loading websites" />
      ) : data.websites.length === 0 ? (
        <EmptyState
          title={filtered ? 'No websites match these filters' : 'No websites yet'}
          body={filtered ? 'Try a shorter search or clear the filters.' : 'Websites appear here as soon as a customer creates one.'}
        />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          {/* Phones: one card per site. */}
          <ul className="space-y-2 md:hidden">
            {data.websites.map((w) => (
              <li key={w.id} className="relative rounded-lg border bg-card">
                <span className="absolute end-3 bottom-2.5">
                  <Checkbox checked={selected.includes(w.id)} onCheckedChange={(v) => toggle(w.id, v === true)} aria-label={`Select ${w.name}`} />
                </span>
                <button
                  type="button"
                  onClick={() => open(w.id)}
                  className="w-full rounded-t-lg p-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{w.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{w.address ?? 'No domain connected'}</span>
                    </span>
                    <StatusBadge status={w.status} />
                  </span>
                  <span className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="truncate">{siteTypeLabel(w)}</span>
                    <span className="truncate">{w.server?.name ?? 'No server'}</span>
                    <span>Updated: {w.lastDeploy ? relTime(w.lastDeploy.at) : 'never'}</span>
                    <span>
                      Backup: {w.lastBackup ? relTime(w.lastBackup.at) : 'none'}
                      {w.lastBackup?.failed ? ' (failed)' : ''}
                    </span>
                  </span>
                </button>
                <div className="border-t px-3 py-2">
                  <button
                    type="button"
                    className="max-w-full truncate rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => openOwner(w.owner.id)}
                  >
                    Owner: {w.owner.email}
                  </button>
                </div>
              </li>
            ))}
          </ul>

          {/* Tablet and up: a dense table. */}
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <Checkbox
                      checked={data.websites.length > 0 && data.websites.every((w) => selected.includes(w.id))}
                      onCheckedChange={(v) => {
                        const ids = data.websites.map((w) => w.id)
                        setSelected((s) => (v === true ? [...new Set([...s, ...ids])] : s.filter((x) => !ids.includes(x))))
                      }}
                      aria-label="Select every website on this page"
                    />
                  </TableHead>
                  <TableHead>Website</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Server</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead>Resources</TableHead>
                  <TableHead>SSL</TableHead>
                  <TableHead title="Last deploy, or for WordPress the install or last settings change">Last update</TableHead>
                  <TableHead>Last backup</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.websites.map((w) => (
                  <TableRow key={w.id} className="cursor-pointer" onClick={() => open(w.id)} data-state={selected.includes(w.id) ? 'selected' : undefined}>
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <Checkbox checked={selected.includes(w.id)} onCheckedChange={(v) => toggle(w.id, v === true)} aria-label={`Select ${w.name}`} />
                    </TableCell>
                    <TableCell className="max-w-[14rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-sm text-start font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => {
                          e.stopPropagation()
                          open(w.id)
                        }}
                      >
                        {w.name}
                      </button>
                      <span className="block truncate text-xs text-muted-foreground">{w.address ?? 'No domain connected'}</span>
                    </TableCell>
                    <TableCell className="max-w-[12rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-sm text-start text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => {
                          e.stopPropagation()
                          openOwner(w.owner.id)
                        }}
                        title={`Open ${w.owner.email} in Customer 360`}
                      >
                        {w.owner.email}
                      </button>
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={w.status} />
                    </TableCell>
                    <TableCell className="text-xs">{siteTypeLabel(w)}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{w.server?.name ?? '—'}</TableCell>
                    <TableCell className="max-w-[10rem] truncate text-xs">
                      {w.plans.length ? w.plans.map((p) => p.name).join(', ') : <span className="text-muted-foreground">No plan</span>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{resources(w)}</TableCell>
                    <TableCell>
                      <Ssl w={w} />
                    </TableCell>
                    <TableCell>
                      <Deploy w={w} />
                    </TableCell>
                    <TableCell>
                      <Backup w={w} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <Pager page={data.page} pages={data.pages} busy={loading} onPage={setPage} />
        </div>
      )}
    </div>
  )
}
