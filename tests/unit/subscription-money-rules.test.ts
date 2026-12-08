/**
 * Pure money rules behind plan changes and the one-subscription-per-product
 * rule. No database: the DB-backed flows are in
 * tests/scenarios/subscription-plans.test.ts.
 */
import { describe, it, expect } from 'bun:test'
import { prorate, remainingPaidValue } from '@/lib/plan-change'
import {
  planChangeBlocker,
  productTypeOf,
  isStripeManaged,
  normaliseMailDomain,
} from '@/lib/subscription-rules'
import { manualConfigIsPlaceholder } from '@/lib/payment-methods'
import { normaliseCouponCode } from '@/lib/coupons'

const DAY = 86_400_000
const start = new Date('2026-12-01T00:00:00Z')
const end = new Date(start.getTime() + 30 * DAY)
const half = new Date(start.getTime() + 15 * DAY)

describe('prorate', () => {
  it('charges only the price difference for the days left on an upgrade', () => {
    const p = prorate({ currentPrice: 4.99, targetPrice: 8.99, periodStart: start, periodEnd: end, now: half, paidRemaining: 2.5 })
    expect(p.amountDue).toBe(2) // (8.99 - 4.99) * 0.5
    expect(p.daysRemaining).toBe(15)
  })

  it('credits a downgrade only from what was actually paid', () => {
    // Paid 8.99 for the period; half left → 4.495 unused, new plan costs 2.495 for it.
    const paid = prorate({ currentPrice: 8.99, targetPrice: 4.99, periodStart: start, periodEnd: end, now: half, paidRemaining: 4.495 })
    expect(paid.amountDue).toBe(-2)

    // A free or unpaid period earns nothing back.
    const unpaid = prorate({ currentPrice: 8.99, targetPrice: 4.99, periodStart: start, periodEnd: end, now: half, paidRemaining: 0 })
    expect(unpaid.amountDue).toBe(0)

    // A 50% coupon: half the money in, so half the remaining value; credit is
    // what that exceeds the new plan's cost by, never the list difference.
    const discounted = prorate({ currentPrice: 8.99, targetPrice: 4.99, periodStart: start, periodEnd: end, now: half, paidRemaining: 2.2475 })
    expect(discounted.amountDue).toBe(0)
  })

  it('never credits more than the list-price difference', () => {
    const p = prorate({ currentPrice: 10, targetPrice: 5, periodStart: start, periodEnd: end, now: half, paidRemaining: 100 })
    expect(p.amountDue).toBe(-2.5)
  })

  it('charges nothing once the period is over', () => {
    const p = prorate({ currentPrice: 5, targetPrice: 10, periodStart: start, periodEnd: end, now: new Date(end.getTime() + DAY), paidRemaining: 0 })
    expect(p.amountDue).toBe(0)
  })
})

describe('remainingPaidValue', () => {
  it('values each paid slice by how much of it is left', () => {
    const v = remainingPaidValue(
      [
        { net: 10, start, end },
        // an upgrade paid on day 15 for the rest of the period
        { net: 2, start: half, end },
      ],
      half
    )
    expect(v).toBe(7) // 10 * 0.5 + 2 * 1
  })

  it('ignores slices that are unpaid or already over', () => {
    expect(remainingPaidValue([{ net: 0, start, end }], half)).toBe(0)
    expect(remainingPaidValue([{ net: 10, start, end }], new Date(end.getTime() + DAY))).toBe(0)
  })
})

describe('planChangeBlocker', () => {
  const future = new Date(Date.now() + 10 * DAY)
  it('allows only a running active or trialing subscription', () => {
    expect(planChangeBlocker({ status: 'active', currentPeriodEnd: future })).toBeNull()
    expect(planChangeBlocker({ status: 'trialing', currentPeriodEnd: future })).toBeNull()
  })

  it('refuses cancelled, pending, past_due and suspended subscriptions', () => {
    for (const status of ['cancelled', 'pending', 'past_due', 'suspended', 'weird']) {
      expect(planChangeBlocker({ status, currentPeriodEnd: future })).not.toBeNull()
    }
  })

  it('refuses an expired period (the incident: a cancelled duplicate with a past end date)', () => {
    expect(planChangeBlocker({ status: 'active', currentPeriodEnd: new Date(Date.now() - DAY) })).toMatch(/period has ended/)
  })

  it('refuses a real Stripe subscription but not the old sub_sim_ placeholder', () => {
    expect(planChangeBlocker({ status: 'active', currentPeriodEnd: future, stripeSubId: 'sub_1Abc' })).toMatch(/Stripe/)
    expect(planChangeBlocker({ status: 'active', currentPeriodEnd: future, stripeSubId: 'sub_sim_123' })).toBeNull()
  })
})

describe('product slots', () => {
  it('classifies plans by type, with legacy email slugs', () => {
    expect(productTypeOf({ planType: 'hosting', slug: 'starter' })).toBe('hosting')
    expect(productTypeOf({ planType: 'email', slug: 'x' })).toBe('email')
    expect(productTypeOf({ planType: null, slug: 'business-email' })).toBe('email')
    expect(productTypeOf(null)).toBe('hosting')
  })

  it('treats only real Stripe ids as Stripe-managed', () => {
    expect(isStripeManaged(null)).toBe(false)
    expect(isStripeManaged('sub_sim_1700000000')).toBe(false)
    expect(isStripeManaged('sub_demo_1')).toBe(false)
    expect(isStripeManaged('sub_1PzQ')).toBe(true)
  })

  it('normalises mail domains', () => {
    expect(normaliseMailDomain(' HTTPS://Example.com/path ')).toBe('example.com')
  })
})

describe('manual payment placeholder', () => {
  it('flags the seeded Bank of Example details and empty configs', () => {
    expect(
      manualConfigIsPlaceholder({ bankName: 'Bank of Example', accountName: 'Apsamo', accountNumber: '0000-0000-0000' })
    ).toBe(true)
    expect(manualConfigIsPlaceholder({})).toBe(true)
    expect(manualConfigIsPlaceholder({ bankName: 'Real Bank', accountNumber: '0000-0000' })).toBe(true)
  })

  it('accepts real account details', () => {
    expect(manualConfigIsPlaceholder({ bankName: 'Salaam Bank', accountNumber: '123456789' })).toBe(false)
    expect(manualConfigIsPlaceholder({ accounts: [{ label: 'EVC Plus', phone: '+252 61 000 1111' }] })).toBe(false)
  })
})

describe('coupon codes', () => {
  it('normalises and bounds customer-typed codes', () => {
    expect(normaliseCouponCode(' launch20 ')).toBe('LAUNCH20')
    expect(normaliseCouponCode('')).toBeNull()
    expect(normaliseCouponCode("x'; DROP")).toBeNull()
    expect(normaliseCouponCode('A'.repeat(65))).toBeNull()
    expect(normaliseCouponCode(42)).toBeNull()
  })
})
