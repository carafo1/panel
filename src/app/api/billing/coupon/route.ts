/**
 * POST /api/billing/coupon  { code, planId }
 *
 * Check a promo code for a plan before checkout and say what it takes off.
 * Read-only: nothing is redeemed here. Checkout validates the code again on
 * the server when the order is placed, so this answer is never trusted.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { authenticateRequest } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit'
import { db } from '@/lib/db'
import { normaliseCouponCode, validateCoupon } from '@/lib/coupons'

const schema = z.object({ code: z.string().max(64), planId: z.string().min(1).max(64) })

async function postHandler(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const parsed = schema.safeParse(await request.json().catch(() => ({})))
  const code = parsed.success ? normaliseCouponCode(parsed.data.code) : null
  if (!parsed.success || !code) {
    return NextResponse.json({ valid: false, reason: 'Enter a valid code' }, { status: 400 })
  }

  const plan = await db.plan.findUnique({ where: { id: parsed.data.planId } })
  if (!plan || !plan.active || plan.archived || plan.hidden) {
    return NextResponse.json({ valid: false, reason: 'Plan not found' }, { status: 404 })
  }

  const check = await validateCoupon({
    code,
    userId: user.userId,
    subtotal: plan.price,
    planId: plan.id,
    currency: plan.currency || 'USD',
  })
  if (!check.valid) return NextResponse.json({ valid: false, reason: check.reason })
  return NextResponse.json({
    valid: true,
    code: check.code,
    discount: check.discount,
    currency: (plan.currency || 'USD').toUpperCase(),
    totalAfterDiscount: Math.round((plan.price - (check.discount ?? 0)) * 100) / 100,
    recurring: !!check.recurring,
  })
}

// Codes are guessable strings: keep enumeration slow.
export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60_000 })
