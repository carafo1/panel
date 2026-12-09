'use client'

/**
 * The platform audit log: filter by actor, target, action prefix, status,
 * dates and support access, search the details, page through on the server,
 * open an entry for its full (redacted) details. Super admins can export the
 * filtered log as CSV (bounded, and the export is itself audited).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Search, X } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, FilterSelect, LoadingRows, Pager, fmtDateTime, relTime } from '../ui'
import { ActorLine, AuditDetailDialog, AuditStatus, TargetLink, uaSummary } from './audit-parts'
import type { AuditEntry, AuditListResponse } from './types'

const ACTIONS = [
  { value: '', label: 'Any action' },
  { value: 'admin.', label: 'admin.* (operator actions)' },
  { value: 'user.login', label: 'user.login* (sign-ins)' },
  { value: 'user.', label: 'user.* (account)' },
  { value: 'impersonate.', label: 'impersonate.* (support access)' },
  { value: 'billing.', label: 'billing.*' },
  { value: 'payment.', label: 'payment.*' },
  { value: 'project.', label: 'project.*' },
  { value: 'domain.', label: 'domain.*' },
  { value: 'team.', label: 'team.*' },
]
const STATUSES = [
  { value: '', label: 'Any result' },
  { value: 'success', label: 'Success' },
  { value: 'failure', label: 'Failure' },
]

interface Filters {
  q: string
  actor: string
  target: string
  action: string
  status: string
  from: string
  to: string
  impersonated: boolean
}
const EMPTY: Filters = { q: '', actor: '', target: '', action: '', status: '', from: '', to: '', impersonated: false }

function toParams(f: Filters): URLSearchParams {
  const sp = new URLSearchParams()
  if (f.q.trim()) sp.set('q', f.q.trim())
  if (f.actor.trim()) sp.set('actor', f.actor.trim())
  if (f.target.trim()) sp.set('target', f.target.trim())
  if (f.action) sp.set('action', f.action)
  if (f.status) sp.set('status', f.status)
  if (f.from) sp.set('from', f.from)
  if (f.to) sp.set('to', f.to)
  if (f.impersonated) sp.set('impersonated', '1')
  return sp
}

export function AuditLog({ isSuperAdmin }: { isSuperAdmin: boolean }) {
  const [draft, setDraft] = useState<Filters>(EMPTY)
  const [filters, setFilters] = useState<Filters>(EMPTY)
  const [page, setPage] = useState(1)
  const [data, setData] = useState<AuditListResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState<AuditEntry | null>(null)

  // Text boxes apply after a pause; selects, dates and the checkbox at once.
  useEffect(() => {
    const t = setTimeout(() => {
      setFilters((f) => (f.q === draft.q && f.actor === draft.actor && f.target === draft.target ? f : { ...f, q: draft.q, actor: draft.actor, target: draft.target }))
      setPage(1)
    }, 300)
    return () => clearTimeout(t)
  }, [draft.q, draft.actor, draft.target])

  const set = <K extends keyof Filters>(k: K, v: Filters[K], immediate = false) => {
    setDraft((d) => ({ ...d, [k]: v }))
    if (immediate) {
      setFilters((f) => ({ ...f, [k]: v }))
      setPage(1)
    }
  }

  const params = useMemo(() => toParams(filters), [filters])
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const sp = new URLSearchParams(params)
    sp.set('page', String(page))
    sp.set('pageSize', '50')
    try {
      setData(await apiFetch<AuditListResponse>(`/admin/audit?${sp}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the audit log')
    } finally {
      setLoading(false)
    }
  }, [params, page])

  useEffect(() => {
    void load()
  }, [load])

  const filtered = params.toString() !== ''
  const exportHref = `/api/admin/audit/export${filtered ? `?${params}` : ''}`

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {data ? `${data.total.toLocaleString()} ${filtered ? 'matching entries' : data.total === 1 ? 'entry' : 'entries'}` : 'Every recorded action across the platform.'}
        </p>
        {isSuperAdmin && (
          <Button asChild variant="outline" size="sm">
            <a href={exportHref} download>
              <Download className="size-4" /> Export CSV
            </a>
          </Button>
        )}
      </div>

      <div className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="aud-q" className="text-xs">Search details</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input id="aud-q" type="search" className="ps-9" placeholder="Text in the details, an IP or an id" value={draft.q} onChange={(e) => set('q', e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="aud-actor" className="text-xs">Actor</Label>
          <Input id="aud-actor" placeholder="Email or user id" value={draft.actor} onChange={(e) => set('actor', e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="aud-target" className="text-xs">Target</Label>
          <Input id="aud-target" placeholder="Customer email, site or domain id" value={draft.target} onChange={(e) => set('target', e.target.value)} />
        </div>
        <FilterSelect id="aud-action" label="Action" value={draft.action} onChange={(v) => set('action', v, true)} options={ACTIONS} />
        <FilterSelect id="aud-status" label="Result" value={draft.status} onChange={(v) => set('status', v, true)} options={STATUSES} />
        <div className="space-y-1">
          <Label htmlFor="aud-from" className="text-xs">From (UTC)</Label>
          <Input id="aud-from" type="date" value={draft.from} max={draft.to || undefined} onChange={(e) => set('from', e.target.value, true)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="aud-to" className="text-xs">To (UTC)</Label>
          <Input id="aud-to" type="date" value={draft.to} min={draft.from || undefined} onChange={(e) => set('to', e.target.value, true)} />
        </div>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2 lg:col-span-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-indigo-600" checked={draft.impersonated} onChange={(e) => set('impersonated', e.target.checked, true)} />
            Only actions during support access
          </label>
          {filtered && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(EMPTY)
                setFilters(EMPTY)
                setPage(1)
              }}
            >
              <X className="size-4" /> Clear filters
            </Button>
          )}
        </div>
      </div>

      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={8} label="Loading the audit log" />
      ) : data.entries.length === 0 ? (
        <EmptyState
          title={filtered ? 'No entries match these filters' : 'Nothing recorded yet'}
          body={filtered ? 'Widen the dates or clear a filter.' : 'Sign-ins, account changes and operator actions appear here as they happen.'}
        />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          <ul className="space-y-2 md:hidden">
            {data.entries.map((e) => (
              <li key={e.id} className="rounded-lg border bg-card p-3">
                <button
                  type="button"
                  className="w-full rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setOpen(e)}
                  aria-label={`${e.action} at ${fmtDateTime(e.at)}: show details`}
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-xs font-medium">{e.action}</span>
                    <AuditStatus status={e.status} />
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground" title={fmtDateTime(e.at)}>
                    {relTime(e.at)} · {e.ip ?? 'no IP'}
                  </span>
                </button>
                <div className="mt-2 space-y-1">
                  <ActorLine e={e} />
                  <TargetLink e={e} />
                </div>
              </li>
            ))}
          </ul>

          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Target</TableHead>
                  <TableHead>IP / browser</TableHead>
                  <TableHead>Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.entries.map((e) => (
                  <TableRow key={e.id} className="cursor-pointer" onClick={() => setOpen(e)}>
                    <TableCell className="whitespace-nowrap text-xs" title={fmtDateTime(e.at)}>
                      {fmtDateTime(e.at)}
                    </TableCell>
                    <TableCell className="max-w-[16rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-sm text-start font-mono text-xs font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          setOpen(e)
                        }}
                        title="Show details"
                      >
                        {e.action}
                      </button>
                    </TableCell>
                    <TableCell className="max-w-[14rem]">
                      <ActorLine e={e} />
                    </TableCell>
                    <TableCell className="max-w-[12rem]">
                      <TargetLink e={e} />
                    </TableCell>
                    <TableCell className="text-xs">
                      <span className="block font-mono">{e.ip ?? '—'}</span>
                      <span className="block text-muted-foreground" title={e.userAgent ?? undefined}>
                        {uaSummary(e.userAgent)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <AuditStatus status={e.status} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pager page={data.page} pages={data.pages} busy={loading} onPage={setPage} />
        </div>
      )}
      <AuditDetailDialog entry={open} onClose={() => setOpen(null)} />
    </div>
  )
}
