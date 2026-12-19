/**
 * Waafi Pay payment integration client.
 *
 * Docs: https://docs.waafipay.net/
 *
 * Used by:
 *  - #18 Multi-Payment Billing (Stripe / Waafi / Manual)
 *
 * Environment variables:
 *   WAAFI_API_URL       - base URL for the Waafi Pay API (e.g. https://api.waafipay.net)
 *   WAAFI_MERCHANT_ID   - merchant ID issued by Waafi
 *   WAAFI_API_KEY       - API key issued by Waafi
 *   WAAFI_API_USER_ID   - API user ID issued by Waafi
 *
 * When the WAAFI_* env vars are not set, runs in DEMO MODE - logs to
 * the console and returns simulated responses so the billing UI can be
 * exercised end-to-end without a real Waafi account.
 *
 * No external packages are required - uses the global `fetch` shipped
 * with Node.js 18+ and Bun.
 */
import { demoPaymentsAllowed } from '@/lib/demo-mode'

/**
 * Read a Waafi env var, treating the shipped placeholders as unset.
 *
 * The default .env ships `replace-with-...` values. Without this check they
 * count as "configured", which flips `isWaafiDemoMode()` to false and makes
 * the integration fire real API calls with a merchant ID of
 * "replace-with-your-merchant-id" instead of safely staying in demo mode.
 */
function waafiEnv(name: string): string | null {
  const v = process.env[name]
  if (!v) return null
  const t = v.trim()
  if (!t) return null
  if (/^(replace[-_ ]?with|your[-_ ]|changeme|xxx+|todo)/i.test(t)) return null
  return t
}

function getApiUrl(): string | null {
  return waafiEnv('WAAFI_API_URL')
}

function getMerchantId(): string | null {
  return waafiEnv('WAAFI_MERCHANT_ID')
}

function getApiKey(): string | null {
  return waafiEnv('WAAFI_API_KEY')
}

function getApiUserId(): string | null {
  return waafiEnv('WAAFI_API_USER_ID')
}

export function isWaafiConfigured(): boolean {
  return Boolean(
    getApiUrl() && getMerchantId() && getApiKey() && getApiUserId()
  )
}

export function isWaafiDemoMode(): boolean {
  return !isWaafiConfigured()
}

/**
 * Normalise a customer's wallet number to what Waafi expects: the full
 * international number, digits only, no "+" or leading "00"/"0".
 * A bare 9-digit Somali mobile number (6x/7x…) gets the 252 country code.
 * Returns null when it cannot be a phone number.
 */
export function normaliseWaafiPhone(input: unknown): string | null {
  if (typeof input !== 'string') return null
  let d = input.replace(/[\s\-().]/g, '')
  if (d.startsWith('+')) d = d.slice(1)
  if (!/^\d+$/.test(d)) return null
  d = d.replace(/^00/, '').replace(/^0+/, '')
  if (/^[67]\d{8}$/.test(d)) d = `252${d}`
  if (d.length < 10 || d.length > 15) return null
  return d
}

export interface ChargeWalletOptions {
  /** Payer wallet number, already normalised (normaliseWaafiPhone). */
  accountNo: string
  amount: number
  currency: string
  description: string
  /** Our reference: letters, digits, dash, underscore, dot only. */
  referenceId: string
}

export interface ChargeWalletResult {
  /**
   * completed: Waafi approved and took the money.
   * failed:    Waafi refused (declined, cancelled, wrong number, no funds…).
   * unknown:   no definitive answer (timeout, network) — the money MAY have
   *            been taken, so the payment must stay pending for a human.
   */
  status: 'completed' | 'failed' | 'unknown'
  transactionId?: string
  amount?: number
  /** Customer-safe explanation when not completed. */
  error?: string
  responseCode?: string
  responseMsg?: string
}

/** Waafi API_PURCHASE reply (fields from docs.waafipay.com/purchase-api). */
interface WaafiPurchaseResponse {
  responseCode?: string
  errorCode?: string
  responseMsg?: string
  params?: {
    state?: string
    transactionId?: string
    referenceId?: string
    txAmount?: string | number
  } | null
}

/** Pure: turn an API_PURCHASE reply into our outcome. Exported for tests. */
export function interpretWaafiPurchase(r: WaafiPurchaseResponse): ChargeWalletResult {
  const state = String(r.params?.state || '').trim().toLowerCase()
  const amountNum = Number(r.params?.txAmount)
  const base = {
    transactionId: r.params?.transactionId ? String(r.params.transactionId) : undefined,
    amount: Number.isFinite(amountNum) && r.params?.txAmount !== undefined ? amountNum : undefined,
    responseCode: r.responseCode,
    responseMsg: r.responseMsg,
  }
  // 2001 only means the REQUEST was processed; the transaction state decides.
  if (r.responseCode === '2001' && WAAFI_PAID_STATES.has(state)) {
    return { status: 'completed', ...base }
  }
  if (r.responseCode === '2001' && !state) {
    return { status: 'unknown', ...base, error: 'Waafi did not report the payment state.' }
  }
  return { status: 'failed', ...base, error: waafiCustomerMessage(r.responseMsg, state) }
}

function waafiCustomerMessage(msg: string | undefined, state: string): string {
  const m = (msg || '').toLowerCase()
  // Timeout first: "USERACTION_TIMEOUT" would otherwise read as a refusal.
  if (/timeout|timed out|expired/.test(m)) {
    return 'The payment was not approved on your phone in time. Nothing was charged; please try again.'
  }
  if (/cancel|reject|user.?action|declin/.test(m) || /cancel|declin|reject/.test(state)) {
    return 'The payment was cancelled or declined on your phone. Nothing was charged.'
  }
  if (/balance|insufficient|fund/.test(m)) {
    return 'Your wallet balance is too low for this payment.'
  }
  if (/account|subscriber|not.?found|invalid.?(phone|number|msisdn)/.test(m)) {
    return 'That wallet number could not be charged. Check the number and try again.'
  }
  if (/hppkey|apikey|credential|merchant|not.?enabled|subscription_isnot/.test(m)) {
    console.error('[waafi] merchant/credential problem from Waafi:', msg)
    return 'Waafi Pay is temporarily unavailable. Please try again later or contact support.'
  }
  return msg ? `Waafi Pay could not complete the payment (${msg}).` : 'Waafi Pay could not complete the payment.'
}

/**
 * Charge a customer's mobile wallet (Waafi API_PURCHASE).
 *
 * Synchronous: Waafi pushes an approval prompt to the customer's phone and
 * answers once they approve, refuse or let it time out — so this can take
 * up to a couple of minutes. Never throws.
 */
export async function chargeWallet(opts: ChargeWalletOptions): Promise<ChargeWalletResult> {
  if (isWaafiDemoMode()) {
    if (!demoPaymentsAllowed()) {
      return { status: 'failed', error: 'Waafi Pay is not configured on this server.' }
    }
    console.log('[waafi] DEMO MODE: chargeWallet', { ...opts, accountNo: '***' })
    return { status: 'completed', transactionId: `waafi_demo_${Date.now()}`, amount: opts.amount }
  }

  const body = {
    schemaVersion: '1.0',
    requestId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    channelName: 'WEB',
    serviceName: 'API_PURCHASE',
    serviceParams: {
      merchantUid: getMerchantId()!,
      apiUserId: getApiUserId()!,
      apiKey: getApiKey()!,
      paymentMethod: 'MWALLET_ACCOUNT',
      payerInfo: { accountNo: opts.accountNo },
      transactionInfo: {
        referenceId: opts.referenceId,
        invoiceId: opts.referenceId,
        amount: (Math.round(opts.amount * 100) / 100).toFixed(2),
        currency: opts.currency.toUpperCase(),
        description: opts.description.slice(0, 120),
      },
    },
  }

  let res: Response
  try {
    res = await fetch(asmUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      // The customer has to approve on their phone first.
      signal: AbortSignal.timeout(150_000),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[waafi] chargeWallet: no answer from Waafi:', message)
    return {
      status: 'unknown',
      error: 'We did not get an answer from Waafi in time. If money left your wallet, the payment will be confirmed by our team.',
    }
  }

  const text = await res.text().catch(() => '')
  if (!res.ok) {
    console.error(`[waafi] chargeWallet HTTP ${res.status}: ${text.slice(0, 300)}`)
    // A 4xx/5xx from the gateway itself means the request was not processed.
    return { status: 'failed', error: 'Waafi Pay is temporarily unavailable. Please try again later.' }
  }
  let parsed: WaafiPurchaseResponse
  try {
    parsed = JSON.parse(text)
  } catch {
    console.error('[waafi] chargeWallet: unreadable reply:', text.slice(0, 300))
    return { status: 'unknown', error: 'Waafi sent an unreadable answer. Our team will check the payment.' }
  }
  const out = interpretWaafiPurchase(parsed)
  if (out.status !== 'completed') {
    console.warn(
      `[waafi] chargeWallet ${opts.referenceId}: ${out.status} code=${parsed.responseCode} msg=${parsed.responseMsg} state=${parsed.params?.state ?? 'n/a'}`
    )
  }
  return out
}

/** Waafi's single endpoint: <WAAFI_API_URL>/asm (e.g. https://api.waafipay.net/asm). */
function asmUrl(): string {
  const base = getApiUrl()!.replace(/\/+$/, '')
  return base.endsWith('/asm') ? base : `${base}/asm`
}

export interface VerifyPaymentResult {
  success: boolean
  status: 'pending' | 'completed' | 'failed'
  amount?: number
  currency?: string
  error?: string
}

interface PaymentStatusResult {
  success: boolean
  status: string
  error?: string
}

/**
 * Verify/confirm a payment after Waafi calls our callback.
 *
 * Returns a normalised status of `pending`, `completed`, or `failed`.
 */
export async function verifyPayment(
  transactionId: string,
  /**
   * What we asked the customer to pay. Only used in DEMO mode, where nothing
   * was charged and the simulated verification echoes it back; live mode
   * always reports what Waafi says.
   */
  expected?: { amount: number; currency: string }
): Promise<VerifyPaymentResult> {
  // ── DEMO MODE ──────────────────────────────────────────────────
  if (isWaafiDemoMode()) {
    // Never report money as received in production when nothing could
    // have been charged.
    if (!demoPaymentsAllowed()) {
      return {
        success: false,
        status: 'failed',
        error: 'Waafi Pay is not configured on this server',
      } as VerifyPaymentResult
    }
    console.log('[waafi] DEMO MODE: verifyPayment', transactionId)
    // Simulate a successful verification for demo transactions.
    return {
      success: true,
      status: 'completed',
      amount: expected?.amount,
      currency: expected?.currency,
    }
  }

  // ── LIVE MODE ──────────────────────────────────────────────────
  // Waafi API_PURCHASE answers synchronously at checkout (chargeWallet) and
  // offers no status lookup for it, so a callback can never be verified here.
  // Report "not verifiable": callers then leave the payment pending, and an
  // admin confirms it from the Waafi merchant portal.
  console.warn("[waafi] verifyPayment(" + transactionId + "): no status lookup for API_PURCHASE")
  return {
    success: false,
    status: "pending",
    error: "Waafi payments are confirmed at checkout; check this one in the Waafi merchant portal.",
  }
}

/** Shape of a Waafi TransactionStatus reply (fields seen across API versions). */
export interface WaafiStatusResponse {
  responseCode?: string
  responseMsg?: string
  status?: string
  transactionStatus?: string
  state?: string
  amount?: number | string
  paymentAmount?: number | string
  txAmount?: number | string
  currency?: string
  paymentCurrency?: string
  params?: {
    state?: string
    status?: string
    transactionStatus?: string
    txAmount?: number | string
    amount?: number | string
    currency?: string
  }
}

const WAAFI_PAID_STATES = new Set(['approved', 'success', 'successful', 'completed', 'paid', 'settled'])
const WAAFI_FAILED_STATES =
  /\b(fail(ed|ure)?|cancel(l?ed)?|declined?|rejected|error|expired|unsuccessful|reversed)\b/

/**
 * Turn a TransactionStatus reply into our status. Pure, so it can be tested.
 *
 * ONLY the transaction's own state counts. `responseCode` '2001' and a
 * responseMsg like "RCS_SUCCESS" / "Request successfully completed" mean the
 * STATUS QUERY succeeded, not that the customer paid — treating them as paid
 * activated orders for transactions that were still pending or had failed.
 * No recognisable state → pending, so nothing is granted on a guess.
 */
export function interpretWaafiStatus(result: WaafiStatusResponse): VerifyPaymentResult {
  const p = result.params || {}
  const state = String(
    p.state || p.transactionStatus || p.status ||
      result.transactionStatus || result.state || result.status || ''
  )
    .trim()
    .toLowerCase()

  let status: VerifyPaymentResult['status'] = 'pending'
  if (WAAFI_PAID_STATES.has(state)) status = 'completed'
  else if (state && WAAFI_FAILED_STATES.test(state)) status = 'failed'

  const rawAmount = p.txAmount ?? p.amount ?? result.amount ?? result.paymentAmount ?? result.txAmount
  const amountNum = rawAmount === undefined || rawAmount === null || rawAmount === '' ? NaN : Number(rawAmount)

  return {
    success: true,
    status,
    amount: Number.isFinite(amountNum) ? amountNum : undefined,
    currency: p.currency || result.currency || result.paymentCurrency || undefined,
  }
}

/**
 * Does what Waafi verified cover what we charged? Returns null when it does,
 * otherwise the reason it does not.
 *
 *  - the verified amount must be present and at least the expected amount
 *    (a callback can no longer shrink the price by reporting less);
 *  - a reported currency must equal ours. When Waafi omits the currency it is
 *    accepted only for USD, the currency checkout sends to Waafi.
 */
export function waafiAmountMismatch(
  expected: { amount: number; currency: string },
  verified: { amount?: number; currency?: string }
): string | null {
  if (typeof verified.amount !== 'number' || !Number.isFinite(verified.amount)) {
    return 'Waafi did not report the paid amount'
  }
  const expectedCents = Math.round(expected.amount * 100)
  if (Math.round(verified.amount * 100) < expectedCents) {
    return `Waafi reported ${verified.amount} but ${expected.amount} was due`
  }
  const want = (expected.currency || '').toUpperCase()
  if (verified.currency) {
    if (verified.currency.toUpperCase() !== want) {
      return `Waafi reported currency ${verified.currency} but ${want} was due`
    }
  } else if (want !== 'USD') {
    return `Waafi did not report a currency for a ${want} payment`
  }
  return null
}

/**
 * Get the current status of a Waafi payment (lightweight poll).
 * Returns the raw status string from Waafi alongside our normalised view.
 */
export async function getPaymentStatus(
  transactionId: string
): Promise<PaymentStatusResult> {
  if (isWaafiDemoMode()) {
    console.log('[waafi] DEMO MODE: getPaymentStatus', transactionId)
    return { success: true, status: 'completed' }
  }

  try {
    const verification = await verifyPayment(transactionId)
    if (!verification.success) {
      return {
        success: false,
        status: 'unknown',
        error: verification.error,
      }
    }
    return { success: true, status: verification.status }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    console.error('[waafi] getPaymentStatus failed:', message)
    return {
      success: false,
      status: 'unknown',
      error: message,
    }
  }
}
