'use client'

/**
 * Customer 360 money tabs: subscriptions, invoices & payments, credit.
 * Actions reuse the Billing console's dialogs and the existing admin
 * endpoints (and their rules): plan change, extend, force cancel, record a
 * payment, refund, mark paid with a note, apply credit, adjust credit.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { CalendarPlus, ExternalLink, Loader2, Repeat, XCircle } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useConfirmDialog, useReasonDialog } from '@/components/hosting/confirm-dialog'
import {
  ChangePlanDialog,
  ExtendDialog,
  InvoiceActionDialog,
  type AdminInvoice,
  type AdminSubscription,
} from '@/components/admin/billing-admin-panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, StatusBadge, ToneBadge, fmtDate, fmtDateTime, money } from '../ui'
import type { Customer360 } from './types'

type Props = { data: Customer360; reload: () => Promise<void> }
type Sub = Customer360['subscriptions'][number]
type Inv = Customer360['invoices'][number]

function asAdminSub(s: Sub, data: Customer360): AdminSubscription {
  return {
    id: s.id,
    status: s.status,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    managedByStripe: s.managedByStripe,
    autoRenew: s.autoRenew,
    renewalAttempts: 0,
    lastRenewalError: null,
    daysLeft: s.daysLeft,
    expired: s.expired,
    user: { id: data.customer.id, name: data.customer.name, email: data.customer.email },
    plan: s.plan ? { id: s.plan.id, name: s.plan.name, price: s.plan.price } : null,
    planChangeBlockedReason: s.planChangeBlockedReason,
  }
}

function asAdminInvoice(i: Inv, data: Customer360): AdminInvoice {
  return {
    id: i.id,
    number: i.number,
    status: i.overdue ? 'overdue' : i.status,
    rawStatus: i.status,
    total: i.total,
    amountPaid: i.amountPaid,
    amountRefunded: i.amountRefunded,
    balanceDue: i.balanceDue,
    invoiceType: i.type,
    currency: i.currency,
    createdAt: i.createdAt,
    dueDate: i.dueDate,
    paidAt: i.paidAt,
    planName: null,
    domainName: null,
    type: i.type,
    user: { id: data.customer.id, name: data.customer.name, email: data.customer.email },
  }
}

// ── Subscriptions ────────────────────────────────────────────────────────

export function SubscriptionsTab({ data, reload }: Props) {
  const [askReason, reasonDialog] = useReasonDialog()
  const [planSub, setPlanSub] = useState<AdminSubscription | null>(null)
  const [extendSub, setExtendSub] = useState<AdminSubscription | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const forceCancel = async (s: Sub) => {
    const reason = await askReason({
      title: `Cancel ${s.plan?.name ?? 'this subscription'} now?`,
      body: 'Access ends immediately, not at the end of the period. Refund or credit any unused paid time separately. The customer is notified with your reason.',
      cta: 'Cancel now',
      destructive: true,
      placeholder: 'e.g. Duplicate of the Professional subscription; unused time credited',
    })
    if (!reason) return
    setBusy(s.id)
    try {
      await apiFetch('/admin/subscriptions', { method: 'PATCH', body: JSON.stringify({ id: s.id, action: 'force_cancel', reason }) })
      toast.success('Subscription cancelled')
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not cancel')
    } finally {
      setBusy(null)
    }
  }

  if (!data.subscriptions.length) return <EmptyState title="No subscriptions" body="This customer has never subscribed to a plan." />

  return (
    <>
      <ul className="space-y-2">
        {data.subscriptions.map((s) => {
          const live = s.status !== 'cancelled'
          return (
            <li key={s.id} className="rounded-lg border bg-card p-4">
              <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{s.plan?.name ?? 'Plan removed'}</span>
                    <StatusBadge status={s.status} />
                    {s.cancelAtPeriodEnd && <ToneBadge tone="warning">Ends {fmtDate(s.currentPeriodEnd)}</ToneBadge>}
                    {s.managedByStripe && <ToneBadge tone="neutral">Stripe</ToneBadge>}
                    {s.plan && <ToneBadge tone="neutral">{s.plan.planType}</ToneBadge>}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {s.plan ? `${money(s.plan.price, s.plan.currency)} / ${s.plan.billingCycle}` : ''} · period {fmtDate(s.currentPeriodStart)} – {fmtDate(s.currentPeriodEnd)}
                    {live && !s.expired ? ` (${s.daysLeft} d left)` : s.expired && live ? ' (period ended)' : ''} · auto-renew {s.autoRenew ? 'on' : 'off'}
                  </p>
                  {s.cancellationReason && <p className="text-xs text-muted-foreground">Cancellation reason: {s.cancellationReason}</p>}
                  {s.planChangeBlockedReason && live && <p className="text-xs text-muted-foreground">Plan change unavailable: {s.planChangeBlockedReason}</p>}
                </div>
                {live && (
                  <div className="flex flex-wrap gap-2 md:justify-end">
                    {!s.planChangeBlockedReason && (
                      <Button size="sm" variant="outline" onClick={() => setPlanSub(asAdminSub(s, data))}>
                        <Repeat className="size-4" /> Change plan
                      </Button>
                    )}
                    {!s.managedByStripe && (
                      <Button size="sm" variant="outline" onClick={() => setExtendSub(asAdminSub(s, data))}>
                        <CalendarPlus className="size-4" /> Extend
                      </Button>
                    )}
                    <Button size="sm" variant="outline" className="text-red-600 hover:text-red-700 dark:text-red-400" disabled={busy === s.id} onClick={() => void forceCancel(s)}>
                      {busy === s.id ? <Loader2 className="size-4 animate-spin" /> : <XCircle className="size-4" />} Cancel now
                    </Button>
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      <ChangePlanDialog sub={planSub} open={!!planSub} onOpenChange={(o) => !o && setPlanSub(null)} onDone={() => void reload()} />
      <ExtendDialog sub={extendSub} open={!!extendSub} onOpenChange={(o) => !o && setExtendSub(null)} onDone={() => void reload()} />
      {reasonDialog}
    </>
  )
}

// ── Invoices & payments ──────────────────────────────────────────────────

export function InvoicesTab({ data, reload }: Props) {
  const [askReason, reasonDialog] = useReasonDialog()
  const [confirm, confirmDialog] = useConfirmDialog()
  const [target, setTarget] = useState<{ inv: AdminInvoice; mode: 'payment' | 'refund' } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const credit = data.credit

  const act = async (id: string, fn: () => Promise<{ message?: string }>) => {
    setBusy(id)
    try {
      const res = await fn()
      toast.success(res.message || 'Done')
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Action failed')
    } finally {
      setBusy(null)
    }
  }

  const markPaid = async (i: Inv) => {
    const note = await askReason({
      title: `Mark ${i.number} paid?`,
      body: 'Only once the money has arrived. Say how it was received; the note is kept on the invoice and in the audit log.',
      label: 'How was it paid? (required)',
      placeholder: 'e.g. Salaam Bank transfer, ref #4821',
      cta: 'Mark paid',
    })
    if (!note) return
    await act(i.id, () => apiFetch('/admin/invoices', { method: 'PATCH', body: JSON.stringify({ id: i.id, action: 'mark_paid', note }) }))
  }

  const applyCredit = async (i: Inv) => {
    const amount = Math.min(credit.balance, i.balanceDue)
    if (!(await confirm({ title: `Apply credit to ${i.number}?`, body: `${money(amount, i.currency)} of the customer's ${money(credit.balance, credit.currency)} credit balance is spent on this invoice.`, cta: 'Apply credit' }))) return
    await act(i.id, () => apiFetch('/admin/credit', { method: 'POST', body: JSON.stringify({ invoiceId: i.id, action: 'apply' }) }))
  }

  return (
    <div className="space-y-6">
      <section aria-labelledby="c360-invoices" className="space-y-2">
        <h2 id="c360-invoices" className="text-sm font-semibold">Invoices</h2>
        {!data.invoices.length ? (
          <EmptyState title="No invoices" />
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Number</TableHead>
                  <TableHead>Issued</TableHead>
                  <TableHead>Due</TableHead>
                  <TableHead className="text-end">Total</TableHead>
                  <TableHead className="text-end">Owed</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-end">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.invoices.map((i) => {
                  const owed = i.balanceDue > 0
                  const refundable = i.amountPaid - i.amountRefunded > 0
                  const canApplyCredit = owed && credit.balance > 0 && credit.currency === i.currency
                  return (
                    <TableRow key={i.id}>
                      <TableCell className="font-mono text-xs">
                        {i.number}
                        {i.type === 'credit_note' && <span className="block font-sans text-muted-foreground">credit note</span>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">{fmtDate(i.createdAt)}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs">{fmtDate(i.dueDate)}</TableCell>
                      <TableCell className="text-end tabular-nums">{money(i.total, i.currency)}</TableCell>
                      <TableCell className="text-end tabular-nums">{owed ? money(i.balanceDue, i.currency) : '—'}</TableCell>
                      <TableCell>
                        <StatusBadge status={i.overdue ? 'overdue' : i.status} />
                      </TableCell>
                      <TableCell className="text-end">
                        <div className="flex flex-wrap justify-end gap-1">
                          {busy === i.id && <Loader2 className="size-4 animate-spin self-center" aria-label="Working" />}
                          {owed && (
                            <>
                              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void markPaid(i)}>
                                Mark paid
                              </Button>
                              <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setTarget({ inv: asAdminInvoice(i, data), mode: 'payment' })}>
                                Record payment
                              </Button>
                            </>
                          )}
                          {canApplyCredit && (
                            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void applyCredit(i)}>
                              Apply credit
                            </Button>
                          )}
                          {refundable && i.type !== 'credit_note' && (
                            <Button size="sm" variant="ghost" className="text-red-600 dark:text-red-400" disabled={!!busy} onClick={() => setTarget({ inv: asAdminInvoice(i, data), mode: 'refund' })}>
                              Refund
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" asChild>
                            <a href={`/api/invoices/${i.id}/pdf`} target="_blank" rel="noopener noreferrer" aria-label={`Open PDF of ${i.number}`}>
                              <ExternalLink className="size-4" />
                            </a>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      <section aria-labelledby="c360-payments" className="space-y-2">
        <h2 id="c360-payments" className="text-sm font-semibold">Checkout payments</h2>
        {!data.payments.length ? (
          <EmptyState title="No checkout payments" body="Bank transfers recorded against invoices appear on the invoices above." />
        ) : (
          <ul className="divide-y rounded-lg border text-sm">
            {data.payments.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                <span className="font-medium tabular-nums">{money(p.amount, p.currency)}</span>
                <span className="text-muted-foreground">
                  {p.method}
                  {p.transactionId ? ` · ${p.transactionId}` : ''} · {fmtDateTime(p.createdAt)}
                </span>
                <StatusBadge status={p.status} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <InvoiceActionDialog
        invoice={target?.inv ?? null}
        mode={target?.mode ?? 'payment'}
        open={!!target}
        onOpenChange={(o) => !o && setTarget(null)}
        onDone={() => void reload()}
      />
      {reasonDialog}
      {confirmDialog}
    </div>
  )
}

// ── Credit ───────────────────────────────────────────────────────────────

const MAX_ADJUSTMENT = 1000 // mirrors lib/credit-rules

export function CreditTab({ data, reload }: Props) {
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [touched, setTouched] = useState(false)
  // One key per intended adjustment, so a double-click or retry is applied once.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID())
  const { balance, currency, history } = data.credit

  const value = Number(amount)
  const amountError =
    amount.trim() === '' ? 'Enter an amount.'
    : !Number.isFinite(value) || value === 0 ? 'Enter a non-zero number, e.g. 10 or -5.'
    : Math.abs(value) > MAX_ADJUSTMENT ? `At most ${MAX_ADJUSTMENT} per adjustment.`
    : value < 0 && balance + value < 0 ? `The balance is ${money(balance, currency)}; it cannot go below zero.`
    : null
  const reasonError = reason.trim().length < 3 ? 'Give a reason (at least 3 characters); the customer sees it in their history.' : null

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (amountError || reasonError) return
    setSaving(true)
    try {
      const res = await apiFetch<{ message?: string }>('/admin/credit', {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({ userId: data.customer.id, amount: value, reason: reason.trim() }),
      })
      setIdemKey(crypto.randomUUID())
      toast.success(res.message || (value > 0 ? 'Credit added' : 'Credit removed'))
      setAmount('')
      setReason('')
      setTouched(false)
      await reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not adjust credit')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <div className="space-y-4">
        <div className="rounded-lg border bg-card p-4">
          <p className="text-xs text-muted-foreground">Balance ({currency})</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{money(balance, currency)}</p>
          <p className="mt-1 text-xs text-muted-foreground">A wallet holds one currency. Credit is applied to the customer&apos;s next invoices automatically.</p>
        </div>
        <form onSubmit={submit} className="space-y-3 rounded-lg border bg-card p-4" noValidate>
          <h2 className="text-sm font-semibold">Adjust credit</h2>
          <div className="space-y-1.5">
            <Label htmlFor="c360-credit-amount">Amount ({currency})</Label>
            <Input
              id="c360-credit-amount"
              inputMode="decimal"
              placeholder="10 to add, -5 to remove"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-invalid={touched && !!amountError}
              aria-describedby={touched && amountError ? 'c360-credit-amount-err' : undefined}
            />
            {touched && amountError && <p id="c360-credit-amount-err" className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="c360-credit-reason">Reason</Label>
            <Input
              id="c360-credit-reason"
              placeholder="Goodwill for the outage on 12 Nov"
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-invalid={touched && !!reasonError}
              aria-describedby={touched && reasonError ? 'c360-credit-reason-err' : undefined}
            />
            {touched && reasonError && <p id="c360-credit-reason-err" className="text-xs text-destructive">{reasonError}</p>}
          </div>
          <Button type="submit" disabled={saving} className="w-full">
            {saving && <Loader2 className="size-4 animate-spin" />}
            {value < 0 ? 'Remove credit' : 'Add credit'}
          </Button>
        </form>
      </div>

      <section aria-labelledby="c360-credit-history" className="space-y-2">
        <h2 id="c360-credit-history" className="text-sm font-semibold">History</h2>
        {!history.length ? (
          <EmptyState title="No credit history" />
        ) : (
          <ul className="divide-y rounded-lg border text-sm">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{h.description || h.type}</span>
                  <span className="block text-xs text-muted-foreground">
                    {h.type} · {fmtDateTime(h.createdAt)}
                  </span>
                </span>
                <span className={h.amount >= 0 ? 'font-medium text-emerald-700 tabular-nums dark:text-emerald-400' : 'font-medium text-red-600 tabular-nums dark:text-red-400'}>
                  {h.amount >= 0 ? '+' : ''}
                  {money(h.amount, h.currency || currency)}
                </span>
                <span className="w-28 text-end text-xs text-muted-foreground tabular-nums">bal. {money(h.balanceAfter, h.currency || currency)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
