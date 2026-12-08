import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { isStripeDemoMode } from '@/lib/stripe'
import { isStripeManaged } from '@/lib/subscription-rules'
import Stripe from 'stripe'

/**
 * POST /api/billing/portal
 *
 * Creates a Stripe Customer Portal session so the user can manage their
 * subscription (update card, cancel, view invoices) directly in Stripe.
 *
 * Returns: { url }
 *
 * When there is no Stripe-billed subscription it returns { url: null,
 * available: false } and a customer-facing message (never a setup hint).
 */
export async function POST(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    // Customer-facing wording only: this message is shown on the Billing page,
    // so it must never name server configuration.
    const unavailable = () =>
      NextResponse.json({
        url: null,
        available: false,
        message:
          'Your plan is managed here on the Billing page: change plan, turn auto-renew on or off, cancel, and pay invoices without leaving the panel.',
      })

    if (isStripeDemoMode()) return unavailable()

    // A subscription Stripe actually bills, with its Stripe customer.
    const subs = await db.subscription.findMany({
      where: {
        userId: decoded.userId,
        status: { in: ['active', 'past_due', 'trialing', 'suspended'] },
        stripeCustomerId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    })
    const subscription = subs.find((s) => isStripeManaged(s.stripeSubId))
    const customerId = subscription?.stripeCustomerId
    if (!customerId) return unavailable()

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
    const returnUrl = `${appUrl}/?tab=billing`

    // No apiVersion override: the SDK pins the version it was built against,
    // and hard-coding a stale one (plus casting to a type the SDK no longer
    // exports) is what broke this. Let the SDK and the account default agree.
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!)

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    })

    return NextResponse.json({
      url: session.url,
      demo: false,
    })
  } catch (error) {
    console.error('Portal session error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
