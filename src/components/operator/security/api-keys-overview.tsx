'use client'

/**
 * Every API key on the platform, by owner: name, prefix, created, last used.
 * The key itself is never shown (only its hash is stored). A super admin can
 * revoke one with a reason; the owner is notified. Keys never carry operator
 * powers, whoever owns them.
 */
import { useCallback, useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, LoadingRows, Pager, RoleBadge, fmtDate, fmtDateTime, relTime, useOperatorNav } from '../ui'
import { useReasonedAction } from '../use-reasoned-action'
import type { ApiKeyRow } from './types'

interface Response {
  total: number
  page: number
  pages: number
  keys: ApiKeyRow[]
  canRevoke: boolean
}

export function ApiKeysOverview() {
  const navigate = useOperatorNav()
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<Response | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 250)
    return () => clearTimeout(t)
  }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const sp = new URLSearchParams({ page: String(page) })
    if (debouncedQ) sp.set('q', debouncedQ)
    try {
      setData(await apiFetch<Response>(`/admin/security/api-keys?${sp}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load API keys')
    } finally {
      setLoading(false)
    }
  }, [page, debouncedQ])
  useEffect(() => {
    void load()
  }, [load])

  const { run, busy, dialog } = useReasonedAction('/admin/security/api-keys', load)
  const revoke = (k: ApiKeyRow) =>
    void run(
      'revoke',
      {
        title: `Revoke “${k.name}”?`,
        body: `${k.owner.email}'s key ${k.prefix}… stops working immediately. Scripts using it will fail until they create a new key. The owner is told why.`,
        cta: 'Revoke key',
        destructive: true,
        placeholder: 'e.g. Key seen in a public repository',
      },
      { keyId: k.id }
    )

  const owner = (k: ApiKeyRow) => (
    <button
      type="button"
      className="block max-w-full truncate rounded-sm text-start text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => navigate({ section: 'customers', customerId: k.owner.id })}
      title={`Open ${k.owner.email} in Customer 360`}
    >
      {k.owner.email}
    </button>
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="w-full space-y-1 sm:max-w-sm">
          <Label htmlFor="keys-q" className="text-xs">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              id="keys-q"
              type="search"
              className="ps-9"
              placeholder="Owner email, key name or prefix"
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(1)
              }}
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground sm:max-w-xs sm:text-end">
          Keys have no scopes: each acts as its owner, and never with operator powers.
        </p>
      </div>

      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={5} label="Loading API keys" />
      ) : data.keys.length === 0 ? (
        <EmptyState title={debouncedQ ? 'No keys match' : 'No API keys'} body={debouncedQ ? 'Try another email or name.' : 'Customers create keys under Settings → API keys.'} />
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''} aria-busy={loading}>
          <ul className="space-y-2 md:hidden">
            {data.keys.map((k) => (
              <li key={k.id} className="space-y-1 rounded-lg border bg-card p-3">
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{k.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">{k.prefix}…</span>
                  </span>
                  {data.canRevoke && (
                    <Button variant="outline" size="sm" disabled={!!busy} onClick={() => revoke(k)}>
                      Revoke
                    </Button>
                  )}
                </div>
                {owner(k)}
                <p className="text-xs text-muted-foreground">
                  Created {fmtDate(k.createdAt)} · {k.lastUsedAt ? `used ${relTime(k.lastUsedAt)}` : 'never used'}
                </p>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Key</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead>Scopes</TableHead>
                  {data.canRevoke && <TableHead className="text-end">Action</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.keys.map((k) => (
                  <TableRow key={k.id}>
                    <TableCell className="max-w-[14rem]">
                      <span className="block truncate text-sm font-medium">{k.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">{k.prefix}…</span>
                    </TableCell>
                    <TableCell className="max-w-[14rem]">
                      {owner(k)}
                      <RoleBadge role={k.owner.role} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{fmtDate(k.createdAt)}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs" title={k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : undefined}>
                      {k.lastUsedAt ? relTime(k.lastUsedAt) : <span className="text-muted-foreground">Never</span>}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">Full account (owner)</TableCell>
                    {data.canRevoke && (
                      <TableCell className="text-end">
                        <Button variant="outline" size="sm" disabled={!!busy} onClick={() => revoke(k)} aria-label={`Revoke ${k.name} of ${k.owner.email}`}>
                          Revoke
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pager page={data.page} pages={data.pages} busy={loading} onPage={setPage} />
        </div>
      )}
      {dialog}
    </div>
  )
}
