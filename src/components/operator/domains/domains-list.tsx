'use client'

/**
 * Every customer's domains: search (domain or owner email), filters, sort and
 * pagination, from the database only. A row opens the domain page.
 */
import { useCallback, useEffect, useState } from 'react'
import { Search, X } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, FilterSelect, LoadingRows, Pager, StatusBadge, ToneBadge, fmtDate, useOperatorNav } from '../ui'
import type { DomainListResponse, DomainRow } from './types'

const STATUSES = [
  { value: '', label: 'Any status' },
  { value: 'active', label: 'Active' },
  { value: 'verified', label: 'Verified' },
  { value: 'pending_verification', label: 'Pending verification' },
  { value: 'pending', label: 'Pending order' },
  { value: 'expired', label: 'Expired' },
  { value: 'transferring', label: 'Transferring' },
  { value: 'suspended', label: 'Suspended' },
  { value: 'deleted', label: 'Removed' },
]
const SORTS = [
  { value: 'created_desc', label: 'Newest first' },
  { value: 'expiry_asc', label: 'Expires soonest' },
  { value: 'name_asc', label: 'Name A–Z' },
  { value: 'owner_asc', label: 'Owner A–Z' },
]
const YES_NO = (any: string) => [
  { value: '', label: any },
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
]

function Expiry({ d }: { d: DomainRow }) {
  if (!d.expiresAt) return <span className="text-xs text-muted-foreground">—</span>
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-xs">
      {fmtDate(d.expiresAt)}
      {d.daysLeft !== null && d.daysLeft <= 30 && (
        <ToneBadge tone={d.daysLeft < 0 ? 'danger' : 'warning'}>{d.daysLeft < 0 ? 'expired' : `${d.daysLeft} d`}</ToneBadge>
      )}
    </span>
  )
}

const Registrar = ({ d }: { d: DomainRow }) =>
  d.managed ? <ToneBadge tone="info">Our registrar</ToneBadge> : <ToneBadge tone="neutral">External</ToneBadge>

const Nameservers = ({ d }: { d: DomainRow }) =>
  !d.nameservers.length ? (
    <span className="text-xs text-muted-foreground">Unknown</span>
  ) : (
    <span className="text-xs" title={d.nameservers.join(', ')}>
      {d.ourNameservers ? 'Ours' : 'Elsewhere'}
    </span>
  )

export function DomainsList({ ownerId }: { ownerId?: string }) {
  const navigate = useOperatorNav()
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [kind, setKind] = useState('')
  const [status, setStatus] = useState('')
  const [expiring, setExpiring] = useState(false)
  const [autoRenew, setAutoRenew] = useState('')
  const [hasWebsite, setHasWebsite] = useState('')
  const [hasEmail, setHasEmail] = useState('')
  const [sort, setSort] = useState('created_desc')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<DomainListResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250)
    return () => clearTimeout(t)
  }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const sp = new URLSearchParams({ view: 'console', page: String(page), pageSize: '25', sort })
    if (debouncedQ) sp.set('q', debouncedQ)
    if (kind) sp.set('kind', kind)
    if (status) sp.set('status', status)
    if (expiring) sp.set('expiring', '1')
    if (autoRenew) sp.set('autoRenew', autoRenew)
    if (hasWebsite) sp.set('hasWebsite', hasWebsite)
    if (hasEmail) sp.set('hasEmail', hasEmail)
    if (ownerId) sp.set('ownerId', ownerId)
    try {
      setData(await apiFetch<DomainListResponse>(`/admin/domains?${sp}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load domains')
    } finally {
      setLoading(false)
    }
  }, [page, sort, debouncedQ, kind, status, expiring, autoRenew, hasWebsite, hasEmail, ownerId])

  useEffect(() => {
    void load()
  }, [load])

  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v)
    setPage(1)
  }
  const filtered = !!(debouncedQ || kind || status || expiring || autoRenew || hasWebsite || hasEmail || ownerId)
  const open = (id: string) => navigate({ section: 'domains', sub: 'all', domainId: id })
  const openOwner = (id: string) => navigate({ section: 'customers', customerId: id, customerTab: 'domains' })

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {data
          ? `${data.total.toLocaleString()} ${filtered ? 'matching' : data.total === 1 ? 'domain across all customers' : 'domains across all customers'}`
          : 'Every domain across all customers.'}
      </p>
      <div className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="dom-q" className="text-xs">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              id="dom-q"
              type="search"
              className="ps-9"
              placeholder="Domain or owner email"
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(1)
              }}
            />
          </div>
        </div>
        <FilterSelect id="dom-status" label="Status" value={status} onChange={reset(setStatus)} options={STATUSES} />
        <FilterSelect id="dom-sort" label="Sort" value={sort} onChange={reset(setSort)} options={SORTS} />
        <FilterSelect
          id="dom-kind"
          label="Registrar"
          value={kind}
          onChange={reset(setKind)}
          options={[
            { value: '', label: 'Any' },
            { value: 'registrar', label: 'Our registrar' },
            { value: 'external', label: 'External' },
          ]}
        />
        <FilterSelect
          id="dom-renew"
          label="Auto-renew"
          value={autoRenew}
          onChange={reset(setAutoRenew)}
          options={[
            { value: '', label: 'Any' },
            { value: 'on', label: 'On' },
            { value: 'off', label: 'Off' },
          ]}
        />
        <FilterSelect id="dom-site" label="Has website" value={hasWebsite} onChange={reset(setHasWebsite)} options={YES_NO('Any')} />
        <FilterSelect id="dom-mail" label="Has email" value={hasEmail} onChange={reset(setHasEmail)} options={YES_NO('Any')} />
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2 lg:col-span-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-indigo-600" checked={expiring} onChange={(e) => reset(setExpiring)(e.target.checked)} />
            Expires within 30 days
          </label>
          {ownerId && <ToneBadge tone="info">Owner: {data?.domains[0]?.owner.email ?? 'one customer'}</ToneBadge>}
          {filtered && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQ('')
                setDebouncedQ('')
                setKind('')
                setStatus('')
                setExpiring(false)
                setAutoRenew('')
                setHasWebsite('')
                setHasEmail('')
                setPage(1)
                if (ownerId) navigate({ section: 'domains', sub: 'all' })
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
        <LoadingRows rows={8} label="Loading domains" />
      ) : data.domains.length === 0 ? (
        <EmptyState
          title={filtered ? 'No domains match these filters' : 'No domains yet'}
          body={filtered ? 'Try a shorter search or clear the filters.' : 'Domains appear here when customers register or connect one.'}
        />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          <ul className="space-y-2 md:hidden">
            {data.domains.map((d) => (
              <li key={d.id} className="rounded-lg border bg-card">
                <button
                  type="button"
                  onClick={() => open(d.id)}
                  className="w-full rounded-t-lg p-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 truncate font-medium">{d.name}</span>
                    <StatusBadge status={d.status} />
                  </span>
                  <span className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Registrar d={d} />
                    {!d.verified && !d.legacy && <ToneBadge tone="warning">Unverified</ToneBadge>}
                    {d.website && <ToneBadge tone="neutral">Website</ToneBadge>}
                    {d.email && <ToneBadge tone="neutral">Email</ToneBadge>}
                  </span>
                  <span className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <Expiry d={d} />
                    <span>Auto-renew {d.autoRenew ? 'on' : 'off'}</span>
                  </span>
                </button>
                <div className="border-t px-3 py-2">
                  <button
                    type="button"
                    className="max-w-full truncate rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => openOwner(d.owner.id)}
                  >
                    Owner: {d.owner.email}
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Domain</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Registrar</TableHead>
                  <TableHead>Verification</TableHead>
                  <TableHead>Nameservers</TableHead>
                  <TableHead>SSL</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead>Auto-renew</TableHead>
                  <TableHead>Linked</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.domains.map((d) => (
                  <TableRow key={d.id} className="cursor-pointer" onClick={() => open(d.id)}>
                    <TableCell className="max-w-[14rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-sm text-start font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => {
                          e.stopPropagation()
                          open(d.id)
                        }}
                      >
                        {d.name}
                      </button>
                      <StatusBadge status={d.status} />
                    </TableCell>
                    <TableCell className="max-w-[12rem]">
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-sm text-start text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => {
                          e.stopPropagation()
                          openOwner(d.owner.id)
                        }}
                        title={`Open ${d.owner.email} in Customer 360`}
                      >
                        {d.owner.email}
                      </button>
                    </TableCell>
                    <TableCell>
                      <Registrar d={d} />
                    </TableCell>
                    <TableCell>
                      {d.managed ? (
                        <span className="text-xs text-muted-foreground">Not needed</span>
                      ) : d.legacy ? (
                        <ToneBadge tone="neutral" title="Connected before ownership checks existed; the next claim sweep re-checks it">
                          Legacy, not re-checked
                        </ToneBadge>
                      ) : (
                        <ToneBadge tone={d.verified ? 'success' : 'warning'}>{d.verified ? 'Verified' : 'Unverified'}</ToneBadge>
                      )}
                    </TableCell>
                    <TableCell>
                      <Nameservers d={d} />
                    </TableCell>
                    <TableCell className="text-xs">{d.ssl ?? <span className="text-muted-foreground">—</span>}</TableCell>
                    <TableCell>
                      <Expiry d={d} />
                    </TableCell>
                    <TableCell className="text-xs">{d.managed ? (d.autoRenew ? 'On' : 'Off') : <span className="text-muted-foreground">n/a</span>}</TableCell>
                    <TableCell className="max-w-[12rem] text-xs">
                      {d.website ? (
                        <button
                          type="button"
                          className="block max-w-full truncate rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={(e) => {
                            e.stopPropagation()
                            navigate({ section: 'websites', siteId: d.website!.id })
                          }}
                        >
                          Site: {d.website.name}
                        </button>
                      ) : null}
                      {d.email ? <span className="block text-muted-foreground">Email: {d.email.status}</span> : null}
                      {!d.website && !d.email ? <span className="text-muted-foreground">—</span> : null}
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
