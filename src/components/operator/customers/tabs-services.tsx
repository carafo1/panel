'use client'

/**
 * Customer 360 service tabs: websites, domains, email and support tickets.
 * Websites and domains open their operator pages (where the actions are).
 */
import { ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime, useOperatorNav } from '../ui'
import type { Customer360 } from './types'

type Props = { data: Customer360 }

const DAY = 86_400_000

export function WebsitesTab({ data }: Props) {
  const navigate = useOperatorNav()
  if (!data.websites.length) return <EmptyState title="No websites" body="This customer has not created a website." />
  return (
    <div className="space-y-3">
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Website</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Monitor</TableHead>
            <TableHead>Server</TableHead>
            <TableHead>Last deploy</TableHead>
            <TableHead>Created</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.websites.map((w) => (
            <TableRow key={w.id} className="cursor-pointer" onClick={() => navigate({ section: 'websites', siteId: w.id })}>
              <TableCell className="max-w-[18rem]">
                <span className="block truncate font-medium">
                  <button
                    type="button"
                    className="rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(e) => {
                      e.stopPropagation()
                      navigate({ section: 'websites', siteId: w.id })
                    }}
                  >
                    {w.name}
                  </button>
                  {w.environment !== 'production' && <ToneBadge tone="neutral" className="ms-2">{w.environment}</ToneBadge>}
                </span>
                {w.address ? (
                  <a
                    href={`https://${w.address}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="inline-flex max-w-full items-center gap-1 truncate text-xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {w.address} <ExternalLink className="size-3 shrink-0" aria-hidden />
                  </a>
                ) : (
                  <span className="block text-xs text-muted-foreground">No domain connected</span>
                )}
              </TableCell>
              <TableCell>
                <StatusBadge status={w.status} />
              </TableCell>
              <TableCell>
                {w.monitor ? (
                  <span className="flex items-center gap-2">
                    <StatusBadge status={w.monitor.enabled ? w.monitor.status : 'paused'} />
                    <span className="text-xs text-muted-foreground tabular-nums">{w.monitor.uptimePct.toFixed(1)} %</span>
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">None</span>
                )}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">{w.server ?? '—'}</TableCell>
              <TableCell className="whitespace-nowrap text-xs text-muted-foreground" title={fmtDateTime(w.lastDeployedAt)}>
                {w.lastDeployedAt ? relTime(w.lastDeployedAt) : 'Never'}
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{fmtDate(w.createdAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
      <Button variant="outline" size="sm" onClick={() => navigate({ section: 'websites', ownerId: data.customer.id })}>
        Open in Websites
      </Button>
    </div>
  )
}

export function DomainsTab({ data }: Props) {
  const navigate = useOperatorNav()
  if (!data.domains.length) return <EmptyState title="No domains" />
  const now = Date.now()
  return (
    <div className="space-y-3">
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Domain</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Registrar</TableHead>
            <TableHead>Expires</TableHead>
            <TableHead>Auto-renew</TableHead>
            <TableHead>Email</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.domains.map((d) => {
            const days = d.expiresAt ? Math.ceil((new Date(d.expiresAt).getTime() - now) / DAY) : null
            return (
              <TableRow key={d.id} className="cursor-pointer" onClick={() => navigate({ section: 'domains', sub: 'all', domainId: d.id })}>
                <TableCell className="font-medium">
                  <button
                    type="button"
                    className="rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(e) => {
                      e.stopPropagation()
                      navigate({ section: 'domains', sub: 'all', domainId: d.id })
                    }}
                  >
                    {d.name}
                  </button>
                </TableCell>
                <TableCell>
                  <StatusBadge status={d.status} />
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{d.provider === 'dynadot' ? 'Our registrar' : 'External'}</TableCell>
                <TableCell className="whitespace-nowrap text-xs">
                  {d.expiresAt ? (
                    <span className="flex items-center gap-2">
                      {fmtDate(d.expiresAt)}
                      {days !== null && days <= 30 && <ToneBadge tone={days < 0 ? 'danger' : 'warning'}>{days < 0 ? 'expired' : `${days} d`}</ToneBadge>}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-xs">{d.autoRenew ? 'On' : 'Off'}</TableCell>
                <TableCell className="text-xs">{d.emailHosted ? 'Hosted here' : '—'}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
      <Button variant="outline" size="sm" onClick={() => navigate({ section: 'domains', sub: 'all', ownerId: data.customer.id })}>
        Open in Domains
      </Button>
    </div>
  )
}

export function EmailTab({ data }: Props) {
  const navigate = useOperatorNav()
  if (!data.email.length) return <EmptyState title="No email hosting" body="This customer has no email-hosting domains." />
  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {data.email.map((e) => (
          <li key={e.id} className="rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{e.domain}</span>
              <StatusBadge status={e.status} />
              {e.plan && <ToneBadge tone="neutral">{e.plan}</ToneBadge>}
              {e.suspendedAt && <ToneBadge tone="warning">Suspended {fmtDate(e.suspendedAt)}</ToneBadge>}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {e.mailboxes} of {e.mailboxLimit} mailboxes · {e.storageGB} GB storage · since {fmtDate(e.createdAt)}
            </p>
            {e.lastError && <p className="mt-1 text-xs text-destructive">Last error: {e.lastError}</p>}
          </li>
        ))}
      </ul>
      <Button variant="outline" size="sm" onClick={() => navigate({ section: 'email' })}>
        Manage mailboxes in the Email centre
      </Button>
    </div>
  )
}

export function TicketsTab({ data }: Props) {
  const navigate = useOperatorNav()
  if (!data.tickets.length) return <EmptyState title="No support tickets" />
  return (
    <ul className="divide-y rounded-lg border text-sm">
      {data.tickets.map((t) => {
        const waitingOnUs = t.status === 'open' && t.lastReplyBy === 'customer'
        return (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => {
                navigate({ section: 'support', sub: 'tickets' })
                // The tickets screen opens ?ticket=<id> directly when it mounts.
                const sp = new URLSearchParams(window.location.search)
                sp.set('ticket', t.id)
                window.history.replaceState(window.history.state, '', `${window.location.pathname}?${sp}`)
              }}
              className="flex w-full flex-wrap items-center gap-2 px-4 py-3 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="font-mono text-xs text-muted-foreground">{t.reference}</span>
              <span className="min-w-0 flex-1 truncate font-medium">{t.subject}</span>
              {waitingOnUs && <ToneBadge tone="warning">Waiting on us</ToneBadge>}
              {t.priority !== 'normal' && <ToneBadge tone={t.priority === 'urgent' || t.priority === 'high' ? 'danger' : 'neutral'}>{t.priority}</ToneBadge>}
              <StatusBadge status={t.status} />
              <span className="text-xs text-muted-foreground" title={fmtDateTime(t.lastMessageAt)}>
                {relTime(t.lastMessageAt)}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}
