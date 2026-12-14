'use client'

/**
 * Customer list: server-side search (name, email, domain or site address),
 * filters, sort and pagination. Selecting a customer opens Customer 360.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Search, X } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, LoadingRows, PageHeader, RoleBadge, StatusBadge, ToneBadge, fmtDate, fmtDateTime, money, relTime, useOperatorNav } from '../ui'
import type { CustomerListResponse, CustomerRow } from './types'

type Scope = 'customers' | 'operators' | 'all'

const SORTS = [
  { id: 'joined_desc', label: 'Newest first' },
  { id: 'joined_asc', label: 'Oldest first' },
  { id: 'name_asc', label: 'Name A–Z' },
  { id: 'name_desc', label: 'Name Z–A' },
  { id: 'email_asc', label: 'Email A–Z' },
  { id: 'mrr_desc', label: 'Highest MRR' },
  { id: 'mrr_asc', label: 'Lowest MRR' },
  { id: 'signin_desc', label: 'Recently signed in' },
  { id: 'signin_asc', label: 'Longest since sign-in' },
]

const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

function Mrr({ row }: { row: CustomerRow }) {
  if (!row.mrr.length) return <span className="text-muted-foreground">—</span>
  return (
    <span className="tabular-nums">
      {row.mrr.map((m) => (
        <span key={m.currency} className="block">
          {money(m.amount, m.currency)}
        </span>
      ))}
    </span>
  )
}

function Plans({ row }: { row: CustomerRow }) {
  if (!row.plans.length) return <span className="text-xs text-muted-foreground">No plan</span>
  return (
    <span className="flex flex-wrap gap-1">
      {row.plans.map((p) => (
        <ToneBadge key={p.subscriptionId} tone={p.status === 'active' || p.status === 'trialing' ? 'info' : 'warning'} title={p.status}>
          {p.name}
          {p.status !== 'active' && ` · ${p.status.replace(/_/g, ' ')}`}
        </ToneBadge>
      ))}
    </span>
  )
}

export function CustomersList({ scope }: { scope: Scope }) {
  const navigate = useOperatorNav()
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [status, setStatus] = useState('')
  const [planId, setPlanId] = useState('')
  const [overdue, setOverdue] = useState(false)
  const [sort, setSort] = useState('joined_desc')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<CustomerListResponse | null>(null)
  const [plans, setPlans] = useState<NonNullable<CustomerListResponse['plans']>>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const plansLoaded = useRef(false)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250)
    return () => clearTimeout(t)
  }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const sp = new URLSearchParams({ page: String(page), pageSize: '25', sort, scope })
    if (debouncedQ) sp.set('q', debouncedQ)
    if (status) sp.set('status', status)
    if (planId) sp.set('planId', planId)
    if (overdue) sp.set('overdue', '1')
    if (!plansLoaded.current) sp.set('plans', '1')
    try {
      const res = await apiFetch<CustomerListResponse>(`/admin/customers?${sp}`)
      setData(res)
      if (res.plans) {
        plansLoaded.current = true
        setPlans(res.plans)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load customers')
    } finally {
      setLoading(false)
    }
  }, [page, sort, scope, debouncedQ, status, planId, overdue])

  useEffect(() => {
    void load()
  }, [load])

  // Any filter change starts again at page 1.
  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v)
    setPage(1)
  }

  const filtered = !!(debouncedQ || status || planId || overdue)
  const open = (id: string) => navigate({ section: 'customers', customerId: id })
  const title = scope === 'operators' ? 'Operator accounts' : scope === 'all' ? 'All accounts' : 'Customers'

  return (
    <div className="space-y-4">
      <PageHeader
        title={title}
        description={data ? `${data.total.toLocaleString()} ${filtered ? 'matching' : 'in total'}` : 'Search by name, email, domain or website address.'}
      />

      <div className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))]">
        <div className="space-y-1 sm:col-span-2 lg:col-span-1">
          <Label htmlFor="cust-q" className="text-xs">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              id="cust-q"
              type="search"
              className="ps-9"
              placeholder="Name, email, domain or site"
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(1)
              }}
            />
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cust-scope" className="text-xs">Accounts</Label>
          <select
            id="cust-scope"
            className={selectClass}
            value={scope}
            onChange={(e) => navigate({ section: 'customers', sub: e.target.value === 'customers' ? undefined : e.target.value })}
          >
            <option value="customers">Customers</option>
            <option value="operators">Operators</option>
            <option value="all">All accounts</option>
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cust-status" className="text-xs">Status</Label>
          <select id="cust-status" className={selectClass} value={status} onChange={(e) => reset(setStatus)(e.target.value)}>
            <option value="">Any status</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="fraud">Fraud</option>
            <option value="closed">Closed</option>
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cust-plan" className="text-xs">Plan</Label>
          <select id="cust-plan" className={selectClass} value={planId} onChange={(e) => reset(setPlanId)(e.target.value)}>
            <option value="">Any plan</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.active ? '' : ' (retired)'}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cust-sort" className="text-xs">Sort</Label>
          <select id="cust-sort" className={selectClass} value={sort} onChange={(e) => reset(setSort)(e.target.value)}>
            {SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2 lg:col-span-5">
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-indigo-600" checked={overdue} onChange={(e) => reset(setOverdue)(e.target.checked)} />
            Has an overdue invoice
          </label>
          {filtered && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQ('')
                setDebouncedQ('')
                setStatus('')
                setPlanId('')
                setOverdue(false)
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
        <LoadingRows rows={8} label="Loading customers" />
      ) : data.customers.length === 0 ? (
        <EmptyState
          title={filtered ? 'No accounts match these filters' : 'No accounts yet'}
          body={filtered ? 'Try a shorter search or clear the filters.' : 'Customers appear here as soon as they sign up.'}
        />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          {/* Phones: one card per customer. */}
          <ul className="space-y-2 md:hidden">
            {data.customers.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => open(c.id)}
                  className="w-full rounded-lg border bg-card p-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{c.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{c.email}</span>
                    </span>
                    <StatusBadge status={c.status} />
                  </span>
                  <span className="mt-2 block">
                    <Plans row={c} />
                  </span>
                  <span className="mt-2 grid grid-cols-3 gap-2 text-xs text-muted-foreground">
                    <span>{c.websites} sites</span>
                    <span>{c.domains} domains</span>
                    <span>Joined {fmtDate(c.createdAt)}</span>
                  </span>
                  {c.overdueInvoices > 0 && (
                    <ToneBadge tone="danger" className="mt-2">
                      {c.overdueInvoices} overdue
                    </ToneBadge>
                  )}
                </button>
              </li>
            ))}
          </ul>

          {/* Tablet and up: a dense table. */}
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Plans</TableHead>
                  <TableHead className="text-end">Sites</TableHead>
                  <TableHead className="text-end">Domains</TableHead>
                  <TableHead className="text-end">MRR</TableHead>
                  <TableHead>Joined</TableHead>
                  <TableHead>Last sign-in</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.customers.map((c) => (
                  <TableRow key={c.id} className="cursor-pointer" onClick={() => open(c.id)}>
                    <TableCell className="max-w-[16rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate text-start font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                        onClick={(e) => {
                          e.stopPropagation()
                          open(c.id)
                        }}
                      >
                        {c.name}
                      </button>
                      <span className="block truncate text-xs text-muted-foreground">{c.email}</span>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        <StatusBadge status={c.status} />
                        {c.role !== 'user' && c.role !== 'client' && <RoleBadge role={c.role} />}
                        {c.overdueInvoices > 0 && <ToneBadge tone="danger">{c.overdueInvoices} overdue</ToneBadge>}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-[14rem]">
                      <Plans row={c} />
                    </TableCell>
                    <TableCell className="text-end tabular-nums">{c.websites}</TableCell>
                    <TableCell className="text-end tabular-nums">{c.domains}</TableCell>
                    <TableCell className="text-end">
                      <Mrr row={c} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{fmtDate(c.createdAt)}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground" title={fmtDateTime(c.lastSignInAt)}>
                      {c.lastSignInAt ? relTime(c.lastSignInAt) : 'Never'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <nav className="mt-3 flex items-center justify-between gap-2" aria-label="Pagination">
            <span className="text-xs text-muted-foreground tabular-nums">
              Page {data.page} of {data.pages}
            </span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                <ChevronLeft className="size-4" /> Previous
              </Button>
              <Button variant="outline" size="sm" disabled={data.page >= data.pages || loading} onClick={() => setPage((p) => p + 1)}>
                Next <ChevronRight className="size-4" />
              </Button>
            </div>
          </nav>
        </div>
      )}
    </div>
  )
}
