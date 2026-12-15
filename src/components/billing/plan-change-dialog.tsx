'use client'

/**
 * Change plan on an existing subscription.
 *
 * "Select Plan" used to open checkout for everybody, which gave a customer who
 * already paid for Starter a SECOND subscription. This is the path for anyone
 * with a subscription: it previews first (what it costs today, whether their
 * sites still fit), then
 *   - an upgrade raises an invoice and switches once it is paid — the dialog
 *     goes straight on to paying it;
 *   - a downgrade switches now and credits what was paid for unused time.
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Loader2, Receipt, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cycleSuffix, formatMoney } from './billing-types'

export interface PlanChangePreview {
  ok: boolean
  error?: string
  code?: string
  direction: 'upgrade' | 'downgrade' | 'same'
  subscriptionId?: string
  currentPlan: { id: string; name: string; price: number; currency: string; billingCycle: string }
  targetPlan: { id: string; name: string; price: number; currency: string; billingCycle: string }
  daysRemaining: number
  /** Positive = customer owes (before tax); negative = credit issued. */
  amountDue: number
  currency: string
  appliesWhen: 'immediately' | 'after_payment'
  creditBalance: number
  blockers: Array<{ resource: string; used: number; limit: number }>
}

interface ChangeResult {
  state?: 'applied' | 'awaiting_payment'
  invoiceId?: string
  invoiceNumber?: string
  balanceDue?: number
  currency?: string
  message?: string
}

export function PlanChangeDialog({
  open,
  onOpenChange,
  subscriptionId,
  targetPlanId,
  targetPlanName,
  onChanged,
  onPayInvoice,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  subscriptionId: string | null
  targetPlanId: string
  targetPlanName: string
  onChanged: () => void
  /** An upgrade's invoice: the page opens its Pay now dialog for it. */
  onPayInvoice: (inv: { id: string; number: string; balanceDue: number; currency: string }) => void
}) {
  const [preview, setPreview] = useState<PlanChangePreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const loadPreview = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    setPreview(null)
    try {
      const q = new URLSearchParams({ planId: targetPlanId })
      if (subscriptionId) q.set('subscriptionId', subscriptionId)
      setPreview(await apiFetch<PlanChangePreview>(`/billing/plan-change?${q}`))
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not price this change')
    } finally {
      setLoading(false)
    }
  }, [targetPlanId, subscriptionId])

  useEffect(() => {
    if (open && targetPlanId) void loadPreview()
  }, [open, targetPlanId, loadPreview])

  const apply = async () => {
    setApplying(true)
    try {
      const res = await apiFetch<ChangeResult>('/billing/plan-change', {
        method: 'POST',
        body: JSON.stringify({ planId: targetPlanId, ...(subscriptionId ? { subscriptionId } : {}) }),
      })
      onChanged()
      if (res.state === 'awaiting_payment' && res.invoiceId && res.invoiceNumber) {
        // Straight on to paying: the switch happens when this is paid.
        onOpenChange(false)
        onPayInvoice({
          id: res.invoiceId,
          number: res.invoiceNumber,
          balanceDue: res.balanceDue ?? 0,
          currency: res.currency || preview?.currency || 'USD',
        })
        return
      }
      toast.success(res.message || `You are now on ${targetPlanName}.`)
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change plan')
    } finally {
      setApplying(false)
    }
  }

  const cur = preview?.currency || 'USD'
  const owes = (preview?.amountDue ?? 0) > 0
  const credited = (preview?.amountDue ?? 0) < 0
  const blocked = Boolean(preview && !preview.ok)
  const coveredByCredit = owes && preview ? Math.min(preview.creditBalance, preview.amountDue) : 0

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {preview?.direction === 'downgrade' ? (
                <ArrowDownRight className="size-5 text-amber-600" aria-hidden="true" />
              ) : (
                <ArrowUpRight className="size-5 text-indigo-600" aria-hidden="true" />
              )}
              Change to {targetPlanName}
            </DialogTitle>
            <DialogDescription>
              {loading
                ? 'Working out what this costs…'
                : preview && preview.currentPlan.name
                  ? `${preview.currentPlan.name} → ${preview.targetPlan.name}. Your renewal date stays the same.`
                  : 'Review the change before it is applied.'}
            </DialogDescription>
          </DialogHeader>

          {loading && (
            <div className="flex items-center justify-center py-10 text-muted-foreground" role="status">
              <Loader2 className="me-2 size-5 animate-spin" aria-hidden="true" /> Pricing this change…
            </div>
          )}

          {loadError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm" role="alert">
              <p className="mb-1 font-medium text-destructive">Could not price this change</p>
              <p className="text-muted-foreground">{loadError}</p>
            </div>
          )}

          {preview && !loading && blocked && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm" role="alert">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
                <div>
                  {preview.blockers.length > 0 ? (
                    <>
                      <p className="mb-1 font-medium">Your account uses more than {preview.targetPlan.name} allows</p>
                      <ul className="space-y-1 text-muted-foreground">
                        {preview.blockers.map((b) => (
                          <li key={b.resource}>
                            {b.used} {b.resource} <span className="text-amber-700 dark:text-amber-500">(limit {b.limit})</span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-muted-foreground">Remove what you no longer need, then try again.</p>
                    </>
                  ) : (
                    <p>{preview.error}</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {preview && !loading && !blocked && (
            <div className="space-y-4">
              <dl className="space-y-2 rounded-lg border p-4 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Current plan</dt>
                  <dd>
                    {preview.currentPlan.name} · {formatMoney(preview.currentPlan.price, cur)}
                    {cycleSuffix(preview.currentPlan.billingCycle)}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">New plan</dt>
                  <dd className="font-medium">
                    {preview.targetPlan.name} · {formatMoney(preview.targetPlan.price, cur)}
                    {cycleSuffix(preview.targetPlan.billingCycle)}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Left in this period</dt>
                  <dd>
                    {preview.daysRemaining} day{preview.daysRemaining === 1 ? '' : 's'}
                  </dd>
                </div>
              </dl>

              {owes && (
                <div className="rounded-lg border border-indigo-500/40 bg-indigo-500/5 p-4 text-sm">
                  <div className="flex items-start gap-2">
                    <Receipt className="mt-0.5 size-4 shrink-0 text-indigo-600" aria-hidden="true" />
                    <div>
                      <p className="font-medium">{formatMoney(preview.amountDue, cur)} for the rest of this period</p>
                      <p className="mt-0.5 text-muted-foreground">
                        Only the days left, not a full period (tax added where it applies). You switch to {preview.targetPlan.name} as
                        soon as this is paid.
                        {coveredByCredit > 0 && ` ${formatMoney(coveredByCredit, cur)} comes from your account credit first.`}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {credited && (
                <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-4 text-sm">
                  <div className="flex items-start gap-2">
                    <Wallet className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden="true" />
                    <div>
                      <p className="font-medium">{formatMoney(Math.abs(preview.amountDue), cur)} added as account credit</p>
                      <p className="mt-0.5 text-muted-foreground">
                        What you paid for the unused part of this period, less the new plan&apos;s cost for it. It comes off your next
                        invoices. The change applies immediately.
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {!owes && !credited && (
                <p className="text-sm text-muted-foreground">
                  Nothing to pay or credit for the rest of this period. The change applies immediately.
                </p>
              )}

              <p className="text-xs text-muted-foreground">
                After the switch, redeploy each website (WordPress: Apply settings) to use the new CPU and memory limits.
              </p>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={applying}>
              {blocked ? 'Close' : 'Cancel'}
            </Button>
            {preview && !loading && !blocked && (
              <Button onClick={apply} disabled={applying}>
                {applying && <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden="true" />}
                {owes ? `Continue to payment` : `Switch to ${preview.targetPlan.name}`}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </>
  )
}

/** "Upgrade" / "Downgrade" relative to the current plan. */
export function PlanDirectionBadge({ currentPrice, planPrice }: { currentPrice: number; planPrice: number }) {
  if (planPrice === currentPrice) return null
  const up = planPrice > currentPrice
  return (
    <Badge variant="outline" className={up ? 'border-indigo-500/50 text-indigo-600' : 'border-amber-500/50 text-amber-600'}>
      {up ? 'Upgrade' : 'Downgrade'}
    </Badge>
  )
}
