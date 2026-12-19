'use client'

/**
 * Buy a first hosting plan. Customers who already have one never see this:
 * they get the plan-change dialog (the server refuses a second subscription
 * of the same product either way).
 */
import { useEffect, useState } from 'react'
import { Check, Globe, Loader2, Tag, X } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useAppStore } from '@/store/app-store'
import {
  ManualInstructions,
  MethodPicker,
  WalletNumberField,
  WalletWaitingNote,
  isPlausibleWalletNumber,
  usePaymentMethods,
} from './payment-pieces'
import { cycleSuffix, formatMoney, type CatalogPlan, type ManualPaymentDetails } from './billing-types'

const FRAMEWORKS = [
  { value: 'nextjs', label: 'Next.js' },
  { value: 'react', label: 'React' },
  { value: 'node', label: 'Node.js' },
  // Provisioning maps this onto the PHP stack (PHP 8.2 on Apache); a site
  // without code yet starts with a placeholder index.php.
  { value: 'php', label: 'PHP' },
  { value: 'static', label: 'Static site' },
]

interface CheckoutResponse {
  status?: string
  method?: string
  url?: string | null
  redirectUrl?: string | null
  transactionId?: string
  payment?: { status: string; amount: number; currency: string }
  paymentDetails?: ManualPaymentDetails
  message?: string
}

interface CouponState {
  code: string
  discount: number
  totalAfterDiscount: number
  recurring: boolean
}

export function CheckoutDialog({
  plan,
  open,
  onOpenChange,
  onDone,
}: {
  plan: CatalogPlan | null
  open: boolean
  onOpenChange: (v: boolean) => void
  onDone: () => void
}) {
  const { setDashboardTab } = useAppStore()
  const { methods, loading: methodsLoading, error: methodsError } = usePaymentMethods(open)
  const [method, setMethod] = useState('')
  const [walletNumber, setWalletNumber] = useState('')
  const [projectName, setProjectName] = useState('')
  const [siteDomain, setSiteDomain] = useState('')
  const [framework, setFramework] = useState('nextjs')
  const [couponInput, setCouponInput] = useState('')
  const [coupon, setCoupon] = useState<CouponState | null>(null)
  const [couponError, setCouponError] = useState<string | null>(null)
  const [couponBusy, setCouponBusy] = useState(false)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<CheckoutResponse | null>(null)

  useEffect(() => {
    if (open && !method && methods[0]) setMethod(methods[0].method)
  }, [open, methods, method])

  useEffect(() => {
    if (!open) {
      setDone(null)
      setCoupon(null)
      setCouponInput('')
      setCouponError(null)
      setProjectName('')
      setSiteDomain('')
      setMethod('')
    }
  }, [open])

  if (!plan) return null
  const needsWallet = method === 'waafi'
  const total = coupon ? coupon.totalAfterDiscount : plan.price

  const applyCoupon = async () => {
    const code = couponInput.trim()
    if (!code) return
    setCouponBusy(true)
    setCouponError(null)
    try {
      const res = await apiFetch<{ valid: boolean; reason?: string } & Partial<CouponState>>('/billing/coupon', {
        method: 'POST',
        body: JSON.stringify({ code, planId: plan.id }),
      })
      if (!res.valid) {
        setCoupon(null)
        setCouponError(res.reason || 'That code is not valid')
        return
      }
      setCoupon({
        code: res.code || code.toUpperCase(),
        discount: res.discount ?? 0,
        totalAfterDiscount: res.totalAfterDiscount ?? plan.price,
        recurring: !!res.recurring,
      })
    } catch (err) {
      setCoupon(null)
      setCouponError(err instanceof Error ? err.message : 'That code could not be checked')
    } finally {
      setCouponBusy(false)
    }
  }

  const purchase = async () => {
    if (!projectName.trim()) {
      toast.error('Give your project a name')
      return
    }
    setBusy(true)
    try {
      const res = await apiFetch<CheckoutResponse>('/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({
          planId: plan.id,
          type: 'hosting',
          method,
          projectName: projectName.trim(),
          framework,
          ...(siteDomain.trim() ? { domain: siteDomain.trim().toLowerCase() } : {}),
          ...(coupon ? { couponCode: coupon.code } : {}),
          ...(needsWallet ? { payerPhone: walletNumber.trim() } : {}),
        }),
      })
      const redirect = res.redirectUrl || res.url
      if (res.status === 'redirect_required' && redirect) {
        toast.success('Taking you to the payment page…')
        window.location.href = redirect
        return
      }
      if (res.status === 'pending') {
        setDone(res)
        onDone()
        return
      }
      // Success is shown only for a payment the server confirmed.
      if (res.status === 'completed' && (!res.payment || res.payment.status === 'completed')) {
        setDone(res)
        toast.success(`${plan.name} is active`)
        onDone()
        return
      }
      toast.error('The payment was not confirmed. Nothing has been activated; please try again.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Checkout failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        {done ? (
          <>
            <DialogHeader>
              <DialogTitle>{done.status === 'completed' ? `${plan.name} is active` : 'Order placed: awaiting payment'}</DialogTitle>
              <DialogDescription>
                {done.status === 'completed'
                  ? 'Your plan is active. Create your website from the Websites page.'
                  : done.method === 'waafi'
                    ? done.message || 'Your Waafi payment is being checked. Your plan starts as soon as it is confirmed.'
                    : 'Your plan starts as soon as the transfer is confirmed. You will get an email, and the order is listed on Billing until then.'}
              </DialogDescription>
            </DialogHeader>
            {done.status !== 'completed' && done.method !== 'waafi' && (
              <ManualInstructions
                details={{ ...(done.paymentDetails || {}), reference: done.paymentDetails?.reference || done.transactionId }}
                amount={total}
                currency={plan.currency}
              />
            )}
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Buy {plan.name}</DialogTitle>
              <DialogDescription>
                {formatMoney(plan.price, plan.currency)}
                {cycleSuffix(plan.billingCycle)}. Cancel any time; it runs to the end of the paid period.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="co-project">Project name</Label>
                <Input id="co-project" value={projectName} onChange={(e) => setProjectName(e.target.value)} placeholder="My website" autoComplete="off" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="co-domain">Website domain (optional)</Label>
                <Input
                  id="co-domain"
                  value={siteDomain}
                  onChange={(e) => setSiteDomain(e.target.value)}
                  placeholder="example.com"
                  inputMode="url"
                  autoCapitalize="off"
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby="co-domain-help"
                />
                <p id="co-domain-help" className="text-xs text-muted-foreground">
                  A domain you own. Leave it empty to buy the plan now and add the website later.{' '}
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 font-medium text-indigo-600 underline-offset-2 hover:underline"
                    onClick={() => {
                      onOpenChange(false)
                      setDashboardTab('domains')
                    }}
                  >
                    <Globe className="size-3" aria-hidden="true" /> Find a domain
                  </button>
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="co-framework">Framework</Label>
                <Select value={framework} onValueChange={setFramework}>
                  <SelectTrigger id="co-framework" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FRAMEWORKS.map((f) => (
                      <SelectItem key={f.value} value={f.value}>
                        {f.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="co-coupon">Promo code</Label>
                {coupon ? (
                  <div className="flex items-center justify-between rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-2.5 text-sm">
                    <span className="flex items-center gap-2">
                      <Check className="size-4 text-emerald-600" aria-hidden="true" />
                      <span className="font-mono font-medium">{coupon.code}</span>
                      <span className="text-muted-foreground">
                        −{formatMoney(coupon.discount, plan.currency)}
                        {coupon.recurring ? ' every renewal' : ' on the first payment'}
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      aria-label="Remove promo code"
                      onClick={() => setCoupon(null)}
                    >
                      <X className="size-4" />
                    </Button>
                  </div>
                ) : (
                  <form
                    className="flex gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void applyCoupon()
                    }}
                  >
                    <div className="relative flex-1">
                      <Tag className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                      <Input
                        id="co-coupon"
                        value={couponInput}
                        onChange={(e) => setCouponInput(e.target.value)}
                        className="ps-9 uppercase"
                        autoCapitalize="characters"
                        autoComplete="off"
                        aria-invalid={!!couponError}
                        aria-describedby={couponError ? 'co-coupon-error' : undefined}
                      />
                    </div>
                    <Button type="submit" variant="outline" disabled={couponBusy || !couponInput.trim()}>
                      {couponBusy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : 'Apply'}
                    </Button>
                  </form>
                )}
                {couponError && (
                  <p id="co-coupon-error" className="text-xs text-destructive" role="alert">
                    {couponError}
                  </p>
                )}
              </div>

              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Payment method</legend>
                <MethodPicker
                  idPrefix="co-pm"
                  methods={methods}
                  loading={methodsLoading}
                  error={methodsError}
                  value={method}
                  onChange={setMethod}
                />
                {needsWallet && (
                  <WalletNumberField id="co-wallet" value={walletNumber} onChange={setWalletNumber} disabled={busy} />
                )}
              </fieldset>
              {busy && needsWallet && <WalletWaitingNote />}

              <div className="flex items-center justify-between rounded-lg border bg-muted/40 p-3">
                <span className="text-sm font-medium">Due today</span>
                <span className="text-lg font-semibold">
                  {formatMoney(total, plan.currency)}
                  <span className="ms-1 text-xs font-normal text-muted-foreground">+ tax where applicable</span>
                </span>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                Cancel
              </Button>
              <Button
                onClick={purchase}
                disabled={
                  busy ||
                  !method ||
                  methodsLoading ||
                  methods.length === 0 ||
                  (needsWallet && !isPlausibleWalletNumber(walletNumber))
                }
              >
                {busy && <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden="true" />}
                Pay {formatMoney(total, plan.currency)}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
