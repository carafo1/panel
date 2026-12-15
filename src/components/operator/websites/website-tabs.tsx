'use client'

/** The website page's sections: deployments, backups, domains, monitors, audit. */
import { useCallback, useEffect, useState } from 'react'
import { Cloud, CloudOff, FileText, Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, InlineSpinner, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime, useOperatorNav } from '../ui'
import { fmtBytes, type WebsiteDetail } from './types'
import { deployStatusLabel, managedAppName, runPurpose, runTitle, shortCommit, triggerShort } from '@/lib/site-type'

/** A deployment's status: only the newest successful run is "Live"; older ones are "Replaced". */
function DeployStatusBadge({ status }: { status: string }) {
  const tone =
    status === 'live'
      ? 'success'
      : status === 'failed' || status === 'rolled_back'
        ? 'danger'
        : status === 'building' || status === 'deploying' || status === 'queued'
          ? 'warning'
          : 'neutral'
  return (
    <ToneBadge tone={tone} title={status === 'superseded' ? 'Succeeded, then replaced by a newer deployment' : undefined}>
      {deployStatusLabel(status)}
    </ToneBadge>
  )
}

type Props = { data: WebsiteDetail }

function DeploymentLog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const [log, setLog] = useState<{ id: string; text: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (which: string) => {
    setError(null)
    try {
      const r = await apiFetch<{ logs: string }>(`/deployments/${encodeURIComponent(which)}/logs`)
      setLog({ id: which, text: r.logs })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the log')
    }
  }, [])

  useEffect(() => {
    if (id) void load(id)
  }, [id, load])

  return (
    <Dialog open={!!id} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Run log</DialogTitle>
          <DialogDescription className="font-mono text-xs">{id}</DialogDescription>
        </DialogHeader>
        {error ? (
          <ErrorState message={error} />
        ) : log?.id === id ? (
          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-mono text-xs">{log.text}</pre>
        ) : (
          <InlineSpinner label="Loading log" />
        )}
      </DialogContent>
    </Dialog>
  )
}

export function DeploymentsTab({ data, pipeline = true }: Props & { pipeline?: boolean }) {
  const [logId, setLogId] = useState<string | null>(null)
  const w = data.website
  const app = managedAppName(w) ?? 'WordPress'
  if (!w.deployments.length) return <EmptyState title={pipeline ? 'No deployments yet' : `${app} has not been installed yet`} />
  return (
    <>
      <ul className="divide-y rounded-lg border text-sm">
        {w.deployments.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
            <DeployStatusBadge status={d.status} />
            {pipeline ? (
              <span className="font-mono text-xs">
                {d.branch}
                {shortCommit(d.commit) ? ` · ${shortCommit(d.commit)}` : ''}
              </span>
            ) : (
              // An install or a settings change: no branch or commit exists.
              <span className="text-xs font-medium">{runTitle(runPurpose(w, d.id === w.firstDeploymentId), d.status, app)}</span>
            )}
            <span className="text-xs text-muted-foreground">
              {triggerShort(d.triggeredBy)}
              {d.duration ? ` · ${d.duration}s` : ''}
            </span>
            <span className="ms-auto text-xs text-muted-foreground" title={fmtDateTime(d.createdAt)}>
              {relTime(d.createdAt)}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setLogId(d.id)} aria-label={`View log of the deployment from ${fmtDateTime(d.createdAt)}`}>
              <FileText className="size-4" /> Log
            </Button>
          </li>
        ))}
      </ul>
      <DeploymentLog id={logId} onClose={() => setLogId(null)} />
    </>
  )
}

type Backup = WebsiteDetail['backups'][number]

function Offsite({ b }: { b: Backup }) {
  if (b.status !== 'completed' && b.status !== 'partial') return <span className="text-muted-foreground">—</span>
  switch (b.offsiteStatus) {
    case 'stored':
      return (
        <ToneBadge tone="success" title={`Stored ${fmtDateTime(b.offsiteAt)}${b.offsiteBytes ? ` · ${fmtBytes(b.offsiteBytes)} in Bunny` : ''}`}>
          <Cloud className="me-1 size-3" aria-hidden /> Bunny{b.localPresent ? '' : ' only'}
        </ToneBadge>
      )
    case 'pending':
    case 'uploading':
      return <ToneBadge tone="info">Uploading</ToneBadge>
    case 'failed':
      return (
        <ToneBadge tone="danger" title={b.offsiteError ?? undefined}>
          <CloudOff className="me-1 size-3" aria-hidden /> Failed
        </ToneBadge>
      )
    default:
      return <ToneBadge tone="neutral">Local only</ToneBadge>
  }
}

/** Super admin: restore a backup with a reason and the site's name typed as confirmation. */
function RestoreDialog({ data, backup, onClose, onDone }: { data: WebsiteDetail; backup: Backup | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const name = data.website.name
  const ready = reason.trim().length >= 3 && confirm.trim() === name && !busy

  const submit = async () => {
    if (!backup) return
    setBusy(true)
    try {
      const r = await apiFetch<{ message?: string }>(
        `/admin/websites/${encodeURIComponent(data.website.id)}/backups/${encodeURIComponent(backup.id)}`,
        { method: 'POST', body: JSON.stringify({ action: 'restore', reason: reason.trim(), confirm: confirm.trim() }) }
      )
      toast.success(r.message || 'Backup restored')
      onClose()
      onDone()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'The restore failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={!!backup} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Restore this backup?</DialogTitle>
          <DialogDescription>
            The website&rsquo;s current files and databases are replaced with the backup of {backup ? fmtDateTime(backup.createdAt) : ''}.
            This cannot be undone. The owner is notified and the restore is audited.
            {backup && !backup.localPresent && ' The archive is fetched from off-site storage first.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="restore-reason">Reason</Label>
            <Textarea id="restore-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Ticket number and why" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="restore-confirm">
              Type <span className="font-mono">{name}</span> to confirm
            </Label>
            <Input id="restore-confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="destructive" onClick={() => void submit()} disabled={!ready}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RotateCcw className="size-4" aria-hidden />}
            {busy ? 'Restoring…' : 'Restore backup'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function BackupsTab({ data, reload }: Props & { reload: () => Promise<void> | void }) {
  const [restoring, setRestoring] = useState<Backup | null>(null)
  const superAdmin = data.viewer.role === 'super_admin'
  return (
    <div className="space-y-3">
      {(data.backupRunning || data.backups.some((b) => b.status === 'running')) && <InlineSpinner label="A backup of this website is running now." />}
      {!data.backups.length ? (
        <EmptyState title="No backups" body="Use Website actions → Create backup to make one now." />
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Created</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="text-end">Size</TableHead>
                <TableHead>Off-site</TableHead>
                <TableHead>Note</TableHead>
                {superAdmin && <TableHead className="text-end">Restore</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.backups.map((b) => (
                <TableRow key={b.id}>
                  <TableCell className="whitespace-nowrap text-xs" title={b.filename}>{fmtDateTime(b.createdAt)}</TableCell>
                  <TableCell><StatusBadge status={b.status} /></TableCell>
                  <TableCell className="text-xs">{b.type}</TableCell>
                  <TableCell className="text-end text-xs tabular-nums">{b.sizeBytes ? fmtBytes(b.sizeBytes) : '—'}</TableCell>
                  <TableCell><Offsite b={b} /></TableCell>
                  <TableCell className="max-w-[20rem] truncate text-xs text-muted-foreground" title={b.note ?? undefined}>{b.note ?? '—'}</TableCell>
                  {superAdmin && (
                    <TableCell className="text-end">
                      {(b.status === 'completed' || b.status === 'partial') && b.sizeBytes > 0 ? (
                        <Button size="sm" variant="ghost" onClick={() => setRestoring(b)} aria-label={`Restore the backup from ${fmtDateTime(b.createdAt)}`}>
                          <RotateCcw className="size-4" aria-hidden /> Restore
                        </Button>
                      ) : null}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {!superAdmin && data.backups.length > 0 && (
        <p className="text-xs text-muted-foreground">Restoring a backup from the console needs a super admin.</p>
      )}
      <RestoreDialog key={restoring?.id ?? 'none'} data={data} backup={restoring} onClose={() => setRestoring(null)} onDone={() => void reload()} />
    </div>
  )
}

const sslTone = (s: string) => (s === 'issued' ? 'success' : s === 'failed' ? 'danger' : s === 'none' ? 'neutral' : 'warning')

export function DomainsSslTab({ data }: Props) {
  const navigate = useOperatorNav()
  const w = data.website
  return (
    <div className="space-y-4">
      <div className="rounded-lg border bg-card p-4 text-sm">
        <p className="font-medium">Certificate for the primary domain</p>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
          {w.customDomain ? (
            <>
              <span>{w.customDomain}</span>
              {w.sslEnabled ? <ToneBadge tone={sslTone(w.sslCertStatus)}>{w.sslCertStatus}</ToneBadge> : <ToneBadge tone="neutral">SSL off</ToneBadge>}
              {w.sslCertExpiry && <span>expires {fmtDate(w.sslCertExpiry)}</span>}
            </>
          ) : (
            'No domain connected: visitors cannot reach this site until one is added and verified.'
          )}
        </p>
      </div>
      {w.websiteDomains.length ? (
        <ul className="divide-y rounded-lg border text-sm">
          {w.websiteDomains.map((d) => {
            const row = w.domains.find((x) => x.name === d.domain)
            return (
              <li key={d.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                <span className="font-medium">{d.domain}</span>
                {d.isPrimary && <ToneBadge tone="info">Primary</ToneBadge>}
                <ToneBadge tone={d.verified ? 'success' : 'warning'}>{d.verified ? 'Verified' : 'Not verified'}</ToneBadge>
                <ToneBadge tone={d.sslEnabled ? sslTone(d.sslStatus) : 'neutral'}>SSL {d.sslEnabled ? d.sslStatus : 'off'}</ToneBadge>
                <span className="text-xs text-muted-foreground">via {d.connectionMethod}</span>
                {d.lastCheckError && <span className="w-full text-xs text-destructive">Last check: {d.lastCheckError}</span>}
                {row && (
                  <Button size="sm" variant="ghost" className="ms-auto" onClick={() => navigate({ section: 'domains', domainId: row.id })}>
                    Open domain
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <EmptyState title="No connected domains" />
      )}
      {w.domains.filter((d) => !w.websiteDomains.some((x) => x.domain === d.name)).map((d) => (
        <Button key={d.id} size="sm" variant="outline" onClick={() => navigate({ section: 'domains', domainId: d.id })}>
          Linked domain {d.name}
        </Button>
      ))}
    </div>
  )
}

export function MonitorsTab({ data }: Props) {
  const monitors = data.website.monitors
  if (!monitors.length) return <EmptyState title="No uptime monitor" body="A monitor is added automatically on the first deploy of a site with a real domain." />
  return (
    <ul className="space-y-2">
      {monitors.map((m) => {
        const down = m.checks.filter((c) => c.status !== 'up').length
        return (
          <li key={m.id} className="rounded-lg border bg-card p-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 truncate font-medium">{m.url}</span>
              <StatusBadge status={m.enabled ? m.lastStatus : 'paused'} />
              <span className="text-xs tabular-nums text-muted-foreground">{m.uptimePct.toFixed(2)} % uptime</span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Every {m.intervalSec}s · last checked {m.lastCheckedAt ? relTime(m.lastCheckedAt) : 'never'}
              {m.checks.length ? ` · last ${m.checks.length} checks: ${m.checks.length - down} up, ${down} down` : ''}
            </p>
            {m.checks.length > 0 && (
              <div className="mt-2 flex gap-0.5" aria-hidden>
                {[...m.checks].reverse().map((c, i) => (
                  <span
                    key={i}
                    className={c.status === 'up' ? 'h-4 w-1.5 rounded-sm bg-emerald-500' : 'h-4 w-1.5 rounded-sm bg-red-500'}
                    title={`${c.status} · ${fmtDateTime(c.checkedAt)}${c.responseTime ? ` · ${c.responseTime} ms` : ''}`}
                  />
                ))}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

export function WebsiteAuditTab({ data }: Props) {
  if (!data.audit.length) return <EmptyState title="No audit events for this website" />
  return (
    <ul className="divide-y rounded-lg border text-sm">
      {data.audit.map((a) => (
        <li key={a.id} className="px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{a.action}</span>
            {a.actorIsOperator && <ToneBadge tone="info">Operator</ToneBadge>}
            {a.status !== 'success' && <ToneBadge tone="danger">{a.status}</ToneBadge>}
            <span className="ms-auto text-xs text-muted-foreground" title={fmtDateTime(a.at)}>
              {relTime(a.at)}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            by {a.actor ?? 'system'}
            {a.metadata && typeof a.metadata.reason === 'string' && a.metadata.reason ? ` · reason: ${a.metadata.reason}` : ''}
          </p>
        </li>
      ))}
    </ul>
  )
}
