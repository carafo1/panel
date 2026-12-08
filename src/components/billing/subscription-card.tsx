'use client'

/**
 * One subscription in the Billing subscription centre: plan, price, renewal,
 * usage against limits, auto-renew, cancel/resume, and any money owed on it.
 * Pending and rejected orders render here too, labelled as orders — never as
 * the current plan.
 */
import { useState } from 'react'
import {
  AlertTriangle,
  Ban,
  CalendarClock,
  Clock,
  Loader2,
  Mail,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { ContactSupportButton } from './contact-support-button'
import { cycleSuffix, formatDate, formatMoney, type CustomerSubscription } from './billing-types'

const STATUS: Record<CustomerSubscription['displayStatus'], { label: string; className: string }> = {
  active: { label: 'Active', className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  trialing: { label: 'Trial', className: 'border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-400' },
  cancelling: { label: 'Cancels at period end', className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  past_due: { label: 'Payment overdue', className: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400' },
  suspended: { label: 'Suspended', className: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400' },
  awaiting_payment: { label: 'Order awaiting payment', className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  payment_rejected: { label: 'Payment not received', className: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400' },
  ended: { label: 'Ended', className: 'border-border bg-muted text-muted-foreground' },
}

export function SubscriptionStatusBadge({ status }: { status: CustomerSubscription['displayStatus'] }) {
  const cfg = STATUS[status] || STATUS.active
  return (
    <Badge variant="outline" className={cfg.className}>
      {cfg.label}
    </Badge>
  )
}

export function SubscriptionCard({
  sub,
  portalAvailable,
  onChanged,
  onChangePlan,
  onPayInvoice,
}: {
  sub: CustomerSubscription
  portalAvailable: boolean
  onChanged: () => void
  onChangePlan: (sub: CustomerSubscription) => void
  onPayInvoice: (inv: { id: string; number: string; balanceDue: number; currency: string }) => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [withdrawOpen, setWithdrawOpen] = useState(false)
  const [reason, setReason] = useState('')

  const Icon = sub.type === 'email' ? Mail : Server
  const title = sub.type === 'email' && sub.mailDomain ? `${sub.plan.name} · ${sub.mailDomain}` : sub.plan.name
  const isOrder = sub.status === 'pending'
  const ended = sub.displayStatus === 'ended'

  const run = async (key: string, fn: () => Promise<{ message?: string } | void>, ok?: string): Promise<boolean> => {
    setBusy(key)
    try {
      const res = await fn()
      toast.success((res && 'message' in res && res.message) || ok || 'Done')
      onChanged()
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Something went wrong')
      return false
    } finally {
      setBusy(null)
    }
  }

  const toggleAutoRenew = (next: boolean) =>
    run('autorenew', () =>
      apiFetch('/billing/subscription/auto-renew', {
        method: 'PATCH',
        body: JSON.stringify({ subscriptionId: sub.id, autoRenew: next }),
      })
    )

  const cancel = () =>
    run(
      'cancel',
      () =>
        apiFetch('/billing/subscription', {
          method: 'DELETE',
          body: JSON.stringify({ subscriptionId: sub.id, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
        }),
      `${sub.plan.name} will end on ${formatDate(sub.currentPeriodEnd)}. You can undo this until then.`
    ).then((ok) => {
      if (!ok) return
      setCancelOpen(false)
      setReason('')
    })

  const withdraw = () =>
    run(
      'withdraw',
      () => apiFetch('/billing/subscription', { method: 'DELETE', body: JSON.stringify({ subscriptionId: sub.id }) }),
      'Order withdrawn'
    ).then((ok) => ok && setWithdrawOpen(false))

  const resume = () =>
    run(
      'resume',
      () => apiFetch('/billing/subscription/resume', { method: 'POST', body: JSON.stringify({ subscriptionId: sub.id }) }),
      'Subscription resumed: it will renew as normal.'
    )

  const withdrawChange = () =>
    run('withdraw-change', () =>
      apiFetch('/billing/plan-change', { method: 'DELETE', body: JSON.stringify({ subscriptionId: sub.id }) })
    )

  const openPortal = () =>
    run('portal', async () => {
      const res = await apiFetch<{ url: string | null; message?: string }>('/billing/portal', { method: 'POST' })
      if (res.url) window.location.href = res.url
      else return { message: res.message }
    })

  return (
    <Card className={ended ? 'opacity-75' : undefined}>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10">
              <Icon className="size-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <CardTitle className="truncate text-lg">{title}</CardTitle>
              <CardDescription>
                {sub.type === 'email' ? 'Email hosting' : 'Web hosting'} ·{' '}
                <span className="font-medium text-foreground">
                  {formatMoney(sub.plan.price, sub.plan.currency)}
                  {cycleSuffix(sub.plan.billingCycle)}
                </span>
              </CardDescription>
            </div>
          </div>
          <SubscriptionStatusBadge status={sub.displayStatus} />
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* ── Money owed / dunning ─────────────────────────────── */}
        {sub.openInvoice && (
          <div
            className={`flex flex-col gap-3 rounded-lg border p-3 text-sm sm:flex-row sm:items-center sm:justify-between ${
              sub.openInvoice.overdue ? 'border-red-500/40 bg-red-500/5' : 'border-amber-500/40 bg-amber-500/5'
            }`}
            role={sub.openInvoice.overdue ? 'alert' : undefined}
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className={`mt-0.5 size-4 shrink-0 ${sub.openInvoice.overdue ? 'text-red-600' : 'text-amber-600'}`} aria-hidden="true" />
              <p>
                Invoice {sub.openInvoice.number}: {formatMoney(sub.openInvoice.balanceDue, sub.openInvoice.currency)}{' '}
                {sub.openInvoice.overdue ? `was due ${formatDate(sub.openInvoice.dueDate)}.` : `due ${formatDate(sub.openInvoice.dueDate)}.`}
                {sub.status === 'suspended' && ' Your services are paused until it is paid; nothing has been deleted.'}
                {sub.status === 'past_due' && sub.openInvoice.suspendOn && ` Services will be paused on ${formatDate(sub.openInvoice.suspendOn)} if it is still unpaid.`}
              </p>
            </div>
            <Button size="sm" onClick={() => onPayInvoice(sub.openInvoice!)}>
              Pay now
            </Button>
          </div>
        )}

        {sub.pendingPlanChange && (
          <div className="flex flex-col gap-3 rounded-lg border border-indigo-500/40 bg-indigo-500/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <p>
              Upgrade to <span className="font-medium">{sub.pendingPlanChange.toPlanName || 'a new plan'}</span> is waiting for
              payment ({formatMoney(sub.pendingPlanChange.balanceDue, sub.pendingPlanChange.currency)}, invoice{' '}
              {sub.pendingPlanChange.invoiceNumber}). Your current plan keeps running until then.
            </p>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" variant="outline" onClick={withdrawChange} disabled={busy === 'withdraw-change'}>
                Cancel change
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  onPayInvoice({
                    id: sub.pendingPlanChange!.invoiceId,
                    number: sub.pendingPlanChange!.invoiceNumber,
                    balanceDue: sub.pendingPlanChange!.balanceDue,
                    currency: sub.pendingPlanChange!.currency,
                  })
                }
              >
                Pay now
              </Button>
            </div>
          </div>
        )}

        {isOrder && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            {sub.displayStatus === 'payment_rejected'
              ? 'We did not receive the payment for this order, so it has not started. Pay its invoice below or withdraw the order.'
              : `This order starts once its payment is confirmed${sub.order?.reference ? ` (reference ${sub.order.reference})` : ''}. It is not active yet.`}
          </div>
        )}

        {/* ── Dates ─────────────────────────────────────────────── */}
        {!isOrder && (
          <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Current period</dt>
              <dd>
                {formatDate(sub.currentPeriodStart)} – {formatDate(sub.currentPeriodEnd)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {sub.endsOn ? 'Ends on' : sub.lapsesOn ? 'Runs out on' : ended ? 'Ended' : 'Next charge'}
              </dt>
              <dd className="flex items-center gap-1.5">
                <CalendarClock className="size-4 text-muted-foreground" aria-hidden="true" />
                {sub.nextCharge
                  ? `${formatMoney(sub.nextCharge.amount, sub.nextCharge.currency)} on ${formatDate(sub.nextCharge.on)}`
                  : formatDate(sub.endsOn || sub.lapsesOn || sub.currentPeriodEnd)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Billing</dt>
              <dd>{sub.managedBy === 'stripe' ? 'Card subscription (Stripe)' : 'Invoiced by Apsamo'}</dd>
            </div>
          </dl>
        )}

        {/* ── Usage vs limits ──────────────────────────────────── */}
        {sub.usage && sub.usage.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-sm font-medium">Usage</h4>
            <ul className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
              {sub.usage.map((u) => {
                const pct = u.limit ? Math.min(100, Math.round((u.used / u.limit) * 100)) : 0
                const over = u.limit !== null && u.used > u.limit
                return (
                  <li key={u.key} className="space-y-1">
                    <div className="flex justify-between text-sm">
                      <span>{u.label}</span>
                      <span className={over ? 'font-medium text-red-600' : 'text-muted-foreground'}>
                        {u.used} / {u.limit ?? 'Unlimited'}
                      </span>
                    </div>
                    {u.limit !== null && (
                      <Progress value={pct} aria-label={`${u.label}: ${u.used} of ${u.limit} used`} className="h-1.5" />
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        {sub.lastRenewalError && (
          <p className="flex items-center gap-2 text-sm text-amber-700 dark:text-amber-400">
            <Clock className="size-4" aria-hidden="true" /> {sub.lastRenewalError} We will retry automatically.{' '}
            <ContactSupportButton label="Contact support" />
          </p>
        )}
      </CardContent>

      {/* ── Actions ──────────────────────────────────────────────── */}
      {!ended && (
        <CardFooter className="flex flex-col items-stretch gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          {sub.isCurrent ? (
            <div className="flex items-center gap-3">
              <Switch
                id={`autorenew-${sub.id}`}
                checked={sub.autoRenew && !sub.cancelAtPeriodEnd}
                disabled={!sub.autoRenewEditable || busy === 'autorenew'}
                onCheckedChange={toggleAutoRenew}
                aria-describedby={`autorenew-help-${sub.id}`}
              />
              <div>
                <Label htmlFor={`autorenew-${sub.id}`} className="text-sm">
                  Auto-renew
                </Label>
                <p id={`autorenew-help-${sub.id}`} className="text-xs text-muted-foreground">
                  {sub.managedBy === 'stripe'
                    ? 'Renewal is handled by your card subscription.'
                    : sub.cancelAtPeriodEnd
                      ? 'Off: this plan is set to end.'
                      : sub.autoRenew
                        ? 'An invoice is raised at each renewal.'
                        : 'Off: the plan runs out at the end of the period.'}
                </p>
              </div>
            </div>
          ) : (
            <span />
          )}

          <div className="flex flex-wrap gap-2">
            {sub.managedBy === 'stripe' && portalAvailable && (
              <Button variant="outline" size="sm" onClick={openPortal} disabled={busy === 'portal'}>
                Manage card subscription
              </Button>
            )}
            {sub.isCurrent && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onChangePlan(sub)}
                disabled={!sub.canChangePlan}
                title={sub.planChangeBlockedReason || undefined}
              >
                Change plan
              </Button>
            )}
            {sub.canResume && (
              <Button variant="outline" size="sm" onClick={resume} disabled={busy === 'resume'}>
                {busy === 'resume' ? <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="me-1.5 size-4" aria-hidden="true" />}
                Resume
              </Button>
            )}
            {sub.canCancel && (
              <Button
                variant="outline"
                size="sm"
                className="border-red-500/40 text-red-600 hover:bg-red-500/5 hover:text-red-700"
                onClick={() => setCancelOpen(true)}
              >
                <Ban className="me-1.5 size-4" aria-hidden="true" /> Cancel
              </Button>
            )}
            {sub.canWithdrawOrder && (
              <Button variant="outline" size="sm" onClick={() => setWithdrawOpen(true)}>
                <XCircle className="me-1.5 size-4" aria-hidden="true" /> Withdraw order
              </Button>
            )}
          </div>
          {!sub.canChangePlan && sub.isCurrent && sub.planChangeBlockedReason && (
            <p className="w-full text-xs text-muted-foreground sm:order-last">{sub.planChangeBlockedReason}</p>
          )}
        </CardFooter>
      )}

      <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel {sub.plan.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Everything keeps working until {formatDate(sub.currentPeriodEnd)}: you have already paid for that time. Nothing
              renews after that, and you can undo this at any point before then.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`reason-${sub.id}`}>Anything we could have done better? (optional)</Label>
            <Textarea id={`reason-${sub.id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'cancel'}>Keep my plan</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 text-white hover:bg-red-700"
              disabled={busy === 'cancel'}
              onClick={(e) => {
                e.preventDefault()
                void cancel()
              }}
            >
              {busy === 'cancel' && <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden="true" />}
              Cancel at period end
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={withdrawOpen} onOpenChange={setWithdrawOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Withdraw this order?</AlertDialogTitle>
            <AlertDialogDescription>
              The {sub.plan.name} order and its unpaid invoice are cancelled. If you already sent a bank transfer for it, contact
              billing support instead so it can be matched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'withdraw'}>Keep the order</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy === 'withdraw'}
              onClick={(e) => {
                e.preventDefault()
                void withdraw()
              }}
            >
              Withdraw order
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
