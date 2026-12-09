/**
 * Admin / super-admin security and money rules, end to end against a real
 * (throwaway) database: who may call what, and that money is never created,
 * moved across currencies or double-counted by an operator action.
 */
import { setDefaultTimeout, describe, it, expect, beforeAll } from 'bun:test'
setDefaultTimeout(30_000) // password hashing and rate-limit loops are slow on CI; 5 s default is too tight
import { db } from '@/lib/db'
import { hashApiKey, issueSession, authenticateRequestFresh } from '@/lib/auth'
import { makeUser, makePlan, makeProject, authed, params, uid, DAY } from './helpers'
import * as paymentMethods from '@/app/api/admin/payment-methods/route'
import * as paymentMethod from '@/app/api/admin/payment-methods/[method]/route'
import * as adminCredit from '@/app/api/admin/credit/route'
import * as roleRoute from '@/app/api/admin/users/[userId]/role/route'
import * as usersRoute from '@/app/api/admin/users/route'
import * as subsRoute from '@/app/api/admin/subscriptions/route'
import * as invoicesRoute from '@/app/api/admin/invoices/route'
import * as plansIdRoute from '@/app/api/admin/plans/[id]/route'
import * as plansRoute from '@/app/api/admin/plans/route'
import * as impersonate from '@/app/api/admin/impersonate/route'
import * as apiKeys from '@/app/api/user/api-keys/route'
import * as domainRoute from '@/app/api/admin/domains/[id]/route'
import * as broadcastRoute from '@/app/api/admin/broadcast/route'
import * as siteContent from '@/app/api/admin/site-content/route'
import * as serverHealth from '@/app/api/cron/server-health/route'
import * as reports from '@/app/api/admin/reports/route'
import * as archiveRoute from '@/app/api/admin/backups/archive/[name]/route'
import * as dynadotRoute from '@/app/api/admin/dynadot/route'
import * as cloudflareRoute from '@/app/api/admin/cloudflare/route'
import * as emailAdmin from '@/app/api/admin/email/[serviceId]/route'
import { applyCreditToInvoice, moveCredit } from '@/lib/credit'
import { activatePayment } from '@/lib/payment-activation'
import { reactivateSubscriptionIfSettled } from '@/lib/billing-enforcement'

type U = Awaited<ReturnType<typeof makeUser>>
let superAdmin: U
let admin: U

async function invoice(userId: string, extra: Record<string, unknown> = {}) {
  return db.invoice.create({
    data: { number: uid('INV'), userId, items: '[]', subtotal: 20, total: 20, currency: 'USD', status: 'unpaid', ...extra },
  })
}

async function sub(userId: string, planId: string, extra: Record<string, unknown> = {}) {
  return db.subscription.create({
    data: {
      userId,
      planId,
      status: 'active',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      ...extra,
    },
  })
}

beforeAll(async () => {
  superAdmin = await makeUser('hard-super', 'super_admin')
  admin = await makeUser('hard-admin', 'admin')
})

// ── 1. Super-admin-only areas ───────────────────────────────────────────────
describe('super-admin only', () => {
  it('payment methods refuse a plain admin and notify every super admin of a change', async () => {
    expect((await paymentMethods.GET(authed(admin.token, '/api/admin/payment-methods'))).status).toBe(403)
    expect(
      (await paymentMethod.PATCH(
        authed(admin.token, '/api/admin/payment-methods/manual', { method: 'PATCH', body: JSON.stringify({ active: false }) }),
        params({ method: 'manual' })
      )).status
    ).toBe(403)

    expect((await paymentMethods.GET(authed(superAdmin.token, '/api/admin/payment-methods'))).status).toBe(200)
    const other = await makeUser('hard-super2', 'super_admin')
    const res = await paymentMethods.PATCH(
      authed(superAdmin.token, '/api/admin/payment-methods', {
        method: 'PATCH',
        body: JSON.stringify({ method: 'manual', config: { instructions: 'Pay to account 123' } }),
      })
    )
    expect(res.status).toBe(200)
    const notes = await db.notification.findMany({ where: { userId: { in: [superAdmin.id, other.id] }, title: 'Payment method changed' } })
    expect(notes.length).toBe(2)
  })

  it('registrar and CDN keys, and full backup downloads, need a super admin', async () => {
    const put = (r: { PUT: (req: Request) => Promise<Response> }, path: string) =>
      r.PUT(authed(admin.token, path, { method: 'PUT', body: JSON.stringify({ apiKey: 'x'.repeat(30), token: 'y'.repeat(30) }) }))
    expect((await put(dynadotRoute, '/api/admin/dynadot')).status).toBe(403)
    expect((await put(cloudflareRoute, '/api/admin/cloudflare')).status).toBe(403)
    expect((await dynadotRoute.DELETE(authed(admin.token, '/api/admin/dynadot', { method: 'DELETE' }))).status).toBe(403)
    expect((await cloudflareRoute.DELETE(authed(admin.token, '/api/admin/cloudflare', { method: 'DELETE' }))).status).toBe(403)
    const dl = await archiveRoute.GET(
      authed(admin.token, '/api/admin/backups/archive/apsamo-backup-1.tar.gz'),
      params({ name: 'apsamo-backup-1.tar.gz' })
    )
    expect(dl.status).toBe(403)
  })

  it('only a super admin may suspend or close an operator account', async () => {
    const otherAdmin = await makeUser('hard-admin2', 'admin')
    const byAdmin = await usersRoute.PATCH(
      authed(admin.token, '/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: otherAdmin.id, status: 'suspended' }) })
    )
    expect(byAdmin.status).toBe(403)
    expect((await db.user.findUnique({ where: { id: otherAdmin.id } }))?.status).toBe('active')

    const bySuper = await usersRoute.PATCH(
      authed(superAdmin.token, '/api/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: otherAdmin.id, status: 'suspended' }) })
    )
    expect(bySuper.status).toBe(200)
  })
})

// ── 2. API keys never reach admin routes ────────────────────────────────────
describe('API keys and admin routes', () => {
  it('refuses an admin API key on admin routes, keeps customer keys working, and revokes keys on a role change', async () => {
    const owner = await makeUser('hard-keyed-admin', 'super_admin')
    const raw = `dh_${uid('key').replace(/-/g, '')}${'a'.repeat(20)}`
    await db.apiKey.create({ data: { userId: owner.id, name: 'ci', key: hashApiKey(raw), prefix: raw.slice(0, 8) } })

    const viaKey = await adminCredit.GET(new Request('http://localhost/api/admin/credit', { headers: { 'x-api-key': raw } }))
    expect(viaKey.status).toBe(403)
    const viaSession = await adminCredit.GET(authed(owner.token, '/api/admin/credit'))
    expect(viaSession.status).toBe(200)

    // A customer's key still works on customer routes.
    const customer = await makeUser('hard-keyed-customer')
    const craw = `dh_${uid('ckey').replace(/-/g, '')}${'b'.repeat(20)}`
    await db.apiKey.create({ data: { userId: customer.id, name: 'cli', key: hashApiKey(craw), prefix: craw.slice(0, 8) } })
    const viaCustomerKey = await authenticateRequestFresh(
      new Request('http://localhost/api/projects', { headers: { 'x-api-key': craw } })
    )
    expect(viaCustomerKey?.userId).toBe(customer.id)
    expect(viaCustomerKey?.viaApiKey).toBe(true)
    // An operator's key authenticates only as a plain user (no admin bypass).
    const adminKeyAuth = await authenticateRequestFresh(
      new Request('http://localhost/api/projects', { headers: { 'x-api-key': raw } })
    )
    expect(adminKeyAuth?.role).toBe('user')

    // Role change → keys revoked.
    const res = await roleRoute.PATCH(
      authed(superAdmin.token, `/api/admin/users/${owner.id}/role`, { method: 'PATCH', body: JSON.stringify({ role: 'admin', reason: 'Joining the operator team' }) }),
      params({ userId: owner.id })
    )
    expect(res.status).toBe(200)
    expect(await db.apiKey.count({ where: { userId: owner.id } })).toBe(0)
  })
})

// ── 3 + 4. Subscription change_cycle and transfer ───────────────────────────
describe('subscription admin actions', () => {
  const patch = (body: Record<string, unknown>) =>
    subsRoute.PATCH(authed(admin.token, '/api/admin/subscriptions', { method: 'PATCH', body: JSON.stringify(body) }))

  it('no longer changes the billing cycle for free', async () => {
    const u = await makeUser('hard-cycle')
    const plan = await makePlan()
    const s = await sub(u.id, plan.id)
    const res = await patch({ id: s.id, action: 'change_cycle', billingCycle: 'annual' })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('USE_CHANGE_PLAN')
    const after = await db.subscription.findUnique({ where: { id: s.id } })
    expect(after?.currentPeriodEnd.getTime()).toBe(s.currentPeriodEnd.getTime())
  })

  it('transfers only an active, unused subscription to someone without one, with a reason', async () => {
    const from = await makeUser('hard-from')
    const to = await makeUser('hard-to')
    const plan = await makePlan()
    const s = await sub(from.id, plan.id)

    expect((await patch({ id: s.id, action: 'transfer', newUserId: to.id })).status).toBe(400) // no reason

    // The old owner still has a website on it.
    const site = await makeProject(from.id)
    expect((await patch({ id: s.id, action: 'transfer', newUserId: to.id, reason: 'Company sold' })).status).toBe(409)
    await db.project.delete({ where: { id: site.id } })

    // The new owner already holds the hosting slot.
    const theirs = await sub(to.id, plan.id)
    expect((await patch({ id: s.id, action: 'transfer', newUserId: to.id, reason: 'Company sold' })).status).toBe(409)
    await db.subscription.update({ where: { id: theirs.id }, data: { status: 'cancelled' } })

    const ok = await patch({ id: s.id, action: 'transfer', newUserId: to.id, reason: 'Company sold' })
    expect(ok.status).toBe(200)
    expect((await db.subscription.findUnique({ where: { id: s.id } }))?.userId).toBe(to.id)
    expect(await db.notification.count({ where: { userId: from.id, title: 'Subscription transferred' } })).toBe(1)
    expect(await db.notification.count({ where: { userId: to.id, title: 'Subscription transferred to you' } })).toBe(1)
    const log = await db.auditLog.findFirst({ where: { action: 'subscription.transfer', resourceId: s.id } })
    expect(JSON.parse(log!.metadata).reason).toBe('Company sold')

    // A cancelled subscription is not transferable.
    const dead = await sub(from.id, plan.id, { status: 'cancelled' })
    expect((await patch({ id: dead.id, action: 'transfer', newUserId: (await makeUser('hard-to2')).id, reason: 'x y z' })).status).toBe(409)
  })
})

// ── 5. Invoices and wallet credit ───────────────────────────────────────────
describe('invoice status changes', () => {
  const patch = (body: Record<string, unknown>) =>
    invoicesRoute.PATCH(authed(admin.token, '/api/admin/invoices', { method: 'PATCH', body: JSON.stringify(body) }))

  it('mark_paid needs a note and an owed invoice; mark_unpaid refuses money received', async () => {
    const u = await makeUser('hard-inv')
    const open = await invoice(u.id)
    expect((await patch({ id: open.id, action: 'mark_paid' })).status).toBe(400)
    const voided = await invoice(u.id, { status: 'void' })
    expect((await patch({ id: voided.id, action: 'mark_paid', note: 'Bank ref 1' })).status).toBe(409)
    expect((await patch({ id: open.id, action: 'mark_paid', note: 'Bank ref 42' })).status).toBe(200)
    const paid = await db.invoice.findUnique({ where: { id: open.id } })
    expect(paid?.status).toBe('paid')
    expect((await patch({ id: open.id, action: 'mark_unpaid' })).status).toBe(409)
    expect((await db.invoice.findUnique({ where: { id: open.id } }))?.status).toBe('paid')
  })

  it('never spends wallet credit on a void or refunded invoice', async () => {
    const u = await makeUser('hard-void')
    await moveCredit({ userId: u.id, amount: 50, type: 'topup', currency: 'USD' })
    for (const status of ['void', 'refunded']) {
      const inv = await invoice(u.id, { status })
      const r = await applyCreditToInvoice({ invoiceId: inv.id })
      expect(r.success).toBe(false)
    }
    expect((await db.user.findUnique({ where: { id: u.id } }))?.creditBalance).toBe(50)
  })
})

// ── 6. Duplicate-slot check on payment confirmation and reactivation ─────────
describe('one subscription per product, also on payment', () => {
  it('a confirmed payment for a second hosting plan goes to wallet credit and is flagged', async () => {
    const u = await makeUser('hard-dup')
    const planA = await makePlan()
    const planB = await makePlan({ price: 30 })
    await sub(u.id, planA.id) // already holds the hosting slot
    const pending = await sub(u.id, planB.id, { status: 'pending' })
    const pay = await db.payment.create({
      data: { userId: u.id, subscriptionId: pending.id, amount: 30, currency: 'usd', type: 'hosting', method: 'manual', status: 'pending' },
    })
    const r = await activatePayment({ paymentId: pay.id, method: 'manual' })
    expect(r.success).toBe(true)
    expect(r.heldForReview?.credited).toBe(true)
    expect((await db.subscription.findUnique({ where: { id: pending.id } }))?.status).toBe('pending')
    const p = await db.payment.findUnique({ where: { id: pay.id } })
    expect(p?.provisionStatus).toBe('manual_review')
    const w = await db.user.findUnique({ where: { id: u.id } })
    expect(w?.creditBalance).toBe(30)
    expect(w?.creditCurrency).toBe('USD')

    // Retried confirmation: no second credit.
    await activatePayment({ paymentId: pay.id, method: 'manual' })
    expect((await db.user.findUnique({ where: { id: u.id } }))?.creditBalance).toBe(30)
  })

  it('a suspended duplicate is not reactivated when its invoice is paid; the money becomes credit', async () => {
    const u = await makeUser('hard-dup2')
    const plan = await makePlan()
    await sub(u.id, plan.id) // the replacement they bought
    const old = await sub(u.id, plan.id, { status: 'suspended' })
    const inv = await invoice(u.id, { subscriptionId: old.id, status: 'paid', amountPaid: 20, paidAt: new Date() })
    const r = await reactivateSubscriptionIfSettled(old.id, inv.id)
    expect(r.reactivated).toBe(false)
    expect(r.heldForReview).toBe(true)
    expect((await db.subscription.findUnique({ where: { id: old.id } }))?.status).toBe('suspended')
    expect((await db.invoice.findUnique({ where: { id: inv.id } }))?.status).toBe('refunded')
    expect((await db.user.findUnique({ where: { id: u.id } }))?.creditBalance).toBe(20)
  })
})

// ── 7. Email admin ──────────────────────────────────────────────────────────
describe('email admin set-plan', () => {
  it('refuses a non-email or archived plan', async () => {
    const u = await makeUser('hard-mail')
    const emailPlan = await makePlan({ planType: 'email', emailMailboxes: 5 })
    const service = await db.emailService.create({
      data: { userId: u.id, planId: emailPlan.id, domain: `${uid('m')}.test`, status: 'active' },
    })
    const hosting = await makePlan()
    const call = (planId: string) =>
      emailAdmin.POST(
        authed(admin.token, `/api/admin/email/${service.id}`, { method: 'POST', body: JSON.stringify({ action: 'set-plan', planId }) }),
        params({ serviceId: service.id })
      )
    expect((await call(hosting.id)).status).toBe(400)
    const archived = await makePlan({ planType: 'email', archived: true })
    expect((await call(archived.id)).status).toBe(400)
  })
})

// ── 8. Plans ────────────────────────────────────────────────────────────────
describe('plan edits', () => {
  it('validates currency, refuses currency/cycle changes under live subscribers, and warns on price changes', async () => {
    const bad = await plansRoute.POST(
      authed(admin.token, '/api/admin/plans', { method: 'POST', body: JSON.stringify({ name: uid('P'), price: 5, currency: 'UDS' }) })
    )
    expect(bad.status).toBe(400)

    const plan = await makePlan()
    await sub((await makeUser('hard-plan')).id, plan.id)
    const patch = (body: Record<string, unknown>) =>
      plansIdRoute.PATCH(authed(admin.token, `/api/admin/plans/${plan.id}`, { method: 'PATCH', body: JSON.stringify(body) }), params({ id: plan.id }))
    expect((await patch({ currency: 'EUR' })).status).toBe(409)
    expect((await patch({ billingCycle: 'annual' })).status).toBe(409)
    const priced = await patch({ price: 12 })
    expect(priced.status).toBe(200)
    const body = await priced.json()
    expect(body.renewalsAffected).toBe(1)
    expect(body.warning).toContain('1 running subscription')
  })
})

// ── 9. Manual credit ────────────────────────────────────────────────────────
describe('manual credit adjustments', () => {
  const post = (body: Record<string, unknown>) =>
    adminCredit.POST(authed(admin.token, '/api/admin/credit', { method: 'POST', body: JSON.stringify(body) }))

  it('caps, requires a reason, refuses an identical repeat, and never mixes currencies', async () => {
    const u = await makeUser('hard-credit')
    expect((await post({ userId: u.id, amount: 5000, reason: 'big' })).status).toBe(400)
    expect((await post({ userId: u.id, amount: 10 })).status).toBe(400)
    expect((await post({ userId: u.id, amount: 10, reason: 'Goodwill', currency: 'EUR' })).status).toBe(200)
    expect((await post({ userId: u.id, amount: 10, reason: 'Goodwill again' })).status).toBe(409)
    // A USD move into a EUR wallet is refused.
    const usd = await post({ userId: u.id, amount: 7, reason: 'USD credit', currency: 'USD' })
    expect(usd.status).toBe(400)
    // And EUR credit never pays a USD invoice.
    const inv = await invoice(u.id)
    expect((await applyCreditToInvoice({ invoiceId: inv.id })).success).toBe(false)
    const tx = await db.creditTransaction.findFirst({ where: { userId: u.id } })
    expect(tx?.currency).toBe('EUR')
  })
})

// ── 10. Support access ──────────────────────────────────────────────────────
describe('support access', () => {
  it('needs a reason, tells the customer, attributes actions to the admin, and blocks new credentials', async () => {
    const customer = await makeUser('hard-support')
    const superToken = await issueSession({ userId: superAdmin.id, email: superAdmin.email, role: 'super_admin' })
    const start = (body: Record<string, unknown>) =>
      impersonate.POST(authed(superToken, '/api/admin/impersonate', { method: 'POST', body: JSON.stringify(body) }))
    expect((await start({ userId: customer.id })).status).toBe(400)
    const res = await start({ userId: customer.id, reason: 'Ticket 77: invoices missing' })
    expect(res.status).toBe(200)
    const { token } = await res.json()
    expect(token).toBeTruthy()

    expect(await db.notification.count({ where: { userId: customer.id, title: 'Support accessed your account' } })).toBe(1)
    const session = await db.session.findFirst({ where: { userId: customer.id, impersonatedBy: superAdmin.id } })
    expect(session?.impersonationReason).toBe('Ticket 77: invoices missing')

    const key = await apiKeys.POST(authed(token, '/api/user/api-keys', { method: 'POST', body: JSON.stringify({ name: 'sneaky' }) }))
    expect(key.status).toBe(403)
    expect((await key.json()).code).toBe('SUPPORT_ACCESS')

    const { logAudit } = await import('@/lib/audit')
    await logAudit({ userId: customer.id, action: 'test.support_action', resource: 'user', req: authed(token, '/x') })
    const row = await db.auditLog.findFirst({ where: { action: 'test.support_action', userId: customer.id } })
    expect(JSON.parse(row!.metadata).impersonatedBy).toBe(superAdmin.id)
  })
})

// ── 13. Domains ─────────────────────────────────────────────────────────────
describe('admin domain record', () => {
  it('validates status, audits it, and will not hide a live registrar-managed domain', async () => {
    const u = await makeUser('hard-dom')
    const d = await db.domain.create({ data: { userId: u.id, name: `${uid('d')}.test`, status: 'active', registrar: 'dynadot', provider: 'dynadot' } })
    const bad = await domainRoute.PATCH(
      authed(admin.token, `/api/admin/domains/${d.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'pwned' }) }),
      params({ id: d.id })
    )
    expect(bad.status).toBe(400)
    const good = await domainRoute.PATCH(
      authed(admin.token, `/api/admin/domains/${d.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'suspended' }) }),
      params({ id: d.id })
    )
    expect(good.status).toBe(200)
    expect(await db.auditLog.count({ where: { action: 'admin.domain.set_status', resourceId: d.id } })).toBe(1)
    const del = await domainRoute.DELETE(authed(admin.token, `/api/admin/domains/${d.id}`, { method: 'DELETE' }), params({ id: d.id }))
    expect(del.status).toBe(409)

    const ext = await db.domain.create({ data: { userId: u.id, name: `${uid('e')}.test`, status: 'active' } })
    const removed = await domainRoute.DELETE(authed(admin.token, `/api/admin/domains/${ext.id}`, { method: 'DELETE' }), params({ id: ext.id }))
    expect(removed.status).toBe(200)
    expect(JSON.stringify(await removed.json())).toContain('panel only')
  })
})

// ── 14. Broadcast ───────────────────────────────────────────────────────────
describe('broadcast', () => {
  it('queues once per idempotency key', async () => {
    await makeUser('hard-bc')
    const send = () =>
      broadcastRoute.POST(
        authed(admin.token, '/api/admin/broadcast', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'bc-test-key-1' },
          body: JSON.stringify({ title: 'Maintenance', message: 'Tonight 22:00', audience: 'active', confirm: true }),
        })
      )
    const first = await send()
    expect(first.status).toBe(202)
    const a = await first.json()
    const second = await send()
    const b = await second.json()
    expect(b.duplicate).toBe(true)
    expect(b.jobId).toBe(a.jobId)
    expect(await db.jobQueue.count({ where: { type: 'send_broadcast', id: a.jobId } })).toBe(1)
  })
})

// ── 15. Users list ──────────────────────────────────────────────────────────
describe('admin users list', () => {
  it('is paginated and searchable on the server', async () => {
    const tag = uid('pagesearch')
    await makeUser(tag)
    const res = await usersRoute.GET(authed(admin.token, `/api/admin/users?pageSize=1&q=${encodeURIComponent(tag)}`))
    const body = await res.json()
    expect(body.total).toBe(1)
    expect(body.users.length).toBe(1)
    const all = await (await usersRoute.GET(authed(admin.token, '/api/admin/users?pageSize=2'))).json()
    expect(all.users.length).toBeLessThanOrEqual(2)
    expect(all.total).toBeGreaterThan(2)
  })
})

// ── 16. Site content ────────────────────────────────────────────────────────
describe('site content editor', () => {
  it('refuses keys outside the schema', async () => {
    const res = await siteContent.PUT(
      authed(admin.token, '/api/admin/site-content', { method: 'PUT', body: JSON.stringify({ content: { 'Not A Key!': 'x' } }) })
    )
    expect(res.status).toBe(400)
  })
})

// ── 12 + 17. Reports and the health sweep route ─────────────────────────────
describe('reports and sweeps', () => {
  it('reports money for one currency, without double-subtracting a full refund', async () => {
    const u = await makeUser('hard-rep')
    const paid = await invoice(u.id, { currency: 'ISK', total: 100, status: 'paid', amountPaid: 80, creditApplied: 20, paidAt: new Date() })
    const refunded = await invoice(u.id, { currency: 'ISK', total: 50, status: 'refunded', amountPaid: 50, amountRefunded: 50 })
    await db.refund.create({ data: { invoiceId: refunded.id, userId: u.id, amount: 50, currency: 'ISK' } })
    void paid
    const res = await reports.GET(authed(admin.token, '/api/admin/reports?days=30&currency=ISK'))
    const body = await res.json()
    expect(body.currency).toBe('ISK')
    expect(body.financial.revenueAllTime).toBe(130)
    expect(body.financial.netRevenueAllTime).toBe(80)
  })

  it('the server health sweep refuses callers without the cron key or an admin session', async () => {
    const res = await serverHealth.POST(new Request('http://localhost/api/cron/server-health', { method: 'POST' }))
    expect(res.status).toBe(401)
    const ok = await serverHealth.POST(
      new Request('http://localhost/api/cron/server-health', { method: 'POST', headers: { 'x-cron-key': 'scenario-tests-cron-key' } })
    )
    expect(ok.status).toBe(200)
  })
})
