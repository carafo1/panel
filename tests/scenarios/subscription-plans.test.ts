/**
 * One live subscription per product, and plan changes that move money
 * correctly. Regression guards for:
 *
 *   - "Select Plan" starting a SECOND subscription (a customer paid for
 *     Starter and Professional at once);
 *   - upgrades applied before they were paid, downgrade credit for money that
 *     was never received, hidden/other-currency plans, past-due subscriptions;
 *   - the admin incident: "change plan" on a CANCELLED duplicate revived it as
 *     active with an expired period, ready for the sweep to renew and charge.
 */
import { setDefaultTimeout, describe, it, expect, beforeAll } from 'bun:test'
setDefaultTimeout(30_000) // password hashing and rate-limit loops are slow on CI; 5 s default is too tight
import { db } from '@/lib/db'
import { changePlan, previewPlanChange, applyPaidPlanChange } from '@/lib/plan-change'
import { markInvoicePaid, createSubscriptionInvoice } from '@/lib/invoices'
import { adjustCredit } from '@/lib/credit'
import { activatePayment } from '@/lib/payment-activation'
import { renewSubscription } from '@/lib/renewals'
import { findDuplicateSubscriptions } from '@/lib/subscription-rules'
import { ensurePaymentMethodsSeeded, togglePaymentMethod } from '@/lib/payment-methods'
import { POST as checkoutPOST } from '@/app/api/billing/checkout/route'
import { GET as subscriptionGET, POST as subscriptionPOST } from '@/app/api/billing/subscription/route'
import { PATCH as adminSubsPATCH } from '@/app/api/admin/subscriptions/route'
import { POST as payInvoicePOST } from '@/app/api/invoices/[id]/pay/route'
import { makeUser, makePlan, authed, DAY, params } from './helpers'

async function verifiedUser(tag: string) {
  const u = await makeUser(tag)
  await db.user.update({ where: { id: u.id }, data: { emailVerified: true } })
  return u
}

/** An active subscription half-way through a 30-day period, optionally paid for. */
async function activeSub(userId: string, planId: string, opts: { paid?: number; status?: string } = {}) {
  const now = Date.now()
  const start = new Date(now - 15 * DAY)
  const end = new Date(now + 15 * DAY)
  const sub = await db.subscription.create({
    data: { userId, planId, status: opts.status ?? 'active', currentPeriodStart: start, currentPeriodEnd: end },
  })
  if (opts.paid) {
    const inv = await createSubscriptionInvoice({
      userId, subscriptionId: sub.id, planId, amount: opts.paid, skipTax: true, notify: false,
      periodStart: start, periodEnd: end,
    })
    await db.invoice.update({ where: { id: inv.id }, data: { status: 'paid', amountPaid: inv.total, paidAt: new Date() } })
  }
  return sub
}

beforeAll(async () => {
  await ensurePaymentMethodsSeeded()
  await db.paymentMethodSetting.update({ where: { method: 'manual' }, data: { active: true } })
})

describe('one live subscription per product', () => {
  it('checkout refuses a second hosting plan and points to plan change', async () => {
    const user = await verifiedUser('dup-checkout')
    const starter = await makePlan({ price: 4.99 })
    const pro = await makePlan({ price: 8.99 })
    await activeSub(user.id, starter.id, { paid: 4.99 })

    const res = await checkoutPOST(authed(user.token, '/api/billing/checkout', {
      method: 'POST', body: JSON.stringify({ planId: pro.id, type: 'hosting', method: 'manual', projectName: 'x' }),
    }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('PLAN_CHANGE_REQUIRED')
    expect(await db.subscription.count({ where: { userId: user.id } })).toBe(1)
    expect(await db.payment.count({ where: { userId: user.id } })).toBe(0)
  })

  it('checkout refuses a second unpaid order for a different hosting plan', async () => {
    const user = await verifiedUser('dup-order')
    const a = await makePlan()
    const b = await makePlan({ price: 20 })
    const first = await checkoutPOST(authed(user.token, '/api/billing/checkout', {
      method: 'POST', body: JSON.stringify({ planId: a.id, type: 'hosting', method: 'manual', projectName: 'x' }),
    }))
    expect(first.status).toBe(201)
    const second = await checkoutPOST(authed(user.token, '/api/billing/checkout', {
      method: 'POST', body: JSON.stringify({ planId: b.id, type: 'hosting', method: 'manual', projectName: 'x' }),
    }))
    expect(second.status).toBe(409)
    expect((await second.json()).code).toBe('PENDING_ORDER')
  })

  it('checkout no longer stamps a fake sub_sim_ Stripe id', async () => {
    const user = await verifiedUser('no-sim')
    const plan = await makePlan()
    const res = await checkoutPOST(authed(user.token, '/api/billing/checkout', {
      method: 'POST', body: JSON.stringify({ planId: plan.id, type: 'hosting', method: 'manual', projectName: 'x' }),
    }))
    expect(res.status).toBe(201)
    const sub = await db.subscription.findFirstOrThrow({ where: { userId: user.id } })
    expect(sub.stripeSubId).toBeNull()
  })

  it('reports duplicates (read-only) and recommends keeping the higher plan', async () => {
    const user = await makeUser('dup-report')
    const starter = await makePlan({ price: 4.99 })
    const pro = await makePlan({ price: 8.99 })
    const s1 = await activeSub(user.id, starter.id, { paid: 4.99 })
    const s2 = await activeSub(user.id, pro.id, { paid: 8.99 })
    const groups = await findDuplicateSubscriptions()
    const mine = groups.find((g) => g.userId === user.id)
    expect(mine).toBeTruthy()
    expect(mine!.subscriptions.find((s) => s.id === s2.id)!.recommendation).toBe('keep')
    expect(mine!.subscriptions.find((s) => s.id === s1.id)!.recommendation).toBe('cancel')
    // Nothing was changed.
    expect((await db.subscription.findUniqueOrThrow({ where: { id: s1.id } })).status).toBe('active')
  })
})

describe('customer plan change money rules', () => {
  it('an upgrade is applied only once its invoice is paid', async () => {
    const user = await makeUser('upgrade-paid')
    const a = await makePlan({ price: 5 })
    const b = await makePlan({ price: 10 })
    const sub = await activeSub(user.id, a.id, { paid: 5 })

    const res = await changePlan(user.id, b.id)
    expect(res.ok).toBe(true)
    expect(res.state).toBe('awaiting_payment')
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: res.invoiceId! } })
    expect(inv.type).toBe('plan_change')
    expect(inv.dueDate).toBeNull() // never drives suspension
    expect(inv.total).toBeGreaterThan(2)
    expect(inv.total).toBeLessThan(3)
    expect((await db.subscription.findUniqueOrThrow({ where: { id: sub.id } })).planId).toBe(a.id)

    await markInvoicePaid(inv.id, { gateway: 'manual', amount: inv.total })
    const after = await db.subscription.findUniqueOrThrow({ where: { id: sub.id } })
    expect(after.planId).toBe(b.id)
    expect(after.status).toBe('active')
    // Idempotent.
    expect((await applyPaidPlanChange(inv.id)).applied).toBe(true)
  })

  it('wallet credit that covers the upgrade switches at once', async () => {
    const user = await makeUser('upgrade-credit')
    const a = await makePlan({ price: 5 })
    const b = await makePlan({ price: 10 })
    const sub = await activeSub(user.id, a.id, { paid: 5 })
    await adjustCredit({ userId: user.id, amount: 50, type: 'adjustment', notify: false })
    const res = await changePlan(user.id, b.id)
    expect(res.state).toBe('applied')
    expect((await db.subscription.findUniqueOrThrow({ where: { id: sub.id } })).planId).toBe(b.id)
  })

  it('downgrade credit is based on what was actually paid', async () => {
    const paidUser = await makeUser('down-paid')
    const big = await makePlan({ price: 10 })
    const small = await makePlan({ price: 5 })
    await activeSub(paidUser.id, big.id, { paid: 10 })
    const res = await changePlan(paidUser.id, small.id)
    expect(res.state).toBe('applied')
    const bal = (await db.user.findUniqueOrThrow({ where: { id: paidUser.id } })).creditBalance
    expect(bal).toBeGreaterThan(2.3)
    expect(bal).toBeLessThan(2.7) // (10 - 5) * ~0.5

    const freeUser = await makeUser('down-free')
    await activeSub(freeUser.id, big.id) // no paid invoice for the period
    const res2 = await changePlan(freeUser.id, small.id)
    expect(res2.state).toBe('applied')
    expect((await db.user.findUniqueOrThrow({ where: { id: freeUser.id } })).creditBalance).toBe(0)
  })

  it('refuses hidden plans, other currencies, past-due subscriptions and a second open quote', async () => {
    const user = await makeUser('refusals')
    const a = await makePlan({ price: 5 })
    const hidden = await makePlan({ price: 9, hidden: true })
    const eur = await makePlan({ price: 9, currency: 'EUR' })
    const b = await makePlan({ price: 12 })
    const c = await makePlan({ price: 15 })
    const sub = await activeSub(user.id, a.id, { paid: 5 })

    expect((await previewPlanChange(user.id, hidden.id)).code).toBe('PLAN_UNAVAILABLE')
    expect((await previewPlanChange(user.id, eur.id)).code).toBe('CURRENCY_MISMATCH')

    const first = await changePlan(user.id, b.id)
    expect(first.state).toBe('awaiting_payment')
    const second = await changePlan(user.id, c.id)
    expect(second.ok).toBe(false)
    expect(second.code).toBe('PLAN_CHANGE_PENDING')

    await db.subscription.update({ where: { id: sub.id }, data: { status: 'past_due' } })
    const pd = await previewPlanChange(user.id, c.id, { subscriptionId: sub.id })
    expect(pd.ok).toBe(false)
    expect(pd.code).toBe('SUBSCRIPTION_NOT_CHANGEABLE')
  })

  it('withdrawing a part-credited upgrade returns the credit', async () => {
    const user = await makeUser('withdraw-credit')
    const a = await makePlan({ price: 5 })
    const b = await makePlan({ price: 10 })
    const sub = await activeSub(user.id, a.id, { paid: 5 })
    await adjustCredit({ userId: user.id, amount: 1, type: 'adjustment', notify: false })
    const res = await changePlan(user.id, b.id)
    expect(res.state).toBe('awaiting_payment')
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).creditBalance).toBe(0)
    const { cancelPendingPlanChange } = await import('@/lib/plan-change')
    expect((await cancelPendingPlanChange(user.id, sub.id)).ok).toBe(true)
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).creditBalance).toBe(1)
    expect((await db.invoice.findUniqueOrThrow({ where: { id: res.invoiceId! } })).status).toBe('void')
    expect((await db.subscription.findUniqueOrThrow({ where: { id: sub.id } })).planId).toBe(a.id)
  })

  it('renewal withdraws a stale upgrade quote instead of being blocked by it', async () => {
    const user = await makeUser('stale-quote')
    const a = await makePlan({ price: 5 })
    const b = await makePlan({ price: 10 })
    const sub = await activeSub(user.id, a.id, { paid: 5 })
    const res = await changePlan(user.id, b.id)
    await db.subscription.update({
      where: { id: sub.id },
      data: { currentPeriodStart: new Date(Date.now() - 31 * DAY), currentPeriodEnd: new Date(Date.now() - DAY) },
    })
    const renewed = await renewSubscription({ subscriptionId: sub.id })
    expect(renewed.success).toBe(true)
    expect((await db.invoice.findUniqueOrThrow({ where: { id: res.invoiceId! } })).status).toBe('void')
  })
})

describe('admin plan change (incident regression)', () => {
  it('refuses a cancelled subscription and never revives it', async () => {
    const admin = await makeUser('admin-cp', 'super_admin')
    const user = await makeUser('admin-cp-cust')
    const starter = await makePlan({ price: 4.99 })
    const pro = await makePlan({ price: 8.99 })
    const keep = await activeSub(user.id, pro.id, { paid: 8.99 })
    const dup = await db.subscription.create({
      data: {
        userId: user.id, planId: starter.id, status: 'cancelled', autoRenew: false,
        currentPeriodStart: new Date(Date.now() - 20 * DAY), currentPeriodEnd: new Date(Date.now() - DAY),
      },
    })

    const patch = (body: Record<string, unknown>) =>
      adminSubsPATCH(authed(admin.token, '/api/admin/subscriptions', { method: 'PATCH', body: JSON.stringify(body) }))

    const changed = await patch({ id: dup.id, action: 'change_plan', planId: pro.id })
    expect(changed.status).toBe(400)
    const still = await db.subscription.findUniqueOrThrow({ where: { id: dup.id } })
    expect(still.status).toBe('cancelled')
    expect(still.planId).toBe(starter.id)

    // Every admin action that would make it live again is refused while the
    // customer has another live hosting subscription.
    for (const action of ['activate', 'extend', 'resume']) {
      const r = await patch({ id: dup.id, action, days: 30 })
      expect(r.status).toBe(409)
    }
    expect((await db.subscription.findUniqueOrThrow({ where: { id: dup.id } })).status).toBe('cancelled')

    // The live one can change plan, and its status is untouched.
    const other = await makePlan({ price: 12.99 })
    const ok = await patch({ id: keep.id, action: 'change_plan', planId: other.id })
    expect(ok.status).toBe(200)
    const kept = await db.subscription.findUniqueOrThrow({ where: { id: keep.id } })
    expect(kept.planId).toBe(other.id)
    expect(kept.status).toBe('active')
  })
})

describe('billing API', () => {
  it('GET lists every subscription, and a pending order is never the current plan', async () => {
    const user = await makeUser('get-all')
    const hosting = await makePlan({ price: 5 })
    const email = await makePlan({ price: 2, planType: 'email' })
    const live = await activeSub(user.id, hosting.id, { paid: 5 })
    await db.subscription.create({
      data: {
        userId: user.id, planId: email.id, status: 'pending',
        currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      },
    })
    const res = await subscriptionGET(authed(user.token, '/api/billing/subscription'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.subscriptions.length).toBe(2)
    expect(body.subscription.id).toBe(live.id)
    expect(body.subscriptions[0].id).toBe(live.id) // live first
    const pending = body.subscriptions.find((s: { status: string }) => s.status === 'pending')
    expect(pending.isCurrent).toBe(false)
    expect(pending.displayStatus).toBe('awaiting_payment')
    expect(body.hasDuplicates).toBe(false)
  })

  it('GET requires a session', async () => {
    expect((await subscriptionGET(authed(null, '/api/billing/subscription'))).status).toBe(401)
  })

  it('the old POST that created unpaid subscriptions is gone', async () => {
    const res = await subscriptionPOST()
    expect(res.status).toBe(410)
  })

  it('Pay now creates a payment for that invoice; only its owner can', async () => {
    const user = await verifiedUser('pay-now')
    const stranger = await verifiedUser('pay-now-other')
    const plan = await makePlan({ price: 7 })
    const sub = await activeSub(user.id, plan.id, { paid: 7 })
    const inv = await createSubscriptionInvoice({
      userId: user.id, subscriptionId: sub.id, planId: plan.id, amount: 7, skipTax: true, notify: false,
      periodStart: new Date(Date.now() + 15 * DAY), periodEnd: new Date(Date.now() + 45 * DAY),
    })

    const denied = await payInvoicePOST(
      authed(stranger.token, `/api/invoices/${inv.id}/pay`, { method: 'POST', body: JSON.stringify({ method: 'manual' }) }),
      params({ id: inv.id })
    )
    expect(denied.status).toBe(404)

    const bad = await payInvoicePOST(
      authed(user.token, `/api/invoices/${inv.id}/pay`, { method: 'POST', body: JSON.stringify({ method: 'bitcoin' }) }),
      params({ id: inv.id })
    )
    expect(bad.status).toBe(400)

    const res = await payInvoicePOST(
      authed(user.token, `/api/invoices/${inv.id}/pay`, { method: 'POST', body: JSON.stringify({ method: 'manual' }) }),
      params({ id: inv.id })
    )
    expect(res.status).toBe(201)
    const body = await res.json()
    const payment = await db.payment.findUniqueOrThrow({ where: { id: body.paymentId } })
    expect(payment.invoiceId).toBe(inv.id)
    expect(payment.amount).toBe(7)

    expect((await activatePayment({ paymentId: payment.id })).success).toBe(true)
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe('paid')
    // Nothing was built for a renewal payment.
    expect(await db.project.count({ where: { userId: user.id } })).toBe(0)
  })

  it('refuses to switch Manual payments on with the example bank details', async () => {
    const before = await db.paymentMethodSetting.findUniqueOrThrow({ where: { method: 'manual' } })
    await db.paymentMethodSetting.update({
      where: { method: 'manual' },
      data: { active: false, config: JSON.stringify({ bankName: 'Bank of Example', accountNumber: '0000-0000-0000' }) },
    })
    try {
      const res = await togglePaymentMethod('manual', true)
      expect(res.success).toBe(false)
      expect(res.code).toBe('PLACEHOLDER_BANK_DETAILS')
      expect((await db.paymentMethodSetting.findUniqueOrThrow({ where: { method: 'manual' } })).active).toBe(false)
    } finally {
      await db.paymentMethodSetting.update({
        where: { method: 'manual' },
        data: { active: before.active, config: before.config },
      })
    }
  })
})
