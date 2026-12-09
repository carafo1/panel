'use client'

/**
 * One domain, for operators. Deep-linkable: /?tab=domains&domain=<id>.
 * Verification state and challenge, DNS records (read-only), renewal orders
 * and invoices, the domain log and the audit trail.
 */
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { apiFetch, ApiRequestError } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { EmptyState, ErrorState, FieldList, LoadingRows, StatusBadge, ToneBadge, fmtDate, fmtDateTime, money, relTime, useOperatorNav } from '../ui'
import { DomainActions } from './domain-actions'
import type { DomainDetail } from './types'

type Props = { data: DomainDetail }

function Overview({ data }: Props) {
  const navigate = useOperatorNav()
  const d = data.domain
  const v = data.verification
  return (
    <div className="space-y-4">
      <section className="rounded-lg border bg-card p-4">
        <FieldList
          items={[
            [
              'Owner',
              <button
                key="o"
                type="button"
                className="max-w-full truncate rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => navigate({ section: 'customers', customerId: d.user.id, customerTab: 'domains' })}
              >
                {d.user.name} · {d.user.email}
              </button>,
            ],
            ['Registrar', d.managed ? 'Our registrar account' : 'External (registered elsewhere)'],
            ['Registered', fmtDate(d.registeredAt)],
            ['Expires', d.expiresAt ? `${fmtDate(d.expiresAt)}${d.daysLeft !== null ? ` (${d.daysLeft < 0 ? `${-d.daysLeft} d ago` : `in ${d.daysLeft} d`})` : ''}` : '—'],
            ['Auto-renew', d.managed ? (d.autoRenew ? 'On (billed renewal)' : 'Off') : 'Not applicable'],
            ['Nameservers', d.nameservers.length ? `${d.nameservers.join(', ')}${d.ourNameservers ? ' (ours)' : ''}` : 'Unknown'],
            ['Lock · privacy', d.managed ? `${d.locked ? 'Locked' : 'Unlocked'} · WHOIS privacy ${d.whoisPrivacy ? 'on' : 'off'}` : '—'],
            ['Last reminder', data.lastReminder ? `${relTime(data.lastReminder.at)}: ${data.lastReminder.message}` : 'None sent'],
          ]}
        />
      </section>

      <section aria-labelledby="ver-heading" className="space-y-2 rounded-lg border bg-card p-4 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="ver-heading" className="font-semibold">Ownership verification</h2>
          {!v.required ? (
            <ToneBadge tone="success">Not needed (registered through us)</ToneBadge>
          ) : v.legacy ? (
            <ToneBadge tone="neutral">Legacy connection, not re-checked yet</ToneBadge>
          ) : v.verified ? (
            <ToneBadge tone="success">Verified{v.verifiedAt ? ` ${fmtDate(v.verifiedAt)}` : ''}</ToneBadge>
          ) : (
            <ToneBadge tone="warning">Not verified{v.pendingSince ? ` · pending since ${fmtDate(v.pendingSince)}` : ''}</ToneBadge>
          )}
        </div>
        {v.legacy && (
          <p className="text-muted-foreground">
            Connected before ownership checks existed. The claim sweep accepts it on platform evidence (a verified website or our nameservers) or asks the owner to verify.
          </p>
        )}
        {v.challenge && !v.verified && (
          <>
            <p className="text-muted-foreground">The owner proves control by publishing this TXT record (or pointing the domain at our nameservers):</p>
            <dl className="grid gap-2 rounded-md border bg-muted/40 p-3 font-mono text-xs sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">Type</dt>
              <dd>{v.challenge.type}</dd>
              <dt className="text-muted-foreground">Host</dt>
              <dd className="break-all">{v.challenge.host}</dd>
              <dt className="text-muted-foreground">Value</dt>
              <dd className="break-all">{v.challenge.value}</dd>
            </dl>
          </>
        )}
      </section>

      {(data.websites.length > 0 || data.email || d.project) && (
        <section className="flex flex-wrap gap-2">
          {data.websites.map((w) => (
            <Button key={w.id} size="sm" variant="outline" onClick={() => navigate({ section: 'websites', siteId: w.project.id })}>
              Website: {w.project.name} · SSL {w.sslStatus}
            </Button>
          ))}
          {d.project && !data.websites.some((w) => w.project.id === d.project!.id) && (
            <Button size="sm" variant="outline" onClick={() => navigate({ section: 'websites', siteId: d.project!.id })}>
              Website: {d.project.name}
            </Button>
          )}
          {data.email && (
            <Button size="sm" variant="outline" onClick={() => navigate({ section: 'email' })}>
              Email hosting: {data.email.status}
            </Button>
          )}
        </section>
      )}
    </div>
  )
}

function DnsTab({ data }: Props) {
  const records = data.domain.dnsRecords
  if (!records.length) return <EmptyState title="No DNS records stored" body="Records the customer saves in their DNS editor appear here (read-only)." />
  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead>Name</TableHead>
            <TableHead>Value</TableHead>
            <TableHead className="text-end">TTL</TableHead>
            <TableHead className="text-end">Priority</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((r) => (
            <TableRow key={r.id}>
              <TableCell className="font-mono text-xs">{r.type}</TableCell>
              <TableCell className="font-mono text-xs">{r.name}</TableCell>
              <TableCell className="max-w-[24rem] break-all font-mono text-xs">{r.value}</TableCell>
              <TableCell className="text-end text-xs tabular-nums">{r.ttl}</TableCell>
              <TableCell className="text-end text-xs tabular-nums">{r.priority ?? '—'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function BillingTab({ data }: Props) {
  const { orders, invoices } = data.domain
  return (
    <div className="space-y-4">
      <section aria-labelledby="orders-h">
        <h2 id="orders-h" className="mb-2 text-sm font-semibold">Orders (registration, renewal, transfer)</h2>
        {!orders.length ? (
          <EmptyState title="No orders" />
        ) : (
          <ul className="divide-y rounded-lg border text-sm">
            {orders.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                <ToneBadge tone="neutral">{o.type}</ToneBadge>
                <StatusBadge status={o.status} />
                <span className="text-xs tabular-nums">{o.duration} yr · {money(o.totalAmount, o.currency)}</span>
                {o.registrarConfirmedAt && <span className="text-xs text-muted-foreground">registrar confirmed {fmtDate(o.registrarConfirmedAt)}</span>}
                <span className="ms-auto text-xs text-muted-foreground">{fmtDate(o.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="inv-h">
        <h2 id="inv-h" className="mb-2 text-sm font-semibold">Invoices</h2>
        {!invoices.length ? (
          <EmptyState title="No invoices" />
        ) : (
          <ul className="divide-y rounded-lg border text-sm">
            {invoices.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                <span className="font-mono text-xs">{i.number}</span>
                <StatusBadge status={i.status} />
                <span className="text-xs tabular-nums">{money(i.total, i.currency)}</span>
                <span className="ms-auto text-xs text-muted-foreground">
                  {i.paidAt ? `paid ${fmtDate(i.paidAt)}` : i.dueDate ? `due ${fmtDate(i.dueDate)}` : fmtDate(i.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function LogList({ rows }: { rows: Array<{ id: string; action: string; status: string; message?: string; actor: string | null; at: string; metadata?: Record<string, unknown> | null }> }) {
  if (!rows.length) return <EmptyState title="Nothing recorded yet" />
  return (
    <ul className="divide-y rounded-lg border text-sm">
      {rows.map((l) => (
        <li key={l.id} className="px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{l.action}</span>
            {l.status !== 'success' && <ToneBadge tone="danger">{l.status}</ToneBadge>}
            <span className="ms-auto text-xs text-muted-foreground" title={fmtDateTime(l.at)}>
              {relTime(l.at)}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {l.message ?? ''}
            {l.metadata && typeof l.metadata.reason === 'string' ? `Reason: ${l.metadata.reason}` : ''}
            {l.actor ? ` · by ${l.actor}` : ''}
          </p>
        </li>
      ))}
    </ul>
  )
}

export function DomainDetailView({ domainId }: { domainId: string }) {
  const navigate = useOperatorNav()
  const [data, setData] = useState<DomainDetail | null>(null)
  const [error, setError] = useState<{ message: string; status?: number } | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [tab, setTab] = useState('overview')

  const load = useCallback(async () => {
    setRefreshing(true)
    setError(null)
    try {
      setData(await apiFetch<DomainDetail>(`/admin/domains/${encodeURIComponent(domainId)}?view=console`))
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : 'Could not load the domain', status: e instanceof ApiRequestError ? e.status : undefined })
    } finally {
      setRefreshing(false)
    }
  }, [domainId])

  useEffect(() => {
    void load()
  }, [load])

  const back = (
    <Button variant="ghost" size="sm" className="-ms-2" onClick={() => navigate({ section: 'domains', sub: 'all' })}>
      <ArrowLeft className="size-4" /> All domains
    </Button>
  )
  if (error && !data) {
    return (
      <div className="space-y-4">
        {back}
        {error.status === 404 ? <EmptyState title="Domain not found" /> : <ErrorState message={error.message} onRetry={() => void load()} />}
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-4">
        {back}
        <LoadingRows rows={8} label="Loading domain" />
      </div>
    )
  }

  const d = data.domain
  const tabs = [
    { id: 'overview', label: 'Overview', count: 0 },
    { id: 'dns', label: 'DNS records', count: d.dnsRecords.length },
    { id: 'billing', label: 'Renewals & invoices', count: d.orders.length + d.invoices.length },
    { id: 'logs', label: 'Domain log', count: data.logs.length },
    { id: 'audit', label: 'Audit', count: data.audit.length },
  ]

  return (
    <div className="space-y-5">
      {back}
      <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{d.name}</h1>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <StatusBadge status={d.status} />
            <ToneBadge tone={d.managed ? 'info' : 'neutral'}>{d.managed ? 'Our registrar' : 'External'}</ToneBadge>
            {data.verification.required && !data.verification.legacy && (
              <ToneBadge tone={data.verification.verified ? 'success' : 'warning'}>{data.verification.verified ? 'Verified' : 'Unverified'}</ToneBadge>
            )}
            {d.daysLeft !== null && d.daysLeft <= 30 && <ToneBadge tone={d.daysLeft < 0 ? 'danger' : 'warning'}>{d.daysLeft < 0 ? 'Expired' : `Expires in ${d.daysLeft} d`}</ToneBadge>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing} aria-label="Reload domain">
            <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
          </Button>
          <DomainActions data={data} reload={load} />
        </div>
      </header>

      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <TabsList className="w-max" aria-label="Domain sections">
            {tabs.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
                {t.count ? <span className="ms-1 text-xs text-muted-foreground tabular-nums">{t.count}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="overview" className="mt-0">
          <Overview data={data} />
        </TabsContent>
        <TabsContent value="dns" className="mt-0">
          <DnsTab data={data} />
        </TabsContent>
        <TabsContent value="billing" className="mt-0">
          <BillingTab data={data} />
        </TabsContent>
        <TabsContent value="logs" className="mt-0">
          <LogList rows={data.logs} />
        </TabsContent>
        <TabsContent value="audit" className="mt-0">
          <LogList rows={data.audit} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
