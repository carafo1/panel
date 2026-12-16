'use client'

/**
 * Billing: the customer's subscription centre.
 *
 *   1. Your plans   — every live subscription (hosting, and email per domain),
 *                     unpaid orders labelled as orders, recently ended ones.
 *   2. Plans        — the catalogue. Without a hosting plan a card buys one
 *                     (checkout); with one, it changes that plan (prorated) —
 *                     it never starts a second subscription.
 *   3. Invoices     — open one in full (also from a ?invoice=<id> link), PDF,
 *                     Pay now.
 *   4. Payment methods and account credit.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, CreditCard, Info, Wallet } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useAppStore } from '@/store/app-store'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ReferralCard } from '@/components/billing/referral-card'
import { SubscriptionCard } from './subscription-card'
import { ContactSupportButton } from './contact-support-button'
import { InvoicesCard } from './invoices-card'
import { InvoiceViewer } from './invoice-viewer'
import { CheckoutDialog } from './checkout-dialog'
import { PlanChangeDialog, type PlanChangePreview } from './plan-change-dialog'
import { PayInvoiceDialog, usePaymentMethods } from './payment-pieces'
import {
  cycleSuffix,
  formatMoney,
  type CatalogPlan,
  type CustomerSubscription,
  type InvoiceRow,
  type SubscriptionsResponse,
} from './billing-types'

type PayTarget = { id: string; number: string; balanceDue: number; currency: string }

function Spec({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div className="flex justify-between gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-end font-medium">{value === null || value === undefined || value === '' ? 'Unlimited' : value}</dd>
    </div>
  )
}

export function BillingPanel() {
  const [subs, setSubs] = useState<SubscriptionsResponse | null>(null)
  const [plans, setPlans] = useState<CatalogPlan[]>([])
  const [invoices, setInvoices] = useState<InvoiceRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [invoicesLoading, setInvoicesLoading] = useState(true)
  const [invoicesError, setInvoicesError] = useState<string | null>(null)
  const [previews, setPreviews] = useState<Record<string, PlanChangePreview>>({})

  const [checkoutPlan, setCheckoutPlan] = useState<CatalogPlan | null>(null)
  const [changeTarget, setChangeTarget] = useState<{ plan: { id: string; name: string }; subscriptionId: string } | null>(null)
  const [payTarget, setPayTarget] = useState<PayTarget | null>(null)
  const [viewInvoiceId, setViewInvoiceId] = useState<string | null>(null)

  // A link to one invoice (emails, the PDF): /?tab=billing&invoice=<id>.
  // Open it once, then take it out of the address so a reload does not.
  useEffect(() => {
    const url = new URL(window.location.href)
    const id = url.searchParams.get('invoice')
    if (!id) return
    setViewInvoiceId(id)
    url.searchParams.delete('invoice')
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  const { methods, loading: methodsLoading } = usePaymentMethods(true)
  const { setDashboardTab } = useAppStore()

  const loadInvoices = useCallback(async () => {
    setInvoicesLoading(true)
    setInvoicesError(null)
    try {
      const res = await apiFetch<{ data: InvoiceRow[] }>('/invoices?limit=50')
      setInvoices(res.data || [])
    } catch {
      setInvoicesError('Invoices could not be loaded.')
    } finally {
      setInvoicesLoading(false)
    }
  }, [])

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const [s, p] = await Promise.all([
        apiFetch<SubscriptionsResponse>('/billing/subscription'),
        apiFetch<{ plans: CatalogPlan[] }>('/billing/plans'),
      ])
      setSubs(s)
      setPlans(p.plans || [])
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Billing could not be loaded.')
    } finally {
      setLoading(false)
    }
    void loadInvoices()
  }, [loadInvoices])

  useEffect(() => {
    void load()
  }, [load])

  const hostingSub = useMemo(
    () => subs?.subscriptions.find((s) => s.isCurrent && s.type === 'hosting') ?? null,
    [subs]
  )
  const hostingOrder = useMemo(
    () => subs?.subscriptions.find((s) => s.status === 'pending' && s.type === 'hosting') ?? null,
    [subs]
  )

  // Price every other plan against the current one, so each button can say
  // what switching costs today.
  useEffect(() => {
    if (!hostingSub?.canChangePlan || plans.length === 0) {
      setPreviews({})
      return
    }
    let cancelled = false
    const others = plans.filter((p) => p.id !== hostingSub.plan.id).slice(0, 8)
    Promise.all(
      others.map((p) =>
        apiFetch<PlanChangePreview>(`/billing/plan-change?planId=${encodeURIComponent(p.id)}&subscriptionId=${encodeURIComponent(hostingSub.id)}`)
          .then((r) => [p.id, r] as const)
          .catch(() => null)
      )
    ).then((rows) => {
      if (cancelled) return
      const next: Record<string, PlanChangePreview> = {}
      for (const r of rows) if (r) next[r[0]] = r[1]
      setPreviews(next)
    })
    return () => {
      cancelled = true
    }
  }, [hostingSub, plans])

  if (loading) {
    return (
      <div className="space-y-6" role="status" aria-label="Loading billing">
        <Skeleton className="h-56 w-full rounded-xl" />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Skeleton className="h-80 rounded-xl" />
          <Skeleton className="h-80 rounded-xl" />
          <Skeleton className="h-80 rounded-xl" />
        </div>
      </div>
    )
  }

  if (loadError || !subs) {
    return (
      <Card>
        <CardContent className="flex flex-col items-start gap-3 py-8">
          <p className="text-sm">{loadError || 'Billing could not be loaded.'}</p>
          <Button variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    )
  }

  const current = subs.subscriptions.filter((s) => s.isCurrent || s.status === 'pending')
  const ended = subs.subscriptions.filter((s) => s.displayStatus === 'ended')

  const openPay = (inv: PayTarget) => setPayTarget(inv)

  return (
    <div className="space-y-8">
      {/* ── Your plans ─────────────────────────────────────────── */}
      <section aria-labelledby="billing-plans-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="billing-plans-heading" className="text-xl font-semibold">
              Your plans
            </h2>
            <p className="text-sm text-muted-foreground">Renewal, usage and changes for everything you pay for.</p>
          </div>
          <div className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
            <Wallet className="size-4 text-indigo-600" aria-hidden="true" />
            <span className="text-muted-foreground">Account credit</span>
            <span className="font-semibold">{formatMoney(subs.creditBalance, hostingSub?.plan.currency || 'USD')}</span>
          </div>
        </div>

        {subs.hasDuplicates && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm" role="alert">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
            <p>
              You have more than one active plan for the same service. That should not happen: our billing team has been
              flagged and will cancel the extra one and credit any unused time. You do not need to do anything.
            </p>
          </div>
        )}

        {current.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
              <div className="flex size-12 items-center justify-center rounded-full bg-muted">
                <CreditCard className="size-6 text-muted-foreground" aria-hidden="true" />
              </div>
              <div>
                <p className="font-medium">No plan yet</p>
                <p className="text-sm text-muted-foreground">Choose a hosting plan below to get started.</p>
              </div>
              <Button onClick={() => document.getElementById('plan-comparison')?.scrollIntoView({ behavior: 'smooth' })}>
                See plans
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            {current.map((s) => (
              <SubscriptionCard
                key={s.id}
                sub={s}
                portalAvailable={subs.portalAvailable}
                onChanged={() => void load()}
                onChangePlan={(sub: CustomerSubscription) => {
                  if (sub.type === 'hosting') {
                    document.getElementById('plan-comparison')?.scrollIntoView({ behavior: 'smooth' })
                  } else {
                    // Email plans are changed from the Email page, per domain.
                    setDashboardTab('email')
                  }
                }}
                onPayInvoice={openPay}
              />
            ))}
          </div>
        )}

        {ended.length > 0 && (
          <details className="rounded-lg border p-4 text-sm">
            <summary className="cursor-pointer font-medium">Ended recently ({ended.length})</summary>
            <ul className="mt-3 space-y-1 text-muted-foreground">
              {ended.map((s) => (
                <li key={s.id}>
                  {s.plan.name}
                  {s.mailDomain ? ` · ${s.mailDomain}` : ''}: ended
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {/* ── Plan comparison ────────────────────────────────────── */}
      <section id="plan-comparison" aria-labelledby="plan-comparison-heading" className="scroll-mt-6 space-y-4">
        <div>
          <h2 id="plan-comparison-heading" className="text-xl font-semibold">
            {hostingSub ? 'Change your hosting plan' : 'Hosting plans'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {hostingSub
              ? 'Upgrades charge only the days left in this period and switch once paid. Downgrades switch now and credit unused paid time.'
              : 'Prices exclude tax where it applies. Cancel any time.'}
          </p>
        </div>

        {hostingSub && !hostingSub.canChangePlan && hostingSub.planChangeBlockedReason && (
          <p className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            {hostingSub.planChangeBlockedReason}
          </p>
        )}
        {!hostingSub && hostingOrder && (
          <p className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            <Info className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
            You have an unpaid order for {hostingOrder.plan.name}. Pay it from Invoices, or withdraw it before choosing another plan.
          </p>
        )}

        {plans.length === 0 ? (
          <p className="rounded-lg border p-6 text-center text-sm text-muted-foreground">No plans are on sale right now.</p>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {plans.map((plan) => {
              const isCurrent = hostingSub?.plan.id === plan.id
              const preview = previews[plan.id]
              const yearlySaving =
                plan.annualPrice && plan.price * 12 > plan.annualPrice
                  ? Math.round(((plan.price * 12 - plan.annualPrice) / (plan.price * 12)) * 100)
                  : null
              const featured = !hostingSub && (plan.popular || Boolean(plan.badge))

              let action: React.ReactNode
              if (isCurrent) {
                action = (
                  <Button variant="outline" className="w-full" disabled>
                    <Check className="me-1.5 size-4" aria-hidden="true" /> Your current plan
                  </Button>
                )
              } else if (hostingSub) {
                const blocked = !hostingSub.canChangePlan
                const up = plan.price > hostingSub.plan.price
                const amount = preview?.ok ? preview.amountDue : null
                const label =
                  amount === null
                    ? up
                      ? 'Upgrade'
                      : 'Downgrade'
                    : amount > 0
                      ? `Upgrade · ${formatMoney(amount, preview!.currency)} today`
                      : amount < 0
                        ? `Downgrade · ${formatMoney(Math.abs(amount), preview!.currency)} credit`
                        : up
                          ? 'Upgrade'
                          : 'Downgrade'
                action = (
                  <div className="w-full space-y-1.5">
                    <Button
                      className="w-full"
                      variant={up ? 'default' : 'outline'}
                      disabled={blocked || (preview && !preview.ok && preview.code !== 'DOES_NOT_FIT')}
                      onClick={() => setChangeTarget({ plan: { id: plan.id, name: plan.name }, subscriptionId: hostingSub.id })}
                    >
                      {label}
                    </Button>
                    {preview && !preview.ok && (
                      <p className="text-xs text-muted-foreground">{preview.error}</p>
                    )}
                  </div>
                )
              } else {
                action = (
                  <Button
                    className="w-full"
                    variant={featured ? 'default' : 'outline'}
                    disabled={Boolean(hostingOrder)}
                    onClick={() => setCheckoutPlan(plan)}
                  >
                    Choose {plan.name}
                  </Button>
                )
              }

              return (
                <Card
                  key={plan.id}
                  className={`flex flex-col ${isCurrent ? 'border-indigo-500 ring-1 ring-indigo-500' : featured ? 'border-indigo-300 dark:border-indigo-500/50' : ''}`}
                >
                  <CardHeader className="pb-3">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="text-lg">{plan.name}</CardTitle>
                      {isCurrent ? (
                        <Badge className="bg-indigo-600 text-white">Current</Badge>
                      ) : plan.badge || plan.popular ? (
                        <Badge variant="outline" className="border-indigo-500/50 text-indigo-600">
                          {plan.badge || 'Popular'}
                        </Badge>
                      ) : null}
                    </div>
                    <CardDescription>{plan.tagline || plan.description}</CardDescription>
                  </CardHeader>
                  <CardContent className="flex-1 space-y-4">
                    <div>
                      <p className="flex items-baseline gap-1">
                        <span className="text-3xl font-semibold tracking-tight">{formatMoney(plan.price, plan.currency)}</span>
                        <span className="text-sm text-muted-foreground">{cycleSuffix(plan.billingCycle)}</span>
                      </p>
                      {plan.annualPrice ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Yearly: {formatMoney(plan.annualPrice, plan.currency)}/year
                          {yearlySaving ? ` (save ${yearlySaving}%)` : ''}. Yearly billing is arranged by support.
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-muted-foreground">Billed {plan.billingCycle === 'monthly' ? 'monthly' : plan.billingCycle}.</p>
                      )}
                    </div>
                    <dl className="divide-y rounded-lg border px-3">
                      <Spec label="RAM" value={plan.ram} />
                      <Spec label="CPU" value={plan.cpu} />
                      <Spec label="Storage" value={plan.storage} />
                      <Spec label="Bandwidth" value={plan.bandwidth} />
                      <Spec label="Websites" value={plan.websites} />
                      <Spec label="Databases" value={plan.maxDatabases} />
                    </dl>
                    {plan.highlights && plan.highlights.length > 0 && (
                      <ul className="space-y-1.5">
                        {plan.highlights.slice(0, 6).map((h) => (
                          <li key={h} className="flex items-start gap-2 text-sm">
                            <Check className="mt-0.5 size-4 shrink-0 text-indigo-600" aria-hidden="true" />
                            {h}
                          </li>
                        ))}
                      </ul>
                    )}
                  </CardContent>
                  <CardFooter>{action}</CardFooter>
                </Card>
              )
            })}
          </div>
        )}
      </section>

      {/* ── Invoices ───────────────────────────────────────────── */}
      <InvoicesCard
        invoices={invoices}
        loading={invoicesLoading}
        error={invoicesError}
        onRetry={() => void loadInvoices()}
        onPay={(inv) => openPay({ id: inv.id, number: inv.number, balanceDue: inv.balanceDue, currency: inv.currency })}
        onView={(inv) => setViewInvoiceId(inv.id)}
      />
      <InvoiceViewer
        invoiceId={viewInvoiceId}
        onClose={() => setViewInvoiceId(null)}
        onPay={(target) => {
          setViewInvoiceId(null)
          openPay(target)
        }}
      />

      {/* ── Payment methods + credit ───────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CreditCard className="size-5 text-indigo-600" aria-hidden="true" /> Payment methods
            </CardTitle>
            <CardDescription>How you can pay invoices and new plans.</CardDescription>
          </CardHeader>
          <CardContent>
            {methodsLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : methods.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Online payment is not available at the moment. We can still take your payment.
              </p>
            ) : (
              <ul className="space-y-2">
                {methods.map((m) => (
                  <li key={m.method} className="flex items-center gap-2 text-sm">
                    <Check className="size-4 text-emerald-600" aria-hidden="true" /> {m.displayName}
                  </li>
                ))}
              </ul>
            )}
            {!methodsLoading && methods.length === 0 && (
              <div className="mt-2">
                <ContactSupportButton label="Contact support to pay" />
              </div>
            )}
            <p className="mt-3 text-xs text-muted-foreground">
              Card details are entered on the payment provider&apos;s page and never stored by us.
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Wallet className="size-5 text-indigo-600" aria-hidden="true" /> Account credit
            </CardTitle>
            <CardDescription>From downgrades, refunds and referrals.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-2xl font-semibold">{formatMoney(subs.creditBalance, hostingSub?.plan.currency || 'USD')}</p>
            <p className="text-sm text-muted-foreground">
              Credit is used automatically on renewals and upgrades, and you can spend it on any open invoice with Pay now.
            </p>
          </CardContent>
        </Card>
      </div>

      <ReferralCard />

      <CheckoutDialog
        plan={checkoutPlan}
        open={!!checkoutPlan}
        onOpenChange={(v) => !v && setCheckoutPlan(null)}
        onDone={() => void load()}
      />
      {changeTarget && (
        <PlanChangeDialog
          open={!!changeTarget}
          onOpenChange={(v) => !v && setChangeTarget(null)}
          subscriptionId={changeTarget.subscriptionId}
          targetPlanId={changeTarget.plan.id}
          targetPlanName={changeTarget.plan.name}
          onChanged={() => void load()}
          onPayInvoice={openPay}
        />
      )}
      <PayInvoiceDialog
        invoice={payTarget}
        creditBalance={subs.creditBalance}
        open={!!payTarget}
        onOpenChange={(v) => !v && setPayTarget(null)}
        onPaid={() => void load()}
      />
    </div>
  )
}
