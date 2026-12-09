'use client'

/**
 * Customer 360: one customer, everything about them, and the actions an
 * operator takes on an account. Deep-linkable:
 *   /?tab=customers&customer=<id>&ctab=<overview|subscriptions|…>
 */
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { apiFetch, ApiRequestError } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { EmptyState, ErrorState, LoadingRows, RoleBadge, StatusBadge, ToneBadge, money, useOperatorNav } from '../ui'
import { CUSTOMER_TABS, type Customer360, type CustomerTab } from './types'
import { CustomerActions } from './customer-actions'
import { CreditTab, InvoicesTab, SubscriptionsTab } from './tabs-billing'
import { DomainsTab, EmailTab, TicketsTab, WebsitesTab } from './tabs-services'
import { AuditTab, NotesTab, OverviewTab, SessionsTab } from './tabs-account'

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border bg-card px-3 py-2">
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      <div className="mt-0.5 truncate text-sm font-semibold tabular-nums">{children}</div>
    </div>
  )
}

export function Customer360View({ customerId, tab }: { customerId: string; tab?: string }) {
  const navigate = useOperatorNav()
  const [data, setData] = useState<Customer360 | null>(null)
  const [error, setError] = useState<{ message: string; status?: number } | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    setError(null)
    setRefreshing(true)
    try {
      setData(await apiFetch<Customer360>(`/admin/customers/${encodeURIComponent(customerId)}`))
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : 'Could not load the customer', status: e instanceof ApiRequestError ? e.status : undefined })
    } finally {
      setRefreshing(false)
    }
  }, [customerId])

  useEffect(() => {
    void load()
  }, [load])

  const active: CustomerTab = (CUSTOMER_TABS.find((t) => t.id === tab)?.id ?? 'overview') as CustomerTab
  const setTab = (id: string) => navigate({ section: 'customers', customerId, customerTab: id === 'overview' ? undefined : id })
  const back = (
    <Button variant="ghost" size="sm" className="-ms-2" onClick={() => navigate({ section: 'customers' })}>
      <ArrowLeft className="size-4" /> All customers
    </Button>
  )

  if (error && !data) {
    return (
      <div className="space-y-4">
        {back}
        {error.status === 404 ? (
          <EmptyState title="Customer not found" body="This account does not exist or was deleted." />
        ) : (
          <ErrorState message={error.message} onRetry={() => void load()} />
        )}
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-4">
        {back}
        <LoadingRows rows={8} label="Loading customer" />
      </div>
    )
  }

  const c = data.customer
  const s = data.summary
  const counts: Partial<Record<CustomerTab, number>> = {
    subscriptions: data.subscriptions.length,
    invoices: data.invoices.length,
    websites: data.websites.length,
    domains: data.domains.length,
    email: data.email.length,
    tickets: data.tickets.length,
    sessions: data.sessions.length,
    notes: data.notes.length,
  }

  return (
    <div className="space-y-5">
      {back}

      <header className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{c.name}</h1>
          <p className="truncate text-sm text-muted-foreground">{c.email}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <StatusBadge status={c.status} title={c.statusReason || undefined} />
            {c.role !== 'user' && c.role !== 'client' && <RoleBadge role={c.role} />}
            <ToneBadge tone={c.emailVerified ? 'success' : 'warning'}>{c.emailVerified ? 'Email verified' : 'Email not verified'}</ToneBadge>
            <ToneBadge tone={c.twoFactorEnabled ? 'success' : 'neutral'}>{c.twoFactorEnabled ? '2FA on' : '2FA off'}</ToneBadge>
            {s.overdueInvoices > 0 && <ToneBadge tone="danger">{s.overdueInvoices} overdue invoice{s.overdueInvoices === 1 ? '' : 's'}</ToneBadge>}
          </div>
          {c.status !== 'active' && c.statusReason && (
            <p className="mt-2 text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Reason:</span> {c.statusReason}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing} aria-label="Reload customer">
            <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
          </Button>
          <CustomerActions data={data} reload={load} onOpenTab={setTab} />
        </div>
      </header>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="MRR">{s.mrr.length ? s.mrr.map((m) => money(m.amount, m.currency)).join(' · ') : '—'}</Stat>
        <Stat label="Owed">{s.outstanding.length ? s.outstanding.map((m) => money(m.amount, m.currency)).join(' · ') : 'Nothing'}</Stat>
        <Stat label="Credit">{money(data.credit.balance, data.credit.currency)}</Stat>
        <Stat label="Live subscriptions">{s.liveSubscriptions}</Stat>
        <Stat label="Websites · domains">
          {s.websites} · {s.domains}
        </Stat>
        <Stat label="Open tickets">{s.openTickets}</Stat>
      </div>

      <Tabs value={active} onValueChange={setTab} className="space-y-4">
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <TabsList className="w-max" aria-label="Customer sections">
            {CUSTOMER_TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
                {counts[t.id] ? <span className="ms-1 text-xs text-muted-foreground tabular-nums">{counts[t.id]}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="overview" className="mt-0">
          <OverviewTab data={data} onOpenTab={setTab} />
        </TabsContent>
        <TabsContent value="subscriptions" className="mt-0">
          <SubscriptionsTab data={data} reload={load} />
        </TabsContent>
        <TabsContent value="invoices" className="mt-0">
          <InvoicesTab data={data} reload={load} />
        </TabsContent>
        <TabsContent value="credit" className="mt-0">
          <CreditTab data={data} reload={load} />
        </TabsContent>
        <TabsContent value="websites" className="mt-0">
          <WebsitesTab data={data} />
        </TabsContent>
        <TabsContent value="domains" className="mt-0">
          <DomainsTab data={data} />
        </TabsContent>
        <TabsContent value="email" className="mt-0">
          <EmailTab data={data} />
        </TabsContent>
        <TabsContent value="tickets" className="mt-0">
          <TicketsTab data={data} />
        </TabsContent>
        <TabsContent value="sessions" className="mt-0">
          <SessionsTab data={data} reload={load} />
        </TabsContent>
        <TabsContent value="audit" className="mt-0">
          <AuditTab data={data} />
        </TabsContent>
        <TabsContent value="notes" className="mt-0">
          <NotesTab data={data} reload={load} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
