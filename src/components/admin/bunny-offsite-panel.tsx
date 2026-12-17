'use client'

/**
 * Admin → Infrastructure → Backups: is every backup in Bunny Storage?
 *
 * One card per question an operator asks after losing the server:
 *   - Is off-site storage set up, and is the encryption key there (or is
 *     encryption off by the owner's choice — shown as information, not a warning)?
 *   - System, mail and website backups: which are stored in Bunny, how big
 *     (encrypted), since when — and which are only on this server?
 *   - What failed, with a Retry button (the sweep retries on its own too).
 * Data: GET /api/admin/backups/bunny (no secrets). Retry: POST same route.
 */
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Cloud, CloudOff, Info, Loader2, RefreshCw, RotateCcw } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { OffsiteArchiveView, OffsiteOverview } from '@/lib/offsite-backups'

function bytes(n?: number | null): string {
  if (!n) return '—'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

function when(v: string | null | undefined): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

function StateBadge({ status, localPresent }: { status: string; localPresent: boolean }) {
  if (status === 'stored') {
    return (
      <Badge variant="outline" className="border-emerald-500/50 text-emerald-700 dark:text-emerald-400">
        <Cloud className="size-3 me-1" aria-hidden />
        In Bunny{localPresent ? '' : ' only'}
      </Badge>
    )
  }
  if (status === 'uploading' || status === 'pending') {
    return (
      <Badge variant="outline" className="border-sky-500/50 text-sky-700 dark:text-sky-400">
        <Loader2 className="size-3 me-1 animate-spin" aria-hidden />
        Uploading
      </Badge>
    )
  }
  if (status === 'failed') {
    return (
      <Badge variant="outline" className="border-red-500/50 text-red-700 dark:text-red-400">
        <CloudOff className="size-3 me-1" aria-hidden />
        Failed
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className="border-amber-500/50 text-amber-700 dark:text-amber-400">
      <CloudOff className="size-3 me-1" aria-hidden />
      Local only
    </Badge>
  )
}

function ArchiveTable({
  rows,
  showSite,
  retrying,
  onRetry,
  label,
}: {
  rows: OffsiteArchiveView[]
  showSite?: boolean
  retrying: string | null
  onRetry: (a: OffsiteArchiveView) => void
  label: string
}) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">No {label} yet.</p>
  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {showSite && <TableHead>Website</TableHead>}
            <TableHead>Archive</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Off-site</TableHead>
            <TableHead className="text-end">Size in Bunny</TableHead>
            <TableHead>Stored</TableHead>
            <TableHead className="text-end">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((a) => (
            <TableRow key={`${a.kind}:${a.id}`} data-testid="offsite-row">
              {showSite && <TableCell className="max-w-[12rem] truncate text-xs">{a.projectName ?? '—'}</TableCell>}
              <TableCell className="max-w-[18rem] break-all font-mono text-xs" title={a.error ?? undefined}>
                {a.name}
                {a.error && a.status === 'failed' && <span className="mt-0.5 block font-sans text-[11px] text-red-700 dark:text-red-400">{a.error}</span>}
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs">{when(a.localAt)}</TableCell>
              <TableCell>
                <StateBadge status={a.status} localPresent={a.localPresent} />
              </TableCell>
              <TableCell className="text-end text-xs tabular-nums">{bytes(a.remoteBytes)}</TableCell>
              <TableCell className="whitespace-nowrap text-xs">{when(a.storedAt)}</TableCell>
              <TableCell className="text-end">
                {a.status === 'failed' && !a.id.startsWith('local:') && (
                  <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => onRetry(a)} disabled={retrying === a.id}>
                    {retrying === a.id ? <Loader2 className="size-3 me-1 animate-spin" /> : <RotateCcw className="size-3 me-1" />}
                    Retry
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

export function BunnyOffsitePanel() {
  const [data, setData] = useState<OffsiteOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [retrying, setRetrying] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setData(await apiFetch<OffsiteOverview>('/admin/backups/bunny'))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the off-site state')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const retry = async (a: OffsiteArchiveView) => {
    setRetrying(a.id)
    try {
      const r = await apiFetch<{ message?: string }>('/admin/backups/bunny', {
        method: 'POST',
        body: JSON.stringify({ kind: a.kind === 'website' ? 'website' : 'object', id: a.id }),
      })
      toast.success(r.message || 'Stored off-site')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'The upload failed again')
    } finally {
      setRetrying(null)
      void load()
    }
  }

  if (loading) return <Skeleton className="h-48 w-full" />
  if (error || !data) {
    return (
      <Card>
        <CardContent className="flex items-center justify-between gap-3 py-4 text-sm">
          <span className="text-destructive">{error ?? 'Could not load the off-site state'}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Retry
          </Button>
        </CardContent>
      </Card>
    )
  }

  const t = data.totals
  const w = t.websites as Record<string, number>
  return (
    <Card data-testid="bunny-offsite">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-lg">
              <Cloud className="size-5" aria-hidden />
              Bunny Storage
            </CardTitle>
            <CardDescription className="mt-1">
              {data.configured
                ? `Zone ${data.zone} at ${data.host}, folder “${data.prefix}”. ${data.encryption === 'off' ? 'Stored as plain files (not encrypted).' : 'Encrypted before upload.'} On this server: newest ${data.localKeep} of each. In Bunny: newest ${data.keepCount} of each system and mail backup; website backups as long as each plan promises.`
                : 'Not configured: every backup exists only on this server.'}
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="size-3.5 me-1" />
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {(data.problem || data.alerts.newestSystemNotOffsite) && (
          <div role="alert" className="space-y-2">
            {data.problem && (
              <p className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/5 p-3 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
                {data.problem.message}
              </p>
            )}
            {data.alerts.newestSystemNotOffsite && (
              <p className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
                The newest system backup ({data.alerts.newestSystemNotOffsite.name}) is not in Bunny two hours after it was written.
              </p>
            )}
          </div>
        )}

        {data.configured && data.encryption === 'off' && (
          <p data-testid="bunny-not-encrypted" className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              <span className="font-medium">Not encrypted (owner&rsquo;s choice).</span> BACKUP_ENCRYPTION=off: copies in Bunny are plain files you can
              download and open directly; anyone with the storage zone password can read them.
            </span>
          </p>
        )}

        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded-lg border p-3">
            <dt className="text-xs text-muted-foreground">System backups in Bunny</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{t.system.stored}</dd>
            <dd className="text-xs text-muted-foreground">{bytes(t.system.bytes)}</dd>
          </div>
          <div className="rounded-lg border p-3">
            <dt className="text-xs text-muted-foreground">Mail backups in Bunny</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{t.mail.stored}</dd>
            <dd className="text-xs text-muted-foreground">{bytes(t.mail.bytes)}</dd>
          </div>
          <div className="rounded-lg border p-3">
            <dt className="text-xs text-muted-foreground">Website backups in Bunny</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{w.stored ?? 0}</dd>
            <dd className="text-xs text-muted-foreground">
              {bytes(w.bytes)}
              {(w.offsiteOnly ?? 0) > 0 ? ` · ${w.offsiteOnly} only there` : ''}
            </dd>
          </div>
          <div className="rounded-lg border p-3">
            <dt className="text-xs text-muted-foreground">Not in Bunny yet</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{(w.pending ?? 0) + (w.uploading ?? 0) + (w.failed ?? 0) + (w.not_queued ?? 0)}</dd>
            <dd className="text-xs text-muted-foreground">
              {w.failed ?? 0} failed · {(w.pending ?? 0) + (w.uploading ?? 0)} queued
            </dd>
          </div>
        </dl>

        {data.failed.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Failed uploads</h3>
            <p className="text-xs text-muted-foreground">Retried automatically with backoff. Retry runs one now.</p>
            <ArchiveTable rows={data.failed} showSite retrying={retrying} onRetry={(a) => void retry(a)} label="failed uploads" />
          </section>
        )}

        <section className="space-y-2">
          <h3 className="text-sm font-semibold">System backups</h3>
          <ArchiveTable rows={data.system} retrying={retrying} onRetry={(a) => void retry(a)} label="system backups" />
        </section>
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Mail backups</h3>
          <ArchiveTable rows={data.mail} retrying={retrying} onRetry={(a) => void retry(a)} label="mail backups" />
        </section>
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Website backups (newest 50)</h3>
          <ArchiveTable rows={data.websites} showSite retrying={retrying} onRetry={(a) => void retry(a)} label="website backups" />
        </section>
      </CardContent>
    </Card>
  )
}
