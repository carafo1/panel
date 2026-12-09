'use client'

/**
 * Every support-access session ("log in as"): which admin, which customer,
 * the reason they gave, when it started and ended, and for how long.
 */
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/store/auth-store'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, LoadingRows, Pager, ToneBadge, fmtDateTime, useOperatorNav } from '../ui'
import type { SupportSessionRow } from './types'

interface Response {
  total: number
  page: number
  pages: number
  sessions: SupportSessionRow[]
}

const END: Record<string, string> = {
  support_ended: 'Returned to admin',
  user: 'Ended by the customer',
  logout: 'Signed out',
  password_change: 'Password changed',
  password_reset: 'Password reset',
  admin: 'Ended by an operator',
  sign_out_everywhere: 'Signed out everywhere',
}

function State({ s }: { s: SupportSessionRow }) {
  if (s.state === 'active') return <ToneBadge tone="warning">Active now</ToneBadge>
  return <ToneBadge tone="neutral">{s.state === 'expired' ? 'Expired (1 h)' : END[s.endedReason ?? ''] ?? 'Ended'}</ToneBadge>
}

const duration = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`)

export function SupportAccessLog() {
  const navigate = useOperatorNav()
  const [page, setPage] = useState(1)
  const [data, setData] = useState<Response | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await apiFetch<Response>(`/admin/security/support-sessions?page=${page}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load support access')
    } finally {
      setLoading(false)
    }
  }, [page])
  useEffect(() => {
    void load()
  }, [load])

  const customer = (s: SupportSessionRow) => (
    <button
      type="button"
      className="block max-w-full truncate rounded-sm text-start text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => navigate({ section: 'customers', customerId: s.customer.id, customerTab: 'audit' })}
      title={`Open ${s.customer.email} in Customer 360`}
    >
      {s.customer.email}
    </button>
  )

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Support access lasts at most one hour; the customer is told who opened it and why. Everything done during it is in the audit log under
        “Only actions during support access”. Sessions that ended over 30 days ago may be pruned from this list; their impersonate.start entries stay in the audit log.
      </p>
      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={5} label="Loading support access" />
      ) : data.sessions.length === 0 ? (
        <EmptyState title="No support access yet" body="When a super admin uses “Support access” from Customer 360, the session is listed here." />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          <ul className="space-y-2 md:hidden">
            {data.sessions.map((s) => (
              <li key={s.id} className="space-y-1 rounded-lg border bg-card p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">{customer(s)}</div>
                  <State s={s} />
                </div>
                <p className="text-xs text-muted-foreground">by {s.admin.email ?? s.admin.id}</p>
                <p className="text-sm">{s.reason ?? <span className="text-muted-foreground">No reason recorded</span>}</p>
                <p className="text-xs text-muted-foreground">
                  {fmtDateTime(s.startedAt)} · {duration(s.durationMinutes)}
                </p>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>Admin</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead>Ended</TableHead>
                  <TableHead>Duration</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.sessions.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="max-w-[14rem]">{customer(s)}</TableCell>
                    <TableCell className="max-w-[12rem] truncate text-xs">{s.admin.email ?? s.admin.id}</TableCell>
                    <TableCell className="max-w-[18rem] text-xs">
                      <span className="line-clamp-2" title={s.reason ?? undefined}>
                        {s.reason ?? '—'}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{fmtDateTime(s.startedAt)}</TableCell>
                    <TableCell className="text-xs">
                      <State s={s} />
                      {s.endedAt && <span className="mt-0.5 block whitespace-nowrap text-muted-foreground">{fmtDateTime(s.endedAt)}</span>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">{duration(s.durationMinutes)}</TableCell>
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
