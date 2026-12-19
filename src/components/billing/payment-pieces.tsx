'use client'

/**
 * Payment building blocks shared by checkout, plan change and "Pay now":
 * the method picker, the bank-transfer instructions, and the dialog that pays
 * one invoice.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, Building, CreditCard, Loader2, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ContactSupportButton } from './contact-support-button'
import { formatMoney, type ManualPaymentDetails, type PaymentMethodOption } from './billing-types'

const ICONS: Record<string, React.ElementType> = {
  stripe: CreditCard,
  waafi: Wallet,
  manual: Building,
  credit: Wallet,
}

/** Active payment methods (public endpoint). */
export function usePaymentMethods(enabled: boolean) {
  const [methods, setMethods] = useState<PaymentMethodOption[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    setLoading(true)
    setError(null)
    apiFetch<{ methods: PaymentMethodOption[] }>('/billing/methods')
      .then((d) => !cancelled && setMethods(d.methods || []))
      .catch(() => !cancelled && setError('Payment methods could not be loaded. Please try again.'))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [enabled])
  return { methods, loading, error }
}

export function MethodPicker({
  methods,
  loading,
  error,
  value,
  onChange,
  extra,
  idPrefix,
}: {
  methods: PaymentMethodOption[]
  loading: boolean
  error: string | null
  value: string
  onChange: (v: string) => void
  /** Additional option, e.g. account credit. */
  extra?: PaymentMethodOption | null
  idPrefix: string
}) {
  const all = extra ? [extra, ...methods] : methods
  if (loading) {
    return (
      <div className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground" role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" /> Loading payment methods…
      </div>
    )
  }
  if (error) {
    return <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>
  }
  if (all.length === 0) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
        <AlertTriangle className="size-4 mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
        <div className="space-y-1">
          <p>Online payment is not available right now. We can still take your payment.</p>
          <ContactSupportButton />
        </div>
      </div>
    )
  }
  return (
    <RadioGroup
      value={value}
      onValueChange={onChange}
      aria-label="Payment method"
      className="grid grid-cols-1 gap-2 sm:grid-cols-2"
    >
      {all.map((m) => {
        const Icon = ICONS[m.method] || CreditCard
        const selected = value === m.method
        return (
          <Label
            key={m.method}
            htmlFor={`${idPrefix}-${m.method}`}
            className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
              selected ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-500/10' : ''
            }`}
          >
            <RadioGroupItem value={m.method} id={`${idPrefix}-${m.method}`} />
            <Icon className="size-4 text-indigo-600" aria-hidden="true" />
            <span className="text-sm font-medium leading-tight">{m.displayName}</span>
          </Label>
        )
      })}
    </RadioGroup>
  )
}

/** Loose client check; the server normalises and validates for real. */
export function isPlausibleWalletNumber(v: string): boolean {
  const d = v.replace(/[\s\-().+]/g, '')
  return /^\d{9,15}$/.test(d)
}

/**
 * Waafi Pay: the mobile wallet number to charge. Waafi sends an approval
 * prompt to that phone, so the customer must keep it at hand.
 */
export function WalletNumberField({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string
  value: string
  onChange: (v: string) => void
  disabled?: boolean
}) {
  const invalid = value.trim() !== '' && !isPlausibleWalletNumber(value)
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <Label htmlFor={id}>Mobile wallet number</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="252 61 234 5678"
        inputMode="tel"
        autoComplete="tel"
        disabled={disabled}
        aria-invalid={invalid}
        aria-describedby={`${id}-help`}
      />
      <p id={`${id}-help`} className={`text-xs ${invalid ? 'text-destructive' : 'text-muted-foreground'}`}>
        {invalid
          ? 'Enter the full number, digits only, e.g. 252612345678.'
          : 'EVC Plus, ZAAD, Sahal or WAAFI number. After you press Pay, approve the request on your phone.'}
      </p>
    </div>
  )
}

/** Shown while Waafi waits for the customer to approve on their phone. */
export function WalletWaitingNote() {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-indigo-500/40 bg-indigo-500/5 p-3 text-sm" role="status" aria-live="polite">
      <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-indigo-600" aria-hidden="true" />
      <p>Check your phone and approve the payment. Keep this window open; it can take up to two minutes.</p>
    </div>
  )
}

/** Where to send a bank transfer, and the reference to quote. */
export function ManualInstructions({ details, amount, currency }: { details?: ManualPaymentDetails | null; amount?: number; currency?: string }) {
  if (!details) return null
  const accounts = (details.accounts || []).filter((a) => a && a.label)
  return (
    <div className="space-y-3 rounded-lg border p-4 text-sm">
      {details.reference && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-muted-foreground">Reference to quote</span>
          <span className="font-mono font-medium">{details.reference}</span>
        </div>
      )}
      {typeof amount === 'number' && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-muted-foreground">Amount</span>
          <span className="font-medium">{formatMoney(amount, currency)}</span>
        </div>
      )}
      {accounts.map((acc, i) => {
        const rows: Array<[string, string | null | undefined]> = [
          ['Account holder', acc.accountName],
          ['Account number', acc.accountNumber],
          ['IBAN', acc.iban],
          ['SWIFT / BIC', acc.swift],
          ['Number', acc.phone],
          ['Details', acc.note],
        ]
        return (
          <div key={i} className="rounded-md border bg-muted/30 p-3">
            <p className="mb-1.5 font-medium">{acc.label}</p>
            <dl className="space-y-1">
              {rows
                .filter(([, v]) => v && String(v).trim())
                .map(([label, v]) => (
                  <div key={label} className="flex justify-between gap-4">
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="break-all text-end font-mono">{v}</dd>
                  </div>
                ))}
            </dl>
          </div>
        )
      })}
      {details.instructions && <p className="whitespace-pre-line border-t pt-3">{details.instructions}</p>}
    </div>
  )
}

interface PayResult {
  state?: 'paid' | 'redirect_required' | 'pending'
  redirectUrl?: string | null
  reference?: string | null
  amount?: number
  currency?: string
  paymentDetails?: ManualPaymentDetails
  message?: string
}

/** "Pay now" for one invoice: choose a method, then redirect or show transfer details. */
export function PayInvoiceDialog({
  invoice,
  creditBalance,
  open,
  onOpenChange,
  onPaid,
}: {
  invoice: { id: string; number: string; balanceDue: number; currency: string } | null
  creditBalance: number
  open: boolean
  onOpenChange: (v: boolean) => void
  onPaid: () => void
}) {
  const { methods, loading, error } = usePaymentMethods(open)
  const [method, setMethod] = useState('')
  const [walletNumber, setWalletNumber] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PayResult | null>(null)
  const needsWallet = method === 'waafi'

  const creditOption: PaymentMethodOption | null =
    creditBalance > 0 && invoice
      ? {
          method: 'credit',
          displayName: `Account credit (${formatMoney(creditBalance, invoice.currency)} available)`,
          icon: 'wallet',
          sortOrder: 0,
        }
      : null

  useEffect(() => {
    if (!open) {
      setResult(null)
      setMethod('')
      return
    }
    if (!method) {
      const first = creditOption?.method || methods[0]?.method
      if (first) setMethod(first)
    }
  }, [open, methods, method, creditOption?.method])

  if (!invoice) return null

  const pay = async () => {
    setBusy(true)
    try {
      const res = await apiFetch<PayResult>(`/invoices/${invoice.id}/pay`, {
        method: 'POST',
        body: JSON.stringify({ method, ...(needsWallet ? { payerPhone: walletNumber.trim() } : {}) }),
      })
      if (res.state === 'redirect_required' && res.redirectUrl) {
        toast.success('Taking you to the payment page…')
        window.location.href = res.redirectUrl
        return
      }
      if (res.state === 'paid') {
        toast.success(res.message || 'Invoice paid')
        onPaid()
        onOpenChange(false)
        return
      }
      setResult(res)
      onPaid()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The payment could not be started')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pay invoice {invoice.number}</DialogTitle>
          <DialogDescription>
            {formatMoney(invoice.balanceDue, invoice.currency)} due
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3">
            <p className="text-sm">{result.message}</p>
            <ManualInstructions details={result.paymentDetails} amount={result.amount} currency={result.currency} />
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <MethodPicker
              idPrefix={`pay-${invoice.id}`}
              methods={methods}
              loading={loading}
              error={error}
              value={method}
              onChange={setMethod}
              extra={creditOption}
            />
            {needsWallet && (
              <WalletNumberField id={`pay-${invoice.id}-wallet`} value={walletNumber} onChange={setWalletNumber} disabled={busy} />
            )}
            {busy && needsWallet && <WalletWaitingNote />}
            {method === 'credit' && creditBalance < invoice.balanceDue && (
              <p className="text-xs text-muted-foreground">
                Your credit covers part of this invoice; the rest stays due and can be paid another way.
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={pay} disabled={busy || !method || loading || (needsWallet && !isPlausibleWalletNumber(walletNumber))}>
                {busy && <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden="true" />}
                Pay {formatMoney(invoice.balanceDue, invoice.currency)}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
