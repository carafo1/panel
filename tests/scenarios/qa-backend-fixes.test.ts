/**
 * QA backend fixes (databases, domain invoices, deploy, domains, imports):
 *
 *   D1  POST /api/hosting/<id>/databases validates the name server-side
 *       (injection strings, path traversal, reserved names → 400)
 *   D6  creating a database on a website with no server → 409
 *   D7  "Reset password" in demo mode rotates the stored secret (no docker
 *       spawned on the panel host); no raw spawn errors reach the customer
 *   D2  admin mark_paid on a domain registration invoice fulfils the order
 *       (registrar stubbed) and creates the Domain row, exactly once
 *   D4  a redeploy that throws before touching the site keeps a running
 *       site 'running'; the failure is recorded on the Deployment row only
 *   D9  POST domains with isPrimary:true for an unverified domain does not
 *       demote the verified primary
 *   D11 importing into a website with no server is refused up front (409)
 *
 * Nothing reaches Docker or Dynadot: database servers here are remote hosts
 * without credentials (demo mode outside production), the registrar is
 * stubbed on the dynadotService singleton, and deployProject is wrapped so a
 * test can make it throw (unset, the wrapper delegates to the real code, so
 * other scenario files in the same process are unaffected).
 */
import { describe, it, expect, beforeAll, afterEach, spyOn, mock } from 'bun:test'
import * as realVpsNs from '@/lib/vps'

const realVps = { ...realVpsNs }
type AnyFn = (...a: any[]) => any  
const hooks: { deploy?: AnyFn } = {}
mock.module('@/lib/vps', () => ({
  ...realVps,
  deployProject: (req: Parameters<typeof realVps.deployProject>[0]) =>
    hooks.deploy ? hooks.deploy(req) : realVps.deployProject(req),
}))

const { db } = await import('@/lib/db')
const { decrypt } = await import('@/lib/encryption')
const { dynadotService } = await import('@/lib/dynadot-service')
const { createDomainOrder } = await import('@/lib/domain-checkout')
const { getPaymentMethod } = await import('@/lib/payment-methods')
const databasesRoute = await import('@/app/api/hosting/[id]/databases/route')
const databaseRoute = await import('@/app/api/hosting/[id]/databases/[dbId]/route')
const adminInvoicesRoute = await import('@/app/api/admin/invoices/route')
const deployRoute = await import('@/app/api/hosting/[id]/deploy/route')
const domainsRoute = await import('@/app/api/hosting/[id]/domains/route')
const migrateRoute = await import('@/app/api/hosting/[id]/migrate/route')
const { makeUser, makeProject, authed, params, uid } = await import('./helpers')

type U = Awaited<ReturnType<typeof makeUser>>
let owner: U
let admin: U
let demoServerId: string

beforeAll(async () => {
  owner = await makeUser('qa-owner')
  admin = await makeUser('qa-admin', 'admin')
  // A remote host with no SSH credentials: demo mode outside production.
  demoServerId = (
    await db.server.create({
      data: { name: uid('qa-demo'), ip: '203.0.113.10', sshHost: '203.0.113.10', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 },
    })
  ).id
})

const postDb = (token: string, projectId: string, body: unknown) =>
  databasesRoute.POST(
    authed(token, `/api/hosting/${projectId}/databases`, { method: 'POST', body: JSON.stringify(body) }),
    params({ id: projectId })
  )

// ─── D1 / D6 ─────────────────────────────────────────────────────────────────

describe('D1: database names are validated on the server', () => {
  const evil = [
    'x; touch /tmp/pwn #',
    '../../../evil',
    '$(id)',
    'Shop',
    '1abc',
    'a'.repeat(49),
    'mysql',
    'information_schema',
    'postgres',
    'template1',
  ]

  for (const name of evil) {
    it(`refuses ${JSON.stringify(name.slice(0, 24))} with 400 and creates nothing`, async () => {
      const p = await makeProject(owner.id, { serverId: demoServerId })
      const res = await postDb(owner.token, p.id, { type: 'mariadb', name })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.code).toBe('INVALID_DATABASE_NAME')
      expect(typeof body.error).toBe('string')
      expect(await db.websiteDatabase.count({ where: { projectId: p.id } })).toBe(0)
    })
  }

  it('accepts a valid name (demo server) and stores it as given', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId })
    const res = await postDb(owner.token, p.id, { type: 'mariadb', name: 'shop_data' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.database.name).toBe('shop_data')
    const row = await db.websiteDatabase.findFirstOrThrow({ where: { projectId: p.id } })
    expect(row.name).toBe('shop_data')
  })

  it('an omitted name is still generated', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId })
    const res = await postDb(owner.token, p.id, { type: 'postgres' })
    expect(res.status).toBe(201)
    expect((await res.json()).database.name).toMatch(/^wp_[a-z0-9]+_[a-f0-9]{8}$/)
  })

  it('requires authentication', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId })
    const res = await databasesRoute.POST(
      authed(null, `/api/hosting/${p.id}/databases`, { method: 'POST', body: '{}' }),
      params({ id: p.id })
    )
    expect(res.status).toBe(401)
  })
})

describe('D6: a website with no server', () => {
  it('answers 409 "This website has no server yet." instead of a 500', async () => {
    const p = await makeProject(owner.id)
    const res = await postDb(owner.token, p.id, { type: 'mariadb' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('This website has no server yet.')
  })
})

// ─── D7 ──────────────────────────────────────────────────────────────────────

describe('D7: database password reset', () => {
  it('demo server: rotates the stored secret and returns it once', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId })
    const created = await postDb(owner.token, p.id, { type: 'mariadb' })
    const first = (await created.json()).database
    const row = await db.websiteDatabase.findFirstOrThrow({ where: { projectId: p.id } })

    const res = await databaseRoute.POST(
      authed(owner.token, `/api/hosting/${p.id}/databases/${row.id}`, {
        method: 'POST',
        body: JSON.stringify({ action: 'reset-password' }),
      }),
      params({ id: p.id, dbId: row.id })
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.password).toMatch(/^[A-Za-z0-9]{32}$/)
    expect(body.password).not.toBe(first.password)

    const after = await db.websiteDatabase.findUniqueOrThrow({ where: { id: row.id } })
    expect(decrypt(after.password)).toBe(body.password)
    // Primary database: the project mirror follows.
    const proj = await db.project.findUniqueOrThrow({ where: { id: p.id } })
    expect(decrypt(proj.databasePassword!)).toBe(body.password)
  })

  it('never surfaces a raw spawn error', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId })
    await postDb(owner.token, p.id, { type: 'mariadb' })
    const row = await db.websiteDatabase.findFirstOrThrow({ where: { projectId: p.id } })
    const res = await databaseRoute.POST(
      authed(owner.token, `/api/hosting/${p.id}/databases/${row.id}`, {
        method: 'POST',
        body: JSON.stringify({ action: 'reset-password' }),
      }),
      params({ id: p.id, dbId: row.id })
    )
    const text = await res.text()
    expect(text).not.toContain('ENOENT')
    expect(text).not.toContain('spawn')
  })
})

// ─── D2 ──────────────────────────────────────────────────────────────────────

describe('D2: admin mark_paid on a domain invoice fulfils the order', () => {
  const TLD = '.qazfx'
  const REGISTRANT = {
    firstName: 'Test', lastName: 'Buyer', email: 'buyer@example.test', phone: '+252612345678',
    address1: '1 Main St', city: 'Mogadishu', postalCode: '00000', country: 'SO',
  }
  const spies: Array<{ mockRestore(): void }> = []
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore()
  })
   
  const stub = (name: string, impl: (...args: any[]) => unknown) => {
     
    const s = spyOn(dynadotService as any, name).mockImplementation(impl as any)
    spies.push(s)
    return s
  }

  beforeAll(async () => {
    await db.domainPrice.deleteMany({ where: { tld: TLD } })
    await db.domainPrice.create({
      data: { tld: TLD, wholesale: 10, markup: 6.5, registration: 16.5, renewal: 16.5, transfer: 16.5, currency: 'USD', active: true },
    })
    await getPaymentMethod('manual')
    await db.paymentMethodSetting.updateMany({ where: { method: 'manual' }, data: { active: true } })
  })

  it('register → pending_payment → admin mark_paid → completed, Domain row created, registrar called once', async () => {
    const buyer = await makeUser('qa-buyer')
    const name = `${uid('qa')}${TLD}`
    stub('search', async (d: string) => ({ domain: d, available: true, premium: false, status: 'available' }))
    const register = stub('register', async (d: string) => ({ success: true, orderId: 'DYN-QA-1', domain: d }))
    stub('setNameservers', async () => ({ success: true }))
    stub('setDnsRecords', async () => ({ success: true, written: 0 }))
    stub('getDomainInfo', async (d: string) => ({
      domain: d, status: 'active', expiry: '2027-05-05T00:00:00.000Z', nameservers: [], locked: true,
      whoisPrivacy: true, autoRenew: true, premium: false,
    }))

    const created = await createDomainOrder({
      userId: buyer.id, email: buyer.email, domain: name, years: 1, kind: 'register', method: 'manual',
      registrant: REGISTRANT,
    })
    expect(created.success).toBe(true)
    const order = await db.domainOrder.findUniqueOrThrow({ where: { id: created.orderId! } })
    expect(order.status).toBe('pending_payment')
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: created.invoiceId! } })
    expect(invoice.orderId).toBe(order.id)

    const markPaid = () =>
      adminInvoicesRoute.PATCH(
        authed(admin.token, '/api/admin/invoices', {
          method: 'PATCH',
          body: JSON.stringify({ id: invoice.id, action: 'mark_paid', note: 'bank transfer received' }),
        })
      )
    const res = await markPaid()
    expect(res.status).toBe(200)

    const after = await db.domainOrder.findUniqueOrThrow({ where: { id: order.id } })
    expect(after.status).toBe('completed')
    expect(after.registrarConfirmedAt).not.toBeNull()
    const domain = await db.domain.findUniqueOrThrow({ where: { name } })
    expect(domain.userId).toBe(buyer.id)
    expect(after.domainId).toBe(domain.id)
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe('paid')
    expect(register).toHaveBeenCalledTimes(1)

    // Audit line for the fulfilment.
    const audit = await db.auditLog.findFirst({
      where: { action: 'domain_order.fulfil_on_invoice_paid', resourceId: order.id },
    })
    expect(audit?.status).toBe('success')

    // Idempotent: marking a paid invoice paid again is refused (409), and the
    // gateway path later registers nothing more.
    expect((await markPaid()).status).toBe(409)
    const { fulfilDomainOrder } = await import('@/lib/domain-checkout')
    expect((await fulfilDomainOrder(order.id)).alreadyFulfilled).toBe(true)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('a non-admin cannot mark an invoice paid', async () => {
    const res = await adminInvoicesRoute.PATCH(
      authed(owner.token, '/api/admin/invoices', {
        method: 'PATCH',
        body: JSON.stringify({ id: 'whatever', action: 'mark_paid' }),
      })
    )
    expect(res.status).toBe(403)
  })
})

// ─── D4 ──────────────────────────────────────────────────────────────────────

describe('D4: a deploy that fails before touching the site', () => {
  afterEach(() => {
    hooks.deploy = undefined
  })

  async function deployAndCrash(projectId: string) {
    hooks.deploy = async () => {
      throw new Error('could not connect to the server')
    }
    const res = await deployRoute.POST(
      authed(owner.token, `/api/hosting/${projectId}/deploy`, { method: 'POST', body: '{}' }),
      params({ id: projectId })
    )
    expect(res.status).toBe(201)
    const deploymentId = (await res.json()).deployment.id as string
    for (let i = 0; i < 50; i++) {
      const d = await db.deployment.findUnique({ where: { id: deploymentId } })
      if (d?.status === 'failed') return d
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error('deployment was never marked failed')
  }

  it('keeps a running site running; the failure is on the Deployment row', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId, status: 'running' })
    const d = await deployAndCrash(p.id)
    expect(d.buildLog).toContain('could not connect to the server')
    expect((await db.project.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('running')
  })

  it('a site that was never up becomes error', async () => {
    const p = await makeProject(owner.id, { serverId: demoServerId, status: 'creating' })
    await deployAndCrash(p.id)
    // The status update follows the deployment update; give it a tick.
    await new Promise((r) => setTimeout(r, 50))
    expect((await db.project.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('error')
  })

  it('a website with no server is refused with 409 before any deployment starts', async () => {
    const p = await makeProject(owner.id, { status: 'running' })
    const res = await deployRoute.POST(
      authed(owner.token, `/api/hosting/${p.id}/deploy`, { method: 'POST', body: '{}' }),
      params({ id: p.id })
    )
    expect(res.status).toBe(409)
    expect(await db.deployment.count({ where: { projectId: p.id } })).toBe(0)
  })
})

// ─── D9 ──────────────────────────────────────────────────────────────────────

describe('D9: an unverified domain cannot take the primary role on POST', () => {
  const addDomain = (projectId: string, body: unknown) =>
    domainsRoute.POST(
      authed(owner.token, `/api/hosting/${projectId}/domains`, { method: 'POST', body: JSON.stringify(body) }),
      params({ id: projectId })
    )

  it('keeps the verified primary and adds the new one as non-primary', async () => {
    const live = `${uid('live')}.com`
    const p = await makeProject(owner.id, { customDomain: live })
    const primary = await db.websiteDomain.create({
      data: { projectId: p.id, domain: live, isPrimary: true, verified: true, verifiedAt: new Date() },
    })
    const res = await addDomain(p.id, { domain: `${uid('new')}.com`, isPrimary: true })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.domain.isPrimary).toBe(false)
    expect(body.primaryDeferred).toBe(true)
    expect(body.notice).toContain('becomes available as primary once verified')
    expect((await db.websiteDomain.findUniqueOrThrow({ where: { id: primary.id } })).isPrimary).toBe(true)
    expect((await db.project.findUniqueOrThrow({ where: { id: p.id } })).customDomain).toBe(live)
  })

  it('a site with no domain at all: the first domain is primary', async () => {
    const p = await makeProject(owner.id)
    const res = await addDomain(p.id, { domain: `${uid('first')}.com`, isPrimary: true })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.domain.isPrimary).toBe(true)
    expect(body.primaryDeferred).toBeUndefined()
  })
})

// ─── D11 ─────────────────────────────────────────────────────────────────────

describe('D11: importing into a website with no server', () => {
  it('is refused up front with 409 and starts no migration', async () => {
    const p = await makeProject(owner.id, { customDomain: `${uid('imp')}.com` })
    const res = await migrateRoute.POST(
      authed(owner.token, `/api/hosting/${p.id}/migrate`, {
        method: 'POST',
        body: JSON.stringify({ sourceType: 'wordpress', sourceMode: 'url', url: 'https://example.com/backup.zip' }),
      }),
      params({ id: p.id })
    )
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('This website has no server yet — create it on a server first.')
    expect(await db.siteMigration.count({ where: { projectId: p.id } })).toBe(0)
  })
})
