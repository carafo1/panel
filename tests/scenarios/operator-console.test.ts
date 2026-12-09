/**
 * Operator console (B1): the dashboard, the customer list, Customer 360,
 * internal notes and the new account actions.
 *
 * Every endpoint: customers get 403, operators get the data, API keys are
 * refused (admin routes need a real login session).
 */
import { setDefaultTimeout, describe, it, expect, beforeAll } from 'bun:test'
setDefaultTimeout(30_000) // password hashing and rate-limit loops are slow on CI; 5 s default is too tight
import { db } from '@/lib/db'
import { hashApiKey, issueSession } from '@/lib/auth'
import { resetOperatorDashboardCache } from '@/lib/operator-dashboard'
import * as dashboard from '@/app/api/admin/dashboard/route'
import * as customers from '@/app/api/admin/customers/route'
import * as customer from '@/app/api/admin/customers/[id]/route'
import * as notes from '@/app/api/admin/customers/[id]/notes/route'
import * as actions from '@/app/api/admin/customers/[id]/actions/route'
import { makeUser, makePlan, makeProject, authed, params, uid, DAY } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let superAdmin: U
let admin: U
let otherAdmin: U
let alice: U // the customer with everything
let bob: U // a plain customer
let apiKey: string
let plan: Awaited<ReturnType<typeof makePlan>>
let domainName: string

const get = (token: string | null, url: string) => authed(token, url)
const post = (token: string | null, url: string, body: unknown) => authed(token, url, { method: 'POST', body: JSON.stringify(body) })

beforeAll(async () => {
  superAdmin = await makeUser('oc-super', 'super_admin')
  admin = await makeUser('oc-admin', 'admin')
  otherAdmin = await makeUser('oc-admin2', 'admin')
  alice = await makeUser('oc-alice')
  bob = await makeUser('oc-bob')

  apiKey = `dh_${uid('ockey').replace(/-/g, '')}${'c'.repeat(20)}`
  await db.apiKey.create({ data: { userId: superAdmin.id, name: 'ci', key: hashApiKey(apiKey), prefix: apiKey.slice(0, 8) } })

  // Alice: a EUR monthly plan, one running site + one in error, a domain
  // expiring in 10 days, an overdue invoice, credit, an open ticket waiting
  // on staff, an active session, 2FA on.
  plan = await makePlan({ price: 30, currency: 'EUR', billingCycle: 'quarterly' })
  const now = Date.now()
  await db.subscription.create({
    data: { userId: alice.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(now - 10 * DAY), currentPeriodEnd: new Date(now + 80 * DAY) },
  })
  await makeProject(alice.id, { status: 'running' })
  await makeProject(alice.id, { status: 'error', name: 'alice-broken' })
  domainName = `${uid('alice')}.example`
  await db.domain.create({ data: { userId: alice.id, name: domainName, status: 'active', expiresAt: new Date(now + 10 * DAY) } })
  await db.invoice.create({
    data: {
      number: uid('INV'), userId: alice.id, items: '[]', subtotal: 45, total: 45, amountPaid: 5, currency: 'EUR',
      status: 'partially_paid', dueDate: new Date(now - 3 * DAY),
    },
  })
  await db.user.update({ where: { id: alice.id }, data: { creditBalance: 12.5, creditCurrency: 'EUR', twoFactorEnabled: true, twoFactorSecret: 'x' } })
  await db.supportTicket.create({
    data: { reference: uid('T'), userId: alice.id, subject: 'Site is down', status: 'open', lastReplyBy: 'customer' },
  })
  await issueSession({ userId: alice.id, email: alice.email, role: 'user' })
})

describe('operator console endpoints: who may call them', () => {
  const cases: Array<[string, (token: string | null, extra?: Record<string, string>) => Promise<Response>]> = [
    ['GET /admin/dashboard', (t, h) => dashboard.GET(authed(t, '/api/admin/dashboard', { headers: h }))],
    ['GET /admin/customers', (t, h) => customers.GET(authed(t, '/api/admin/customers', { headers: h }))],
    ['GET /admin/customers/[id]', (t, h) => customer.GET(authed(t, `/api/admin/customers/${bob.id}`, { headers: h }), params({ id: bob.id }))],
    ['GET /admin/customers/[id]/notes', (t, h) => notes.GET(authed(t, `/api/admin/customers/${bob.id}/notes`, { headers: h }), params({ id: bob.id }))],
    [
      'POST /admin/customers/[id]/actions',
      (t, h) =>
        actions.POST(
          authed(t, `/api/admin/customers/${bob.id}/actions`, { method: 'POST', body: JSON.stringify({ action: 'verify_email' }), headers: h }),
          params({ id: bob.id })
        ),
    ],
  ]

  for (const [name, call] of cases) {
    it(`${name}: anonymous and customers 403, API key 403, admin allowed`, async () => {
      expect((await call(null)).status).toBe(403)
      expect((await call(alice.token)).status).toBe(403)
      expect((await call(null, { 'x-api-key': apiKey })).status).toBe(403)
      expect((await call(apiKey)).status).toBe(403) // a key sent as a Bearer token
      const ok = await call(admin.token)
      expect(ok.status).toBeLessThan(300)
    })
  }
})

describe('GET /api/admin/customers', () => {
  it('searches by domain, lists only customers by default, and reports plans, counts and MRR per currency', async () => {
    const res = await customers.GET(get(admin.token, `/api/admin/customers?q=${encodeURIComponent(domainName)}&plans=1`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(1)
    const row = body.customers[0]
    expect(row.id).toBe(alice.id)
    expect(row.websites).toBe(2)
    expect(row.domains).toBe(1)
    expect(row.plans.map((p: { name: string }) => p.name)).toEqual([plan.name])
    // 30 EUR per quarter = 10 EUR a month; never mixed with other currencies.
    expect(row.mrr).toEqual([{ currency: 'EUR', amount: 10 }])
    expect(row.overdueInvoices).toBe(1)
    expect(row.lastSignInAt).not.toBeNull()
    expect(Array.isArray(body.plans)).toBe(true)

    const all = await (await customers.GET(get(admin.token, '/api/admin/customers?pageSize=100'))).json()
    const ids = all.customers.map((c: { id: string }) => c.id)
    expect(ids).not.toContain(admin.id)
    expect(ids).not.toContain(superAdmin.id)

    const ops = await (await customers.GET(get(admin.token, '/api/admin/customers?scope=operators&pageSize=100'))).json()
    expect(ops.customers.every((c: { role: string }) => c.role === 'admin' || c.role === 'super_admin')).toBe(true)
  })

  it('filters by overdue, plan and status, and paginates', async () => {
    const overdue = await (await customers.GET(get(admin.token, '/api/admin/customers?overdue=1&pageSize=100'))).json()
    const overdueIds = overdue.customers.map((c: { id: string }) => c.id)
    expect(overdueIds).toContain(alice.id)
    expect(overdueIds).not.toContain(bob.id)

    const byPlan = await (await customers.GET(get(admin.token, `/api/admin/customers?planId=${plan.id}`))).json()
    expect(byPlan.customers.map((c: { id: string }) => c.id)).toEqual([alice.id])

    const suspended = await (await customers.GET(get(admin.token, '/api/admin/customers?status=suspended&pageSize=100'))).json()
    expect(suspended.customers.map((c: { id: string }) => c.id)).not.toContain(alice.id)

    const page = await (await customers.GET(get(admin.token, '/api/admin/customers?pageSize=1&page=2&sort=name_asc'))).json()
    expect(page.customers.length).toBe(1)
    expect(page.page).toBe(2)
    expect(page.pages).toBeGreaterThanOrEqual(2)
  })
})

describe('GET /api/admin/customers/[id] (Customer 360)', () => {
  it('aggregates the customer correctly', async () => {
    const res = await customer.GET(get(admin.token, `/api/admin/customers/${alice.id}`), params({ id: alice.id }))
    expect(res.status).toBe(200)
    const d = await res.json()
    expect(d.customer.email).toBe(alice.email)
    expect(d.customer.twoFactorEnabled).toBe(true)
    expect(d.customer.lastSignInAt).not.toBeNull()
    // Secrets never leave the server.
    expect(JSON.stringify(d)).not.toContain('twoFactorSecret')
    expect(d.customer.password).toBeUndefined()

    expect(d.summary.mrr).toEqual([{ currency: 'EUR', amount: 10 }])
    expect(d.summary.outstanding).toEqual([{ currency: 'EUR', amount: 40 }])
    expect(d.summary.overdueInvoices).toBe(1)
    expect(d.summary.liveSubscriptions).toBe(1)
    expect(d.summary.websites).toBe(2)
    expect(d.summary.domains).toBe(1)
    expect(d.summary.openTickets).toBe(1)
    expect(d.summary.activeSessions).toBe(1)

    expect(d.credit).toMatchObject({ balance: 12.5, currency: 'EUR' })
    expect(d.invoices[0]).toMatchObject({ balanceDue: 40, overdue: true, currency: 'EUR' })
    expect(d.subscriptions[0]).toMatchObject({ status: 'active', planChangeBlockedReason: null, managedByStripe: false })
    expect(d.subscriptions[0].plan).toMatchObject({ id: plan.id, currency: 'EUR' })
    expect(d.websites.map((w: { status: string }) => w.status).sort()).toEqual(['error', 'running'])
    expect(d.domains[0].name).toBe(domainName)
    expect(d.tickets[0].subject).toBe('Site is down')
    expect(d.sessions.length).toBe(1)
    expect(d.viewer).toEqual({ id: admin.id, role: 'admin' })
  })

  it('404s for an unknown id', async () => {
    const res = await customer.GET(get(admin.token, '/api/admin/customers/nope'), params({ id: 'nope' }))
    expect(res.status).toBe(404)
  })
})

describe('internal notes', () => {
  it('adds a note with its author, refuses empty and oversized notes, and never shows it to the customer', async () => {
    const url = `/api/admin/customers/${bob.id}/notes`
    const added = await notes.POST(post(admin.token, url, { body: '  Pays by bank transfer at month end.  ' }), params({ id: bob.id }))
    expect(added.status).toBe(201)
    expect((await added.json()).note.body).toBe('Pays by bank transfer at month end.')

    expect((await notes.POST(post(admin.token, url, { body: '   ' }), params({ id: bob.id }))).status).toBe(400)
    expect((await notes.POST(post(admin.token, url, { body: 'x'.repeat(2001) }), params({ id: bob.id }))).status).toBe(400)
    expect((await notes.POST(post(bob.token, url, { body: 'sneaky' }), params({ id: bob.id }))).status).toBe(403)
    expect((await notes.POST(post(admin.token, '/api/admin/customers/nope/notes', { body: 'x' }), params({ id: 'nope' }))).status).toBe(404)

    const list = await (await notes.GET(get(admin.token, url), params({ id: bob.id }))).json()
    expect(list.notes.length).toBe(1)
    expect(list.notes[0].author.email).toBe(admin.email)

    // Shown in Customer 360, audited without the note text.
    const c360 = await (await customer.GET(get(admin.token, `/api/admin/customers/${bob.id}`), params({ id: bob.id }))).json()
    expect(c360.notes[0].body).toBe('Pays by bank transfer at month end.')
    const log = await db.auditLog.findFirst({ where: { action: 'admin.customer_note_added', resourceId: bob.id } })
    expect(log).not.toBeNull()
    expect(log!.metadata).not.toContain('bank transfer')
  })
})

describe('account actions', () => {
  const act = (token: string, target: string, body: Record<string, unknown>) =>
    actions.POST(post(token, `/api/admin/customers/${target}/actions`, body), params({ id: target }))

  it('reset 2FA: super admin only, needs a reason, notifies the customer and is audited', async () => {
    expect((await act(admin.token, alice.id, { action: 'reset_2fa', reason: 'Lost phone, ID checked' })).status).toBe(403)
    expect((await act(superAdmin.token, alice.id, { action: 'reset_2fa', reason: ' ' })).status).toBe(400)

    const ok = await act(superAdmin.token, alice.id, { action: 'reset_2fa', reason: 'Ticket 9: lost phone, ID checked' })
    expect(ok.status).toBe(200)
    const after = await db.user.findUnique({ where: { id: alice.id }, select: { twoFactorEnabled: true, twoFactorSecret: true } })
    expect(after).toEqual({ twoFactorEnabled: false, twoFactorSecret: null })
    const note = await db.notification.findFirst({ where: { userId: alice.id, title: 'Two-factor authentication was reset' } })
    expect(note?.message).toContain('lost phone')
    const log = await db.auditLog.findFirst({ where: { action: 'admin.customer_reset_2fa', resourceId: alice.id } })
    expect(log?.userId).toBe(superAdmin.id)
    expect(log?.metadata).toContain('lost phone')

    // Nothing left to reset.
    expect((await act(superAdmin.token, alice.id, { action: 'reset_2fa', reason: 'again please' })).status).toBe(409)
  })

  it('only a super admin acts on an admin account, and nobody on their own', async () => {
    expect((await act(admin.token, otherAdmin.id, { action: 'send_password_reset' })).status).toBe(403)
    expect((await act(admin.token, admin.id, { action: 'send_password_reset' })).status).toBe(400)
    const bySuper = await act(superAdmin.token, otherAdmin.id, { action: 'verify_email' })
    expect(bySuper.status).toBe(200)
  })

  it('verifies an email once, sends a reset link, and ends one session', async () => {
    expect((await act(admin.token, bob.id, { action: 'verify_email' })).status).toBe(409) // verified by the auth matrix above
    const reset = await act(admin.token, bob.id, { action: 'send_password_reset' })
    expect([200, 502]).toContain(reset.status) // 502 only when mail delivery itself fails
    const row = await db.user.findUnique({ where: { id: bob.id }, select: { passwordResetTokenHash: true } })
    expect(row?.passwordResetTokenHash).toBeTruthy()

    const token = await issueSession({ userId: bob.id, email: bob.email, role: 'user' })
    const sid = (await db.session.findFirst({ where: { userId: bob.id, revokedAt: null }, orderBy: { createdAt: 'desc' } }))!.id
    expect(token).toBeTruthy()
    expect((await act(admin.token, bob.id, { action: 'revoke_session', sessionId: sid })).status).toBe(200)
    expect((await db.session.findUnique({ where: { id: sid } }))?.revokedAt).not.toBeNull()
    expect((await act(admin.token, bob.id, { action: 'revoke_session', sessionId: sid })).status).toBe(404)
    // Another customer's session cannot be ended through this customer.
    const aliceSid = (await db.session.findFirst({ where: { userId: alice.id, revokedAt: null } }))!.id
    expect((await act(admin.token, bob.id, { action: 'revoke_session', sessionId: aliceSid })).status).toBe(404)

    expect((await act(admin.token, bob.id, { action: 'make_me_admin' })).status).toBe(400)
  })
})

describe('GET /api/admin/dashboard', () => {
  it('raises real alerts with links to where they are fixed, and KPIs per currency', async () => {
    resetOperatorDashboardCache()
    const res = await dashboard.GET(get(admin.token, '/api/admin/dashboard'))
    expect(res.status).toBe(200)
    const d = await res.json()
    const byKey = Object.fromEntries(d.alerts.map((a: { key: string }) => [a.key, a]))

    const down = byKey.websites_down
    expect(down.items.some((i: { label: string }) => i.label === 'alice-broken')).toBe(true)
    expect(down.items.find((i: { label: string }) => i.label === 'alice-broken').target).toEqual({
      section: 'customers', customerId: alice.id, customerTab: 'websites',
    })
    expect(byKey.overdue_invoices.count).toBeGreaterThanOrEqual(1)
    expect(byKey.overdue_invoices.target).toEqual({ section: 'billing', sub: 'invoices' })
    expect(byKey.unanswered_tickets.count).toBeGreaterThanOrEqual(1)
    expect(byKey.expiring_domains.items.some((i: { label: string }) => i.label === domainName)).toBe(true)
    // The test machine has no backup status files: reported, not hidden.
    expect(byKey.offsite_backup).toBeDefined()

    const eur = d.kpis.money.find((m: { currency: string }) => m.currency === 'EUR')
    expect(eur.mrr).toBeGreaterThanOrEqual(10)
    expect(eur.outstanding).toBeGreaterThanOrEqual(40)
    expect(d.kpis.customers.total).toBeGreaterThanOrEqual(2)
    expect(d.kpis.websites.total).toBeGreaterThanOrEqual(2)
    expect(d.activity.signups.some((s: { id: string }) => s.id === bob.id)).toBe(true)
    expect(d.activity.signups.some((s: { id: string }) => s.id === admin.id)).toBe(false)
  })

  it('serves the cached copy within a minute', async () => {
    const first = await (await dashboard.GET(get(admin.token, '/api/admin/dashboard'))).json()
    await makeUser('oc-late-signup')
    const second = await (await dashboard.GET(get(admin.token, '/api/admin/dashboard'))).json()
    expect(second.generatedAt).toBe(first.generatedAt)
    expect(second.kpis.customers.total).toBe(first.kpis.customers.total)
  })
})
