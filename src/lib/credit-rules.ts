/**
 * Rules for an administrator moving a customer's wallet balance by hand.
 *
 * A manual adjustment is money created (or destroyed) by one person's click,
 * so it is bounded: a cap per single adjustment, a written reason, and a guard
 * against the same adjustment landing twice (a double-click, a retried
 * request, a slow network). Larger amounts are split deliberately, each with
 * its own reason.
 */
import { db } from '@/lib/db'
import { parseCurrency } from '@/lib/currency'
import { rateLimit, resetRateLimit } from '@/lib/rate-limit'

/** Largest amount (either sign) one manual adjustment may move. */
export const MAX_MANUAL_CREDIT_ADJUSTMENT = 1000

/** An identical adjustment inside this window is treated as a duplicate. */
export const DUPLICATE_ADJUSTMENT_WINDOW_MS = 60_000

export type ManualAdjustmentCheck =
  | { ok: true; amount: number; reason: string; currency: string | null }
  | { ok: false; error: string }

export function validateManualCreditAdjustment(input: {
  amount: unknown
  reason: unknown
  currency?: unknown
}): ManualAdjustmentCheck {
  const amount = Math.round(Number(input.amount) * 100) / 100
  if (!Number.isFinite(amount) || amount === 0) {
    return { ok: false, error: 'Amount must be a non-zero number.' }
  }
  if (Math.abs(amount) > MAX_MANUAL_CREDIT_ADJUSTMENT) {
    return {
      ok: false,
      error: `A single adjustment is limited to ${MAX_MANUAL_CREDIT_ADJUSTMENT}. Split larger corrections, each with its own reason.`,
    }
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (reason.length < 3) {
    return { ok: false, error: 'A reason is required for a manual credit adjustment.' }
  }
  let currency: string | null = null
  if (input.currency !== undefined && input.currency !== null && input.currency !== '') {
    currency = parseCurrency(input.currency)
    if (!currency) return { ok: false, error: 'Unknown currency code.' }
  }
  return { ok: true, amount, reason: reason.slice(0, 500), currency }
}

/**
 * Claim the right to make this adjustment. Refused when the same admin made
 * the same adjustment for the same customer within the last minute, or when
 * the idempotency key was already used. The in-process lock makes two
 * concurrent identical requests impossible to both pass (the panel runs as a
 * single process); the ledger check covers a restart in between.
 *
 * Call `release()` if the adjustment then fails, so a corrected retry is not
 * blocked for a minute.
 */
export async function claimCreditAdjustment(opts: {
  adminUserId: string
  userId: string
  amount: number
  idempotencyKey?: string | null
}): Promise<{ ok: true; release: () => void } | { ok: false; error: string }> {
  const key = opts.idempotencyKey
    ? `credit-adj-idem:${opts.adminUserId}:${String(opts.idempotencyKey).slice(0, 100)}`
    : `credit-adj:${opts.adminUserId}:${opts.userId}:${opts.amount}`
  const lock = rateLimit({ key, limit: 1, windowMs: DUPLICATE_ADJUSTMENT_WINDOW_MS })
  if (!lock.success) {
    return { ok: false, error: 'This adjustment was just made. Wait a minute if you really mean to repeat it.' }
  }
  const recent = await db.creditTransaction.findFirst({
    where: {
      userId: opts.userId,
      adminUserId: opts.adminUserId,
      amount: opts.amount,
      createdAt: { gte: new Date(Date.now() - DUPLICATE_ADJUSTMENT_WINDOW_MS) },
    },
    select: { id: true },
  })
  if (recent) {
    return { ok: false, error: 'An identical adjustment was made less than a minute ago. Wait a minute if you really mean to repeat it.' }
  }
  return { ok: true, release: () => resetRateLimit(key) }
}
