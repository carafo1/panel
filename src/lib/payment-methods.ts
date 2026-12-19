/**
 * Unified payment-method manager.
 *
 * Used by:
 *  - #18 Multi-Payment Billing (Stripe / Waafi / Manual)
 *
 * Responsibilities:
 *  - Manage PaymentMethodSetting rows (active/inactive, config, display).
 *  - Seed default payment methods on first use.
 *  - Provide a single `processPayment()` entry point that dispatches to
 *    the correct provider (Stripe, Waafi Pay, or Manual) based on the
 *    requested method.
 *
 * The dispatch table is the single source of truth for "how do I pay
 * with X". API routes /checkout and /billing/methods consume it.
 */
import { db } from '@/lib/db'
import { createCheckoutSession, isStripeDemoMode } from '@/lib/stripe'
import { demoPaymentsAllowed } from '@/lib/demo-mode'
import { chargeWallet, normaliseWaafiPhone, isWaafiConfigured } from '@/lib/waafi'
import { activatePayment } from '@/lib/payment-activation'
import { BILLING_EMAIL } from '@/lib/brand-config'

export interface PaymentMethod {
  method: string // "stripe", "waafi", "manual"
  displayName: string
  active: boolean
  icon: string | null
  sortOrder: number
  config: any | null
}

export interface ProcessPaymentOptions {
  method: string // "stripe", "waafi", "manual"
  planId: string
  amount: number // currency units (NOT cents) - matches plan.price / domain fee
  currency: string
  userId: string
  email: string
  successUrl: string
  cancelUrl: string
  // Optional metadata used by downstream automation & matching
  planName?: string
  purchaseType?: string // hosting | domain | both
  domainName?: string | null
  projectName?: string | null
  framework?: string | null
  subscriptionId?: string | null
  /**
   * Extra keys merged into the Payment metadata. Used to carry the
   * domainOrderId so fulfilment can find the order once the money lands,
   * whichever gateway confirms it.
   */
  extraMetadata?: Record<string, unknown>
  /** Waafi only: the customer's wallet number to charge (e.g. 252615123456). */
  payerPhone?: string | null
}

export interface ProcessPaymentResult {
  success: boolean
  redirectUrl?: string // for Stripe/Waafi (redirect to payment page)
  transactionId?: string
  sessionId?: string // Stripe checkout session id
  paymentId?: string // internal Payment row id
  status: string // "pending" | "completed" | "redirect_required"
  error?: string
}

const DEFAULT_METHODS: Array<{
  method: string
  displayName: string
  active: boolean
  icon: string
  sortOrder: number
  config: Record<string, unknown>
}> = [
  {
    method: 'stripe',
    displayName: 'Credit / Debit Card (Stripe)',
    active: true,
    icon: 'credit-card',
    sortOrder: 10,
    config: {},
  },
  {
    method: 'waafi',
    displayName: 'Waafi Pay',
    active: false, // off by default - super admin toggles on once configured
    icon: 'wallet',
    sortOrder: 20,
    config: {},
  },
  {
    method: 'manual',
    displayName: 'Manual / Bank Transfer',
    active: false, // off by default
    icon: 'banknote',
    sortOrder: 30,
    config: {
      instructions:
        `Transfer the amount to the bank account below and email proof of payment to ${BILLING_EMAIL}. Your subscription will be activated once the payment is verified.`,
      bankName: 'Bank of Example',
      accountName: 'Apsamo Technology Inc.',
      accountNumber: '0000-0000-0000',
      iban: '',
      swift: '',
      referencePrefix: 'DH-',
    },
  },
]

function safeParseConfig(raw: string | null): any | null {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function rowToMethod(row: {
  method: string
  displayName: string
  active: boolean
  icon: string | null
  sortOrder: number
  config: string | null
}): PaymentMethod {
  return {
    method: row.method,
    displayName: row.displayName,
    active: row.active,
    icon: row.icon,
    sortOrder: row.sortOrder,
    config: safeParseConfig(row.config),
  }
}

/**
 * Seed the default payment methods into the database if they don't exist.
 * Idempotent - safe to call on every request.
 */
export async function ensurePaymentMethodsSeeded(): Promise<void> {
  for (const def of DEFAULT_METHODS) {
    try {
      const existing = await db.paymentMethodSetting.findUnique({
        where: { method: def.method },
      })
      if (existing) continue
      await db.paymentMethodSetting.create({
        data: {
          method: def.method,
          displayName: def.displayName,
          active: def.active,
          icon: def.icon,
          sortOrder: def.sortOrder,
          config: JSON.stringify(def.config),
        },
      })
    } catch (error) {
      // Don't let a single failure (e.g. race condition) bubble up -
      // the worst case is the method stays unseeded and a follow-up
      // request will retry.
      console.error(
        `[payment-methods] ensurePaymentMethodsSeeded failed for ${def.method}:`,
        error instanceof Error ? error.message : error
      )
    }
  }
}

/**
 * Get all ACTIVE payment methods, sorted by sortOrder ascending.
 * Used by the public /api/billing/methods endpoint and the checkout UI.
 */
export async function getActivePaymentMethods(): Promise<PaymentMethod[]> {
  await ensurePaymentMethodsSeeded()
  const rows = await db.paymentMethodSetting.findMany({
    where: { active: true },
    orderBy: { sortOrder: 'asc' },
  })
  return rows.map(rowToMethod).filter((m) => gatewayUsable(m.method, m.config))
}

/**
 * A card or Waafi gateway without real credentials can only simulate a
 * payment. That is fine while developing; in production it handed out paid
 * plans for nothing, so there the method is treated as unavailable.
 */
function gatewayUsable(method: string, config?: unknown): boolean {
  if (demoPaymentsAllowed()) return true
  // In production, placeholder bank details are never shown to a paying
  // customer: they would send real money to "Bank of Example". (Switching the
  // method on is refused too — see togglePaymentMethod.)
  if (method === 'manual' && config !== undefined && manualConfigIsPlaceholder(config)) return false
  if (method === 'stripe') return !isStripeDemoMode()
  if (method === 'waafi') return isWaafiConfigured()
  return true
}

/**
 * Get ALL payment methods (active and inactive), sorted by sortOrder.
 * Used by the super admin /api/admin/payment-methods endpoint.
 */
export async function getAllPaymentMethods(): Promise<PaymentMethod[]> {
  await ensurePaymentMethodsSeeded()
  const rows = await db.paymentMethodSetting.findMany({
    orderBy: { sortOrder: 'asc' },
  })
  return rows.map(rowToMethod)
}

/**
 * Return a single payment method by its key, or null when not seeded yet.
 */
export async function getPaymentMethod(
  method: string
): Promise<PaymentMethod | null> {
  await ensurePaymentMethodsSeeded()
  const row = await db.paymentMethodSetting.findUnique({
    where: { method },
  })
  return row ? rowToMethod(row) : null
}

/**
 * True while the Manual / Bank Transfer config still holds the seeded example
 * details (or none at all). Activating it then would tell customers to pay
 * "Bank of Example", account 0000-0000-0000.
 */
export function manualConfigIsPlaceholder(config: unknown): boolean {
  const c = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const isPlaceholderNumber = (v: string) => /^[0\s-]+$/.test(v)

  const accounts = Array.isArray(c.accounts) ? (c.accounts as Array<Record<string, unknown>>) : []
  const realAccount = accounts.some((a) => {
    if (!a || typeof a !== 'object') return false
    const label = str(a.label)
    const number = str(a.accountNumber) || str(a.iban) || str(a.phone)
    return !!label && !/bank of example/i.test(label) && !!number && !isPlaceholderNumber(number)
  })
  if (realAccount) return false

  const bank = str(c.bankName)
  const number = str(c.accountNumber) || str(c.iban) || str(c.mobileMoney)
  if (/bank of example/i.test(bank)) return true
  if (!number || isPlaceholderNumber(number)) return true
  return false
}

export const MANUAL_PLACEHOLDER_ERROR =
  'Manual / Bank Transfer still has the example bank details ("Bank of Example"). Enter your real account details before turning it on.'

/**
 * Where a customer sends an offline payment, in the shape the Billing UI
 * renders: several accounts (banks, mobile money) or the legacy single one.
 */
export function manualPaymentDetails(config: unknown, reference: string | null) {
  const c = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>
  const str = (k: string, o: Record<string, unknown> = c) =>
    typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string) : null
  let accounts = (Array.isArray(c.accounts) ? c.accounts : [])
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
    .map((o) => ({
      label: str('label', o),
      type: str('type', o) || 'bank',
      accountName: str('accountName', o),
      accountNumber: str('accountNumber', o),
      iban: str('iban', o),
      swift: str('swift', o),
      phone: str('phone', o),
      note: str('note', o),
    }))
    .filter((a) => a.label)
  if (!accounts.length && (str('bankName') || str('accountNumber'))) {
    accounts = [
      {
        label: str('bankName') || 'Bank transfer',
        type: 'bank',
        accountName: str('accountName'),
        accountNumber: str('accountNumber'),
        iban: str('iban'),
        swift: str('swift'),
        phone: str('mobileMoney'),
        note: null,
      },
    ]
  }
  return { reference, instructions: str('instructions'), accounts }
}

/**
 * Toggle a payment method active/inactive. Super admin only.
 * Refuses to switch Manual on while it still has the example bank details.
 */
export async function togglePaymentMethod(
  method: string,
  active: boolean
): Promise<{ success: boolean; error?: string; code?: string }> {
  await ensurePaymentMethodsSeeded()
  if (active && method === 'manual') {
    const current = await getPaymentMethod('manual')
    if (current && manualConfigIsPlaceholder(current.config)) {
      return { success: false, error: MANUAL_PLACEHOLDER_ERROR, code: 'PLACEHOLDER_BANK_DETAILS' }
    }
  }
  try {
    await db.paymentMethodSetting.update({
      where: { method },
      data: { active },
    })
    return { success: true }
  } catch (error) {
    console.error(
      `[payment-methods] togglePaymentMethod failed for ${method}:`,
      error instanceof Error ? error.message : error
    )
    return { success: false }
  }
}

/**
 * Update a payment method's config (and optionally its display name/icon).
 * Super admin only. `config` is JSON-serialisable.
 */
export async function updatePaymentMethodConfig(
  method: string,
  config: any,
  extra?: { displayName?: string; icon?: string; sortOrder?: number }
): Promise<{ success: boolean }> {
  await ensurePaymentMethodsSeeded()
  try {
    await db.paymentMethodSetting.update({
      where: { method },
      data: {
        config: config != null ? JSON.stringify(config) : undefined,
        ...(extra?.displayName !== undefined
          ? { displayName: extra.displayName }
          : {}),
        ...(extra?.icon !== undefined ? { icon: extra.icon } : {}),
        ...(extra?.sortOrder !== undefined
          ? { sortOrder: extra.sortOrder }
          : {}),
      },
    })
    return { success: true }
  } catch (error) {
    console.error(
      `[payment-methods] updatePaymentMethodConfig failed for ${method}:`,
      error instanceof Error ? error.message : error
    )
    return { success: false }
  }
}

/**
 * Validate that the user requested a real, active payment method.
 * Returns the resolved PaymentMethod or null when not allowed.
 */
export async function resolveActiveMethod(
  method: string
): Promise<PaymentMethod | null> {
  if (!method || typeof method !== 'string') return null
  const m = await getPaymentMethod(method)
  if (!m || !m.active) return null
  if (!gatewayUsable(m.method, m.config)) {
    console.error(
      `[payment-methods] "${m.method}" is enabled but has no real credentials or account details — refusing it`
    )
    return null
  }
  return m
}

/**
 * Single entry point for processing a payment.
 *
 * Dispatches to the correct provider based on `method`:
 *  - "stripe": create a Stripe Checkout Session, return the redirect URL.
 *  - "waafi":  create a Waafi payment request, return the redirect URL.
 *  - "manual": create a pending Payment row + return transactionId; an
 *              admin manually confirms the payment later.
 *
 * All providers create a Payment row so we have a unified audit trail.
 */
export async function processPayment(
  opts: ProcessPaymentOptions
): Promise<ProcessPaymentResult> {
  const method = (opts.method || 'stripe').toLowerCase()

  // Validate the method is active.
  const activeMethod = await resolveActiveMethod(method)
  if (!activeMethod) {
    return {
      success: false,
      status: 'failed',
      error: `Payment method "${method}" is not available. Please choose another method.`,
    }
  }

  const metadata: Record<string, unknown> = {
    planId: opts.planId,
    planName: opts.planName || null,
    purchaseType: opts.purchaseType || 'hosting',
    domainName: opts.domainName || null,
    projectName: opts.projectName || null,
    framework: opts.framework || null,
    method,
    subscriptionId: opts.subscriptionId || null,
    ...(opts.extraMetadata || {}),
  }

  // ── STRIPE ─────────────────────────────────────────────────────
  if (method === 'stripe') {
    try {
      const session = await createCheckoutSession({
        planId: opts.planId,
        planName: opts.planName || 'Apsamo Technology Purchase',
        amount: Math.round(opts.amount * 100), // Stripe wants cents
        currency: opts.currency,
        successUrl: opts.successUrl,
        cancelUrl: opts.cancelUrl,
        userId: opts.userId,
        email: opts.email,
      })

      const payment = await db.payment.create({
        data: {
          userId: opts.userId,
          subscriptionId: opts.subscriptionId || null,
          amount: opts.amount,
          currency: opts.currency,
          status: 'pending',
          type: opts.purchaseType || 'hosting',
          method: 'stripe',
          transactionId: session.sessionId,
          stripePaymentId: session.sessionId, // matched by /api/billing/success
          metadata: JSON.stringify({
            ...metadata,
            checkoutSessionId: session.sessionId,
            redirectUrl: session.url,
          }),
        },
      })

      return {
        success: true,
        status: 'redirect_required',
        redirectUrl: session.url,
        sessionId: session.sessionId,
        transactionId: session.sessionId,
        paymentId: payment.id,
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Stripe checkout failed'
      console.error('[payment-methods] stripe processPayment failed:', message)
      return {
        success: false,
        status: 'failed',
        error: message,
      }
    }
  }

  // ── WAAFI ──────────────────────────────────────────────────────
  // API_PURCHASE: the customer approves a prompt on their phone and Waafi
  // answers once they have. Approved → activated right here through the same
  // path as every gateway. Refused → failed. No answer → left pending (the
  // money may have moved); an admin confirms it from the Waafi portal.
  if (method === 'waafi') {
    const accountNo = normaliseWaafiPhone(opts.payerPhone)
    if (!accountNo) {
      return {
        success: false,
        status: 'failed',
        error: 'Enter the mobile wallet number to pay with Waafi, e.g. 252 61 234 5678.',
      }
    }
    if (opts.currency.toUpperCase() !== 'USD') {
      return {
        success: false,
        status: 'failed',
        error: 'Waafi Pay takes USD only. Please choose another payment method for this order.',
      }
    }
    const reference = `WF-${Date.now().toString(36).toUpperCase()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`
    const maskedPhone = `${accountNo.slice(0, 5)}****${accountNo.slice(-3)}`

    let payment: { id: string }
    try {
      payment = await db.payment.create({
        data: {
          userId: opts.userId,
          subscriptionId: opts.subscriptionId || null,
          amount: opts.amount,
          currency: opts.currency,
          status: 'pending',
          type: opts.purchaseType || 'hosting',
          method: 'waafi',
          transactionId: reference,
          stripePaymentId: null,
          metadata: JSON.stringify({
            ...metadata,
            waafiReference: reference,
            waafiPayer: maskedPhone,
            waafiDemoMode: !isWaafiConfigured(),
            waafiStartedAt: new Date().toISOString(),
          }),
        },
      })
    } catch (error) {
      console.error('[payment-methods] waafi payment row failed:', error instanceof Error ? error.message : error)
      return { success: false, status: 'failed', error: 'The payment could not be started. Please try again.' }
    }

    const charge = await chargeWallet({
      accountNo,
      amount: opts.amount,
      currency: opts.currency,
      description: `${opts.planName || 'Apsamo Technology'} - ${opts.purchaseType || 'purchase'}`,
      referenceId: reference,
    })

    const waafiMeta = {
      waafiTransactionId: charge.transactionId || null,
      waafiResponseCode: charge.responseCode || null,
      waafiResponseMsg: charge.responseMsg || null,
      waafiVerifiedAmount: charge.amount ?? null,
    }

    if (charge.status === 'completed') {
      // Waafi truncates to two decimals; anything below what was due is held.
      if (
        typeof charge.amount === 'number' &&
        Math.round(charge.amount * 100) < Math.round(opts.amount * 100)
      ) {
        await mergePaymentMeta(payment.id, {
          ...waafiMeta,
          waafiVerificationMismatch: `Waafi charged ${charge.amount}, ${opts.amount} was due`,
        })
        console.error(`[payment-methods] waafi ${reference}: charged ${charge.amount} < due ${opts.amount}; held pending`)
        return {
          success: true,
          status: 'pending',
          transactionId: reference,
          paymentId: payment.id,
          error: 'Your payment was received but needs a quick check by our team before the order is activated.',
        }
      }
      const activation = await activatePayment({
        paymentId: payment.id,
        method: 'waafi',
        extraMetadata: waafiMeta,
        notifyTitle: 'Payment Successful',
        notifyMessage: `Your Waafi Pay payment of ${opts.currency.toUpperCase()} ${opts.amount.toFixed(2)} has been confirmed.`,
      })
      if (!activation.success) {
        console.error(`[payment-methods] waafi ${reference} paid but activation failed:`, activation.error)
      }
      return {
        success: true,
        status: 'completed',
        transactionId: reference,
        paymentId: payment.id,
      }
    }

    if (charge.status === 'failed') {
      await db.payment
        .updateMany({ where: { id: payment.id, status: 'pending' }, data: { status: 'failed' } })
        .catch(() => {})
      await mergePaymentMeta(payment.id, waafiMeta)
      return {
        success: false,
        status: 'failed',
        paymentId: payment.id,
        error: charge.error || 'Waafi Pay could not complete the payment.',
      }
    }

    // unknown: stays pending for an admin; never activated on a guess.
    await mergePaymentMeta(payment.id, { ...waafiMeta, waafiOutcomeUnknown: true })
    return {
      success: true,
      status: 'pending',
      transactionId: reference,
      paymentId: payment.id,
      error: charge.error,
    }
  }

  // ── MANUAL ─────────────────────────────────────────────────────
  if (method === 'manual') {
    try {
      const reference = `MAN-${opts.planId.slice(-6).toUpperCase()}-${Date.now()
        .toString(36)
        .toUpperCase()}`
      const methodConfig = activeMethod.config || {}

      const payment = await db.payment.create({
        data: {
          userId: opts.userId,
          subscriptionId: opts.subscriptionId || null,
          amount: opts.amount,
          currency: opts.currency,
          status: 'pending',
          type: opts.purchaseType || 'hosting',
          method: 'manual',
          transactionId: reference,
          metadata: JSON.stringify({
            ...metadata,
            manualReference: reference,
            instructions: methodConfig.instructions || null,
            bankDetails: {
              bankName: methodConfig.bankName || null,
              accountName: methodConfig.accountName || null,
              accountNumber: methodConfig.accountNumber || null,
              iban: methodConfig.iban || null,
              swift: methodConfig.swift || null,
            },
            // Admin will set confirmed: true + confirmedBy + confirmedAt
            // when manually approving the payment.
            adminConfirmed: false,
          }),
        },
      })

      return {
        success: true,
        status: 'pending',
        transactionId: reference,
        paymentId: payment.id,
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Manual payment setup failed'
      console.error('[payment-methods] manual processPayment failed:', message)
      return {
        success: false,
        status: 'failed',
        error: message,
      }
    }
  }

  // Unknown method.
  return {
    success: false,
    status: 'failed',
    error: `Unsupported payment method: ${method}`,
  }
}

/** Merge keys into a Payment's metadata JSON (best effort, never throws). */
async function mergePaymentMeta(paymentId: string, extra: Record<string, unknown>): Promise<void> {
  try {
    const row = await db.payment.findUnique({ where: { id: paymentId }, select: { metadata: true } })
    let meta: Record<string, unknown> = {}
    try {
      meta = row?.metadata ? JSON.parse(row.metadata) : {}
    } catch {
      meta = {}
    }
    await db.payment.update({
      where: { id: paymentId },
      data: { metadata: JSON.stringify({ ...meta, ...extra }) },
    })
  } catch (error) {
    console.error(
      '[payment-methods] could not update payment metadata',
      paymentId,
      error instanceof Error ? error.message : error
    )
  }
}
