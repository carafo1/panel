/**
 * tests/unit/email-hosting-routes.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * HTTP-level tests for the customer email-hosting routes:
 *
 *   GET/POST   /api/email-hosting/[serviceId]/mailboxes
 *   PATCH      /api/email-hosting/[serviceId]/mailboxes/[address]
 *   GET/PUT    /api/email-hosting/[serviceId]/mailboxes/[address]/forwarding
 *   GET/POST/PATCH /api/email-hosting/[serviceId]/aliases
 *   GET/PUT    /api/email-hosting/[serviceId]/catch-all
 *
 * No database or mail server: authenticateRequest and logAudit are spied on,
 * the two Prisma methods the routes reach are replaced by assignment (spyOn
 * does not take on Prisma delegates) and restored, Mailcow is reached through
 * the real transport with `fetch` stubbed, and the Dovecot cache flush is
 * spied on so docker is never run.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as auth from '../../src/lib/auth'
import * as audit from '../../src/lib/audit'
import * as mailcow from '../../src/lib/mailcow'
import { db } from '../../src/lib/db'
import { resetRateLimit } from '../../src/lib/rate-limit'
import { EMAIL_RATE_LIMITS, emailRateLimitKey } from '../../src/lib/email-rate-limit'
import * as mailboxesRoute from '../../src/app/api/email-hosting/[serviceId]/mailboxes/route'
import * as mailboxRoute from '../../src/app/api/email-hosting/[serviceId]/mailboxes/[address]/route'
import * as forwardingRoute from '../../src/app/api/email-hosting/[serviceId]/mailboxes/[address]/forwarding/route'
import * as aliasesRoute from '../../src/app/api/email-hosting/[serviceId]/aliases/route'
import * as catchAllRoute from '../../src/app/api/email-hosting/[serviceId]/catch-all/route'

// ─── Fixtures ──────────────────────────────────────────────────────────────

const DOMAIN = 'example.test'
const OWNER = { userId: 'user-1', email: 'owner@x.test', role: 'user' }
const OTHER = { userId: 'user-2', email: 'other@x.test', role: 'user' }

function makeService(overrides: Record<string, unknown> = {}) {
  return {
    id: 'svc-1',
    userId: OWNER.userId,
    planId: 'plan-1',
    subscriptionId: null,
    domain: DOMAIN,
    status: 'active',
    mailboxLimit: 5,
    storagePerMailboxGB: 10,
    totalStorageGB: 50,
    extraMailboxes: 0,
    extraStorageGB: 0,
    mailcowDomainCreated: true,
    dkimGenerated: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  }
}

const GB = 1024 ** 3
const MAILBOXES = [
  { username: `info@${DOMAIN}`, name: 'Info', active: 1, quota: 5 * GB, quota_used: 1 * GB },
  { username: `sales@${DOMAIN}`, name: 'Sales', active: 1, quota: 5 * GB, quota_used: 0 },
]

// ─── Harness ───────────────────────────────────────────────────────────────

type Call = { path: string; method: string; body: unknown }
let calls: Call[] = []
let mailcowReplies: Record<string, unknown> = {}
let auditCalls: Array<Record<string, unknown>> = []
let secretUpserts: unknown[] = []
let flushes: string[] = []
let caller: typeof OWNER | null = OWNER
let service = makeService()
let serviceQueries: unknown[] = []
const restore: Array<{ mockRestore: () => void }> = []

function replace<T extends object, K extends keyof T>(obj: T, key: K, impl: T[K]) {
  const original = obj[key]
  obj[key] = impl
  return { mockRestore: () => void (obj[key] = original) }
}

function resetLimits() {
  for (const u of [OWNER.userId, OTHER.userId]) {
    resetRateLimit(emailRateLimitKey('mailRouting', u))
    for (const box of ['info', 'sales', 'nobody']) {
      resetRateLimit(emailRateLimitKey('mailboxPassword', u, `${box}@${DOMAIN}`))
    }
  }
}

beforeEach(() => {
  process.env.MAILCOW_API_URL = 'https://mail.test.invalid'
  process.env.MAILCOW_API_KEY = 'unit-test-key'
  calls = []
  auditCalls = []
  secretUpserts = []
  flushes = []
  serviceQueries = []
  caller = OWNER
  service = makeService()
  mailcowReplies = {
    [`/get/mailbox/all/${DOMAIN}`]: MAILBOXES,
    '/get/alias/all': [],
  }
  resetLimits()

  restore.push(
    spyOn(auth, 'authenticateRequest').mockImplementation((async () =>
      caller) as unknown as typeof auth.authenticateRequest),
    spyOn(audit, 'logAudit').mockImplementation(async (opts) => {
      auditCalls.push(opts as unknown as Record<string, unknown>)
    }),
    spyOn(mailcow, 'flushDovecotAuthCache').mockImplementation(async (address: string) => {
      flushes.push(address)
    }),
    spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URL(String(input)).pathname.replace('/api/v1', '')
      calls.push({
        path: p,
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      const body = p in mailcowReplies ? mailcowReplies[p] : [{ type: 'success', msg: 'ok' }]
      if (body instanceof Response) return body
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch),
    // Same ownership rule as Prisma would apply to `where`.
    replace(db.emailService, 'findFirst', ((args: { where: { id: string; userId?: string } }) => {
      serviceQueries.push(args)
      const w = args.where
      const match = w.id === service.id && (w.userId === undefined || w.userId === service.userId)
      return Promise.resolve(match ? service : null)
    }) as unknown as typeof db.emailService.findFirst),
    replace(db.emailMailboxSecret, 'upsert', ((args: unknown) => {
      secretUpserts.push(args)
      return Promise.resolve({})
    }) as unknown as typeof db.emailMailboxSecret.upsert)
  )
})

afterEach(() => {
  while (restore.length) restore.pop()!.mockRestore()
  process.env.MAILCOW_API_URL = ''
  process.env.MAILCOW_API_KEY = ''
  resetLimits()
})

const base = `http://localhost/api/email-hosting/svc-1`

function req(path: string, method = 'GET', body?: unknown) {
  return new Request(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const svcParams = (serviceId = 'svc-1') => ({ params: Promise.resolve({ serviceId }) })
const boxParams = (address: string, serviceId = 'svc-1') => ({
  params: Promise.resolve({ serviceId, address: encodeURIComponent(address) }),
})

const mutations = () => calls.filter((c) => c.method === 'POST')

async function expectRateLimited(res: Response) {
  expect(res.status).toBe(429)
  const retry = Number(res.headers.get('Retry-After'))
  expect(Number.isInteger(retry)).toBe(true)
  expect(retry).toBeGreaterThan(0)
  const json = await res.json()
  expect(json.code).toBe('RATE_LIMITED')
  expect(json.error).toMatch(/Too many/)
  expect(json.retryAfter).toBe(retry)
}

// ─── Mailboxes list / create ───────────────────────────────────────────────

describe('GET/POST /api/email-hosting/[serviceId]/mailboxes', () => {
  it('401 when signed out, without touching the database or Mailcow', async () => {
    caller = null
    expect((await mailboxesRoute.GET(req('/mailboxes'), svcParams())).status).toBe(401)
    expect(
      (await mailboxesRoute.POST(req('/mailboxes', 'POST', { localPart: 'a', password: 'longenough1' }), svcParams()))
        .status
    ).toBe(401)
    expect(serviceQueries).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it("404 for another customer's service: the lookup is scoped to the caller", async () => {
    caller = OTHER
    const res = await mailboxesRoute.GET(req('/mailboxes'), svcParams())
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Email service not found' })
    expect((serviceQueries[0] as { where: unknown }).where).toEqual({ id: 'svc-1', userId: 'user-2' })
    expect(calls).toHaveLength(0)
  })

  it('404 for a service id that does not exist', async () => {
    expect((await mailboxesRoute.GET(req('/mailboxes'), svcParams('nope'))).status).toBe(404)
  })

  it('lists mailboxes with a storage level per row', async () => {
    const res = await mailboxesRoute.GET(req('/mailboxes'), svcParams())
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.mailboxes.map((b: { address: string }) => b.address)).toEqual([
      `info@${DOMAIN}`,
      `sales@${DOMAIN}`,
    ])
    expect(json.mailboxes[0].storage).toEqual({ percent: 20, level: 'ok' })
    expect(json.limits).toEqual({ mailboxLimit: 5, storagePerMailboxGB: 10, totalStorageGB: 50 })
  })

  it('400 for an invalid body, before any Mailcow mutation', async () => {
    // The malformed-JSON case is logged by emailServiceErrorResponse.
    restore.push(spyOn(console, 'error').mockImplementation(() => {}))
    for (const body of [
      { localPart: 'has space', password: 'longenough1' },
      { localPart: 'ok', password: 'short' },
      { localPart: '', password: 'longenough1' },
      'not json',
    ]) {
      const res = await mailboxesRoute.POST(req('/mailboxes', 'POST', body), svcParams())
      expect(res.status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
    expect(auditCalls).toHaveLength(0)
  })

  it('409 when the service is suspended', async () => {
    service = makeService({ status: 'suspended' })
    const res = await mailboxesRoute.POST(
      req('/mailboxes', 'POST', { localPart: 'new', password: 'longenough1' }),
      svcParams()
    )
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/suspended/)
    expect(calls).toHaveLength(0)
  })

  it('409 MAILBOX_LIMIT when the plan is full', async () => {
    service = makeService({ mailboxLimit: 2 })
    const res = await mailboxesRoute.POST(
      req('/mailboxes', 'POST', { localPart: 'new', password: 'longenough1' }),
      svcParams()
    )
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('MAILBOX_LIMIT')
    expect(mutations()).toHaveLength(0)
  })

  it('creates a mailbox, stores the credential and never audits the password', async () => {
    const res = await mailboxesRoute.POST(
      req('/mailboxes', 'POST', { localPart: 'New', password: 'longenough1', quotaGB: 4 }),
      svcParams()
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, address: `new@${DOMAIN}`, quotaGB: 4 })
    const add = mutations().find((c) => c.path === '/add/mailbox')
    expect(add?.body).toMatchObject({ local_part: 'new', domain: DOMAIN })
    expect(secretUpserts).toHaveLength(1)
    expect(auditCalls[0]).toMatchObject({ action: 'email.mailbox.create', status: 'success', userId: 'user-1' })
    expect(JSON.stringify(auditCalls)).not.toContain('longenough1')
  })
})

// ─── Mailbox PATCH ─────────────────────────────────────────────────────────

describe('PATCH /api/email-hosting/[serviceId]/mailboxes/[address]', () => {
  const patch = (address: string, body: unknown, serviceId = 'svc-1') =>
    mailboxRoute.PATCH(req(`/mailboxes/${encodeURIComponent(address)}`, 'PATCH', body), boxParams(address, serviceId))

  it('401 when signed out', async () => {
    caller = null
    expect((await patch(`info@${DOMAIN}`, { password: 'longenough1' })).status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("404 for another customer's service", async () => {
    caller = OTHER
    expect((await patch(`info@${DOMAIN}`, { password: 'longenough1' })).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('404 for an address on another domain (no cross-tenant edits)', async () => {
    const res = await patch('info@victim.test', { password: 'longenough1' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Mailbox not found' })
    expect(calls).toHaveLength(0)
  })

  it('404 when resizing a mailbox that does not exist', async () => {
    const res = await patch(`nobody@${DOMAIN}`, { quotaGB: 2 })
    expect(res.status).toBe(404)
    expect(mutations()).toHaveLength(0)
  })

  it('400 for an empty or invalid body', async () => {
    for (const body of [{}, { password: 'short' }, { quotaGB: -1 }, { active: 'yes' }]) {
      expect((await patch(`info@${DOMAIN}`, body)).status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it('409 when the service is suspended', async () => {
    service = makeService({ status: 'suspended' })
    expect((await patch(`info@${DOMAIN}`, { password: 'longenough1' })).status).toBe(409)
    expect(calls).toHaveLength(0)
  })

  it('changes the password, flushes the auth cache and keeps the SSO credential in step', async () => {
    const res = await patch(`Info@${DOMAIN}`, { password: 'longenough1' })
    expect(res.status).toBe(200)
    const edit = mutations().find((c) => c.path === '/edit/mailbox')
    expect(edit?.body).toMatchObject({ items: [`info@${DOMAIN}`] })
    expect(flushes).toEqual([`info@${DOMAIN}`])
    expect(secretUpserts).toHaveLength(1)
    expect(auditCalls[0]).toMatchObject({
      action: 'email.mailbox.update',
      metadata: { address: `info@${DOMAIN}`, passwordChanged: true },
    })
    expect(JSON.stringify(auditCalls)).not.toContain('longenough1')
  })

  it(`429 after ${EMAIL_RATE_LIMITS.mailboxPassword.limit} password changes per user and mailbox`, async () => {
    const { limit } = EMAIL_RATE_LIMITS.mailboxPassword
    for (let i = 0; i < limit; i++) {
      expect((await patch(`info@${DOMAIN}`, { password: `longenough${i}` })).status).toBe(200)
    }
    const before = mutations().length
    await expectRateLimited(await patch(`info@${DOMAIN}`, { password: 'longenoughX' }))
    // Refused before reaching Mailcow.
    expect(mutations().length).toBe(before)

    // Other changes to the same mailbox are not limited by it...
    expect((await patch(`info@${DOMAIN}`, { name: 'Front desk' })).status).toBe(200)
    // ...and another mailbox has its own budget.
    expect((await patch(`sales@${DOMAIN}`, { password: 'longenough1' })).status).toBe(200)
  })

  it('invalid bodies do not spend the password budget', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await patch(`info@${DOMAIN}`, { password: 'short' })).status).toBe(400)
    }
    expect((await patch(`info@${DOMAIN}`, { password: 'longenough1' })).status).toBe(200)
  })
})

// ─── Forwarding ────────────────────────────────────────────────────────────

describe('GET/PUT /api/email-hosting/[serviceId]/mailboxes/[address]/forwarding', () => {
  const get = (address: string) =>
    forwardingRoute.GET(req(`/mailboxes/${encodeURIComponent(address)}/forwarding`), boxParams(address))
  const put = (address: string, body: unknown) =>
    forwardingRoute.PUT(
      req(`/mailboxes/${encodeURIComponent(address)}/forwarding`, 'PUT', body),
      boxParams(address)
    )

  it('401 when signed out', async () => {
    caller = null
    expect((await get(`info@${DOMAIN}`)).status).toBe(401)
    expect((await put(`info@${DOMAIN}`, { targets: ['a@b.test'] })).status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("404 for another customer's service", async () => {
    caller = OTHER
    expect((await put(`info@${DOMAIN}`, { targets: ['a@b.test'] })).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('404 for an address that is not an existing mailbox', async () => {
    expect((await get(`nobody@${DOMAIN}`)).status).toBe(404)
    expect((await put(`nobody@${DOMAIN}`, { targets: ['a@b.test'] })).status).toBe(404)
    expect(mutations()).toHaveLength(0)
  })

  it('GET reads the forwarding alias', async () => {
    mailcowReplies['/get/alias/all'] = [
      { id: 7, address: `info@${DOMAIN}`, goto: `info@${DOMAIN},me@gmail.test`, active: 1 },
    ]
    const res = await get(`info@${DOMAIN}`)
    expect(res.status).toBe(200)
    expect((await res.json()).forwarding).toEqual({ targets: ['me@gmail.test'], keepCopy: true, active: true })
  })

  it('400 for targets that are not single addresses (commas, newlines, too many)', async () => {
    for (const targets of [
      ['a@b.test,evil@x.test'],
      ['a@b.test\nevil@x.test'],
      ['not-an-address'],
      Array.from({ length: 11 }, (_, i) => `t${i}@b.test`),
    ]) {
      expect((await put(`info@${DOMAIN}`, { targets })).status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it('409 when the service is suspended', async () => {
    service = makeService({ status: 'suspended' })
    expect((await put(`info@${DOMAIN}`, { targets: ['a@b.test'] })).status).toBe(409)
    expect(mutations()).toHaveLength(0)
  })

  it('creates the forwarding alias, keeping a copy by default', async () => {
    const res = await put(`info@${DOMAIN}`, { targets: ['Me@Gmail.test'] })
    expect(res.status).toBe(200)
    const add = mutations().find((c) => c.path === '/add/alias')
    expect(add?.body).toEqual({ address: `info@${DOMAIN}`, goto: `info@${DOMAIN},me@gmail.test`, active: '1' })
    expect(auditCalls[0]).toMatchObject({ action: 'email.forwarding.set', status: 'success' })
  })

  it(`429 after ${EMAIL_RATE_LIMITS.mailRouting.limit} changes; turning forwarding off still works`, async () => {
    const { limit } = EMAIL_RATE_LIMITS.mailRouting
    for (let i = 0; i < limit; i++) {
      expect((await put(`info@${DOMAIN}`, { targets: [`t${i}@b.test`] })).status).toBe(200)
    }
    const before = mutations().length
    await expectRateLimited(await put(`info@${DOMAIN}`, { targets: ['late@b.test'] }))
    expect(mutations().length).toBe(before)

    mailcowReplies['/get/alias/all'] = [
      { id: 7, address: `info@${DOMAIN}`, goto: `info@${DOMAIN},t0@b.test`, active: 1 },
    ]
    const off = await put(`info@${DOMAIN}`, { targets: [] })
    expect(off.status).toBe(200)
    expect(mutations().at(-1)).toMatchObject({ path: '/delete/alias', body: ['7'] })
  })
})

// ─── Aliases ───────────────────────────────────────────────────────────────

describe('GET/POST/PATCH /api/email-hosting/[serviceId]/aliases', () => {
  const create = (body: unknown) => aliasesRoute.POST(req('/aliases', 'POST', body), svcParams())

  it('401 when signed out', async () => {
    caller = null
    expect((await aliasesRoute.GET(req('/aliases'), svcParams())).status).toBe(401)
    expect((await create({ localPart: 'x', destinations: ['a@b.test'] })).status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("404 for another customer's service", async () => {
    caller = OTHER
    expect((await create({ localPart: 'x', destinations: ['a@b.test'] })).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('GET keeps the catch-all out of the list', async () => {
    mailcowReplies['/get/alias/all'] = [
      { id: 1, address: `hello@${DOMAIN}`, goto: 'a@b.test', active: 1 },
      { id: 2, address: `@${DOMAIN}`, goto: 'a@b.test', active: 1 },
      { id: 3, address: 'x@someone-else.test', goto: 'a@b.test', active: 1 },
    ]
    const res = await aliasesRoute.GET(req('/aliases'), svcParams())
    expect(res.status).toBe(200)
    expect((await res.json()).aliases.map((a: { id: number }) => a.id)).toEqual([1])
  })

  it('400 for invalid bodies', async () => {
    for (const body of [
      { localPart: 'x', destinations: [] },
      { localPart: 'x', destinations: ['a@b.test,evil@x.test'] },
      { localPart: 'x', destinations: ['a@b.test\nevil@x.test'] },
      { localPart: 'bad part', destinations: ['a@b.test'] },
      { localPart: 'x', destinations: ['nope'] },
    ]) {
      expect((await create(body)).status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it('409 when the service is suspended', async () => {
    service = makeService({ status: 'suspended' })
    expect((await create({ localPart: 'x', destinations: ['a@b.test'] })).status).toBe(409)
    expect(calls).toHaveLength(0)
  })

  it("409 ALIAS_SHADOWS_MAILBOX for a mailbox's own address, pointing to Forwarding", async () => {
    const res = await create({ localPart: 'Info', destinations: ['me@gmail.test'] })
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.code).toBe('ALIAS_SHADOWS_MAILBOX')
    expect(json.mailbox).toBe(`info@${DOMAIN}`)
    expect(json.error).toMatch(/Forwarding tab/)
    expect(mutations()).toHaveLength(0)
    expect(auditCalls).toHaveLength(0)
  })

  it('allows that address when the mailbox itself stays a destination', async () => {
    const res = await create({ localPart: 'info', destinations: [`INFO@${DOMAIN}`, 'me@gmail.test'] })
    expect(res.status).toBe(200)
    expect(mutations().find((c) => c.path === '/add/alias')?.body).toMatchObject({ address: `info@${DOMAIN}` })
  })

  it('502 (fail closed) when the mailbox list cannot be read', async () => {
    mailcowReplies[`/get/mailbox/all/${DOMAIN}`] = new Response('down', { status: 503 })
    const res = await create({ localPart: 'team', destinations: ['a@b.test'] })
    expect(res.status).toBe(502)
    expect(mutations()).toHaveLength(0)
  })

  it('creates an alias', async () => {
    const res = await create({ localPart: 'Team', destinations: ['a@b.test', 'c@d.test'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, address: `team@${DOMAIN}` })
    expect(mutations().find((c) => c.path === '/add/alias')?.body).toEqual({
      address: `team@${DOMAIN}`,
      goto: 'a@b.test,c@d.test',
      active: '1',
    })
    expect(auditCalls[0]).toMatchObject({ action: 'email.alias.create', status: 'success' })
  })

  it('429 after the routing limit, shared with forwarding', async () => {
    const { limit } = EMAIL_RATE_LIMITS.mailRouting
    for (let i = 0; i < limit; i++) {
      expect((await create({ localPart: `a${i}`, destinations: ['x@b.test'] })).status).toBe(200)
    }
    const before = mutations().length
    await expectRateLimited(await create({ localPart: 'late', destinations: ['x@b.test'] }))
    // The same budget covers forwarding.
    await expectRateLimited(
      await forwardingRoute.PUT(
        req(`/mailboxes/${encodeURIComponent(`info@${DOMAIN}`)}/forwarding`, 'PUT', { targets: ['x@b.test'] }),
        boxParams(`info@${DOMAIN}`)
      )
    )
    expect(mutations().length).toBe(before)
    // Another customer is unaffected.
    caller = OTHER
    service = makeService({ userId: OTHER.userId })
    expect((await create({ localPart: 'theirs', destinations: ['x@b.test'] })).status).toBe(200)
  })

  it("PATCH 404 for an alias id that is not on the caller's domain", async () => {
    mailcowReplies['/get/alias/all'] = [{ id: 9, address: 'x@someone-else.test', goto: 'a@b.test', active: 1 }]
    const res = await aliasesRoute.PATCH(
      req('/aliases', 'PATCH', { id: 9, destinations: ['me@gmail.test'] }),
      svcParams()
    )
    expect(res.status).toBe(404)
    expect(mutations()).toHaveLength(0)
  })
})

// ─── Catch-all ─────────────────────────────────────────────────────────────

describe('GET/PUT /api/email-hosting/[serviceId]/catch-all', () => {
  const put = (body: unknown) => catchAllRoute.PUT(req('/catch-all', 'PUT', body), svcParams())

  it('401 when signed out', async () => {
    caller = null
    expect((await catchAllRoute.GET(req('/catch-all'), svcParams())).status).toBe(401)
    expect((await put({ destination: 'a@b.test' })).status).toBe(401)
  })

  it("404 for another customer's service", async () => {
    caller = OTHER
    expect((await put({ destination: 'a@b.test' })).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('400 for an invalid destination', async () => {
    for (const destination of ['a@b.test,c@d.test', 'a@b.test\nc@d.test', 'nope', 42]) {
      expect((await put({ destination })).status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it('409 when the service is suspended', async () => {
    service = makeService({ status: 'suspended' })
    expect((await put({ destination: 'a@b.test' })).status).toBe(409)
    expect(calls).toHaveLength(0)
  })

  it('sets the catch-all and reads it back', async () => {
    const res = await put({ destination: 'Me@Gmail.test' })
    expect(res.status).toBe(200)
    expect(mutations().find((c) => c.path === '/add/alias')?.body).toEqual({
      address: `@${DOMAIN}`,
      goto: 'me@gmail.test',
      active: '1',
    })
    mailcowReplies['/get/alias/all'] = [{ id: 4, address: `@${DOMAIN}`, goto: 'me@gmail.test', active: 1 }]
    const got = await catchAllRoute.GET(req('/catch-all'), svcParams())
    expect((await got.json()).catchAll).toEqual({ id: 4, destinations: ['me@gmail.test'], active: true })
  })

  it('429 after the routing limit; clearing still works', async () => {
    const { limit } = EMAIL_RATE_LIMITS.mailRouting
    for (let i = 0; i < limit; i++) {
      expect((await put({ destination: `t${i}@b.test` })).status).toBe(200)
    }
    await expectRateLimited(await put({ destination: 'late@b.test' }))
    expect((await put({ destination: null })).status).toBe(200)
  })
})
