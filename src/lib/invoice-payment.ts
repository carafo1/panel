/**
 * "Pay now" for an existing invoice.
 *
 * Invoices are raised by checkout, renewals and plan changes, but a customer
 * had no way to pay one from the panel: renewals and upgrades simply sat there
 * until the sweep suspended the account. This creates a payment for exactly
 * that invoice through the same processPayment/gateway path as checkout, and
 * the shared activation (payment-activation.ts) settles it when the gateway
 * confirms — which reactivates a past-due subscription or applies a paid
 * upgrade via onInvoiceSettled.
 */
import { db } from '@/lib/db'
import { BILLING_EMAIL } from '@/lib/brand-config'
import { applyCreditToInvoice } from '@/lib/credit'
import {
  getActivePaymentMethods,
  manualPaymentDetails,
  processPayment,
  resolveActiveMethod,
} from '@/lib/payment-methods'

const OPEN = ['unpaid', 'partially_paid']
const round2 = (n: number) => Math.round(n * 100) / 100

export interface PayInvoiceResult {
  ok: boolean
  status: number
  error?: string
  code?: string
  /** 'paid' (credit covered it) | 'redirect_required' | 'pending' (manual) */
  state?: 'paid' | 'redirect_required' | 'pending'
  method?: string
  redirectUrl?: string | null
  paymentId?: string
  reference?: string | null
  amount?: number
  currency?: string
  invoiceNumber?: string
  paymentDetails?: ReturnType<typeof manualPaymentDetails>
  message?: string
}

export function balanceDue(inv: { total: number; creditApplied: number | null; amountPaid: number | null }): number {
  return round2(Math.max(0, inv.total - (inv.creditApplied || 0) - (inv.amountPaid || 0)))
}

function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export async function payInvoice(opts: {
  userId: string
  email: string
  invoiceId: string
  method: string
  /** Waafi: the wallet number to charge. */
  payerPhone?: string | null
}): Promise<PayInvoiceResult> {
  const invoice = await db.invoice.findUnique({
    where: { id: opts.invoiceId },
    include: { subscription: { select: { id: true, status: true, planId: true } } },
  })
  // Same answer for "not yours" and "does not exist": no probing other ids.
  if (!invoice || invoice.userId !== opts.userId) {
    return { ok: false, status: 404, error: 'Invoice not found', code: 'NOT_FOUND' }
  }
  if (!OPEN.includes(invoice.status)) {
    return { ok: false, status: 409, error: `Invoice ${invoice.number} is ${invoice.status}; there is nothing to pay.`, code: 'NOT_PAYABLE' }
  }
  // Domain orders are fulfilled by their own checkout, which holds the
  // registrant details and the registrar safeguards.
  if (invoice.orderId) {
    return {
      ok: false,
      status: 409,
      error: 'This invoice belongs to a domain order. Pay it from the Domains page.',
      code: 'DOMAIN_ORDER',
    }
  }
  const due = balanceDue(invoice)
  if (due <= 0) {
    return { ok: false, status: 409, error: 'Nothing is left to pay on this invoice.', code: 'NOTHING_DUE' }
  }

  const method = (opts.method || '').toLowerCase()
  const currency = (invoice.currency || 'USD').toUpperCase()

  // ── Wallet credit ──────────────────────────────────────────────
  if (method === 'credit') {
    const res = await applyCreditToInvoice({ invoiceId: invoice.id })
    if (!res.success) return { ok: false, status: 409, error: res.error || 'Could not apply credit', code: 'CREDIT_FAILED' }
    if (!res.applied) {
      return { ok: false, status: 409, error: 'You have no account credit to apply.', code: 'NO_CREDIT' }
    }
    const fresh = await db.invoice.findUnique({ where: { id: invoice.id } })
    const left = fresh ? balanceDue(fresh) : 0
    return {
      ok: true,
      status: 200,
      state: fresh?.status === 'paid' ? 'paid' : 'pending',
      method: 'credit',
      amount: res.applied,
      currency,
      invoiceNumber: invoice.number,
      message:
        fresh?.status === 'paid'
          ? `${currency} ${res.applied.toFixed(2)} of credit paid invoice ${invoice.number}.`
          : `${currency} ${res.applied.toFixed(2)} of credit applied. ${currency} ${left.toFixed(2)} is still due.`,
    }
  }

  const active = await resolveActiveMethod(method)
  if (!active) {
    const any = await getActivePaymentMethods().catch(() => [])
    return any.length
      ? { ok: false, status: 400, error: 'That payment method is not available. Choose another.', code: 'METHOD_UNAVAILABLE' }
      : {
          ok: false,
          status: 503,
          error: `Online payment is not available at the moment. Email ${BILLING_EMAIL} with invoice ${invoice.number} and we will help you pay it.`,
          code: 'NO_GATEWAY',
        }
  }

  // A second click must not open a second gateway session for the same bill.
  const recent = await db.payment.findMany({
    where: {
      userId: opts.userId,
      invoiceId: invoice.id,
      method,
      status: 'pending',
      createdAt: { gte: new Date(Date.now() - 30 * 60 * 1000) },
    },
    orderBy: { createdAt: 'desc' },
    take: 1,
  })
  const reuse = recent[0]
  if (reuse && Math.abs(reuse.amount - due) < 0.005) {
    const m = parseMeta(reuse.metadata)
    const redirectUrl = typeof m.redirectUrl === 'string' ? m.redirectUrl : null
    if (method === 'manual' || redirectUrl) {
      return {
        ok: true,
        status: 200,
        state: method === 'manual' ? 'pending' : 'redirect_required',
        method,
        redirectUrl,
        paymentId: reuse.id,
        reference: reuse.transactionId,
        amount: reuse.amount,
        currency,
        invoiceNumber: invoice.number,
        paymentDetails: method === 'manual' ? manualPaymentDetails(active.config, reuse.transactionId) : undefined,
      }
    }
  }

  // What the payment provisions once confirmed. Paying the open checkout
  // invoice of an unpaid order activates that order (email needs its domain
  // for the mail server). Deliberately NOT the website domain or project from
  // the original order: if both the old and this payment were confirmed, that
  // would build the website twice. Everything else (renewal, upgrade) has
  // nothing to build: "hosting" without a site is a no-op in provisioning.
  let purchaseType = 'hosting'
  let domainName: string | null = null
  if (invoice.subscription?.status === 'pending') {
    const original = await db.payment.findFirst({
      where: { subscriptionId: invoice.subscription.id },
      orderBy: { createdAt: 'asc' },
      select: { metadata: true, type: true },
    })
    const m = parseMeta(original?.metadata)
    const t = typeof m.purchaseType === 'string' ? m.purchaseType : original?.type
    if (t === 'email' && typeof m.domainName === 'string') {
      purchaseType = 'email'
      domainName = m.domainName
    }
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
  const result = await processPayment({
    method,
    planId: invoice.planId || invoice.subscription?.planId || 'invoice',
    planName: `Invoice ${invoice.number}`,
    amount: due,
    currency: currency.toLowerCase(),
    userId: opts.userId,
    email: opts.email,
    successUrl: `${appUrl}/api/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${appUrl}/?tab=billing&payment=cancelled`,
    purchaseType,
    domainName,
    subscriptionId: invoice.subscriptionId,
    extraMetadata: { invoiceId: invoice.id, invoicePayment: true, invoiceNumber: invoice.number },
    payerPhone: opts.payerPhone ?? null,
  })
  if (!result.success || !result.paymentId) {
    // A refused wallet charge (cancelled on the phone, wrong number) is the
    // customer's to retry, not a gateway outage.
    const declined = method === 'waafi' && !!result.paymentId
    return {
      ok: false,
      status: declined ? 402 : method === 'waafi' && !result.paymentId ? 400 : 502,
      error: result.error || 'The payment could not be started. Please try again.',
      code: declined ? 'PAYMENT_DECLINED' : 'GATEWAY_ERROR',
    }
  }
  // The explicit link activation settles (findInvoiceForPayment).
  await db.payment.update({ where: { id: result.paymentId }, data: { invoiceId: invoice.id } })

  return {
    ok: true,
    status: 201,
    state:
      result.status === 'redirect_required'
        ? 'redirect_required'
        : result.status === 'completed'
          ? 'paid'
          : 'pending',
    method,
    redirectUrl: result.redirectUrl ?? null,
    paymentId: result.paymentId,
    reference: result.transactionId ?? null,
    amount: due,
    currency,
    invoiceNumber: invoice.number,
    paymentDetails: method === 'manual' ? manualPaymentDetails(active.config, result.transactionId ?? null) : undefined,
    message:
      result.status === 'completed'
        ? `Paid ${currency} ${due.toFixed(2)} with ${active.displayName}. Invoice ${invoice.number} is settled.`
        : method === 'waafi'
          ? result.error || `Your ${active.displayName} payment is being checked by our team. Reference ${result.transactionId}.`
          : result.status === 'redirect_required'
        ? `Redirecting to ${active.displayName}…`
        : `Transfer ${currency} ${due.toFixed(2)} quoting reference ${result.transactionId}. The invoice is marked paid once the transfer is confirmed.`,
  }
}
