'use client'

/** The website page's sections: deployments, backups, domains, monitors, audit. */
import { useCallback, useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, InlineSpinner, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime, useOperatorNav } from '../ui'
import { fmtBytes, type WebsiteDetail } from './types'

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
          <DialogTitle>Deployment log</DialogTitle>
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

export function DeploymentsTab({ data }: Props) {
  const [logId, setLogId] = useState<string | null>(null)
  if (!data.website.deployments.length) return <EmptyState title="No deployments yet" />
  return (
    <>
      <ul className="divide-y rounded-lg border text-sm">
        {data.website.deployments.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
            <StatusBadge status={d.status} />
            <span className="font-mono text-xs">{d.branch}{d.commit ? ` · ${d.commit.slice(0, 10)}` : ''}</span>
            <span className="text-xs text-muted-foreground">by {d.triggeredBy}{d.duration ? ` · ${d.duration}s` : ''}</span>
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

export function BackupsTab({ data }: Props) {
  return (
    <div className="space-y-3">
      {data.backupRunning && <InlineSpinner label="A backup of this website is running now." />}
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
                <TableHead>Note</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.backups.map((b) => (
                <TableRow key={b.id}>
                  <TableCell className="whitespace-nowrap text-xs" title={b.filename}>{fmtDateTime(b.createdAt)}</TableCell>
                  <TableCell><StatusBadge status={b.status} /></TableCell>
                  <TableCell className="text-xs">{b.type}</TableCell>
                  <TableCell className="text-end text-xs tabular-nums">{b.sizeBytes ? fmtBytes(b.sizeBytes) : '—'}</TableCell>
                  <TableCell className="max-w-[20rem] truncate text-xs text-muted-foreground" title={b.note ?? undefined}>{b.note ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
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
            'No custom domain connected; the site is reached at its platform address.'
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
