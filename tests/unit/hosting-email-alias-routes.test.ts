/**
 * tests/unit/hosting-email-alias-routes.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Destination validation on the project mail routes:
 *
 *   POST         /api/hosting/[id]/email/aliases
 *   PATCH/DELETE /api/hosting/[id]/email/aliases/[aliasId]
 *   POST         /api/hosting/[id]/email/catch-all
 *
 * These used to check destinations for length only, so `a@b.test,evil@x.test`
 * (one "destination") reached Mailcow's comma-joined `goto` as two. Also the
 * alias-shadows-mailbox rule and the shared address helpers.
 *
 * resolveMailTenant (project access + verified domains) is spied on; Mailcow
 * is reached through the real transport with `fetch` stubbed.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as tenant from '../../src/lib/mailcow-tenant'
import * as audit from '../../src/lib/audit'
import { resetRateLimit } from '../../src/lib/rate-limit'
import { emailRateLimitKey } from '../../src/lib/email-rate-limit'
import { aliasShadowsMailbox, isMailAddress } from '../../src/lib/email-mailbox-policy'
import { MAX_ALIAS_DESTINATIONS } from '../../src/lib/email-alias-schema'
import * as aliasesRoute from '../../src/app/api/hosting/[id]/email/aliases/route'
import * as aliasRoute from '../../src/app/api/hosting/[id]/email/aliases/[aliasId]/route'
import * as catchAllRoute from '../../src/app/api/hosting/[id]/email/catch-all/route'

const DOMAIN = 'site.test'
type Call = { path: string; method: string; body: unknown }
let calls: Call[] = []
let aliases: unknown[] = []
let denied: tenant.MailAccessError | null = null
const restore: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  process.env.MAILCOW_API_URL = 'https://mail.test.invalid'
  process.env.MAILCOW_API_KEY = 'unit-test-key'
  calls = []
  aliases = []
  denied = null
  resetRateLimit(emailRateLimitKey('mailRouting', 'user-1'))
  restore.push(
    spyOn(tenant, 'resolveMailTenant').mockImplementation((async () => {
      if (denied) throw denied
      return {
        auth: { userId: 'user-1', email: 'u@x.test', role: 'user' },
        project: { id: 'p1', name: 'Site', userId: 'user-1' },
        domains: [DOMAIN],
      }
    }) as unknown as typeof tenant.resolveMailTenant),
    spyOn(audit, 'logAudit').mockImplementation(async () => {}),
    spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URL(String(input)).pathname.replace('/api/v1', '')
      calls.push({ path: p, method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const body = p === '/get/alias/all' ? aliases : [{ type: 'success', msg: 'ok' }]
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch)
  )
})

afterEach(() => {
  while (restore.length) restore.pop()!.mockRestore()
  process.env.MAILCOW_API_URL = ''
  process.env.MAILCOW_API_KEY = ''
  resetRateLimit(emailRateLimitKey('mailRouting', 'user-1'))
})

const json = (url: string, method: string, body: unknown) =>
  new Request(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
const projectParams = { params: Promise.resolve({ id: 'p1' }) }
const aliasParams = (aliasId: string) => ({ params: Promise.resolve({ id: 'p1', aliasId }) })
const mutations = () => calls.filter((c) => c.method === 'POST')

const BAD_DESTINATIONS = [
  'a@b.test,evil@x.test',
  'a@b.test\nevil@x.test',
  'a@b.test evil@x.test',
  'not-an-address',
  'a@b',
  '@b.test',
]

describe('POST /api/hosting/[id]/email/aliases', () => {
  const create = (body: unknown) => aliasesRoute.POST(json('/api/hosting/p1/email/aliases', 'POST', body), projectParams)

  it('keeps the tenant check: a denied project never reaches Mailcow', async () => {
    denied = new tenant.MailAccessError('Project not found', 404)
    expect((await create({ address: `x@${DOMAIN}`, destinations: ['a@b.test'] })).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('rejects any destination that is not exactly one address', async () => {
    for (const d of BAD_DESTINATIONS) {
      const res = await create({ address: `x@${DOMAIN}`, destinations: [d] })
      expect(res.status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it(`rejects more than ${MAX_ALIAS_DESTINATIONS} destinations and a malformed address`, async () => {
    const many = Array.from({ length: MAX_ALIAS_DESTINATIONS + 1 }, (_, i) => `t${i}@b.test`)
    expect((await create({ address: `x@${DOMAIN}`, destinations: many })).status).toBe(400)
    expect((await create({ address: 'x,y@site.test', destinations: ['a@b.test'] })).status).toBe(400)
    expect((await create({ address: 'nodomain', destinations: ['a@b.test'] })).status).toBe(400)
    expect(mutations()).toHaveLength(0)
  })

  it('accepts valid destinations, lower-cased and de-duplicated', async () => {
    const res = await create({ address: `x@${DOMAIN}`, destinations: [' A@B.test ', 'a@b.test', 'c@d.test'] })
    expect(res.status).toBe(200)
    expect(mutations()[0]).toEqual({
      path: '/add/alias',
      method: 'POST',
      body: { address: `x@${DOMAIN}`, goto: 'a@b.test,c@d.test', active: '1' },
    })
  })

  it("still refuses an address on someone else's domain (422 from the tenant filter)", async () => {
    const res = await create({ address: 'x@victim.test', destinations: ['a@b.test'] })
    expect(res.status).toBe(422)
    expect(mutations()).toHaveLength(0)
  })
})

describe('PATCH/DELETE /api/hosting/[id]/email/aliases/[aliasId]', () => {
  const patch = (aliasId: string, body: unknown) =>
    aliasRoute.PATCH(json(`/api/hosting/p1/email/aliases/${aliasId}`, 'PATCH', body), aliasParams(aliasId))

  it('rejects invalid destinations', async () => {
    aliases = [{ id: 5, address: `x@${DOMAIN}`, goto: 'a@b.test', active: 1 }]
    for (const d of BAD_DESTINATIONS) {
      expect((await patch('5', { destinations: [d] })).status).toBe(400)
    }
    expect(mutations()).toHaveLength(0)
  })

  it('404 for a non-numeric id or an alias that is not the tenant’s', async () => {
    expect((await patch('abc', { active: false })).status).toBe(404)
    aliases = [{ id: 9, address: 'x@victim.test', goto: 'a@b.test', active: 1 }]
    expect((await patch('9', { active: false })).status).toBe(404)
    const del = await aliasRoute.DELETE(
      new Request('http://localhost/api/hosting/p1/email/aliases/9', { method: 'DELETE' }),
      aliasParams('9')
    )
    expect(del.status).toBe(404)
    expect(mutations()).toHaveLength(0)
  })

  it('updates with valid destinations', async () => {
    aliases = [{ id: 5, address: `x@${DOMAIN}`, goto: 'a@b.test', active: 1 }]
    expect((await patch('5', { destinations: ['New@B.test'] })).status).toBe(200)
    expect(mutations()[0]).toEqual({
      path: '/edit/alias',
      method: 'POST',
      body: { items: ['5'], attr: { goto: 'new@b.test' } },
    })
  })
})

describe('POST /api/hosting/[id]/email/catch-all', () => {
  const post = (body: unknown) => catchAllRoute.POST(json('/api/hosting/p1/email/catch-all', 'POST', body), projectParams)

  it('rejects an invalid destination or domain', async () => {
    for (const destination of BAD_DESTINATIONS) {
      expect((await post({ domain: DOMAIN, destination })).status).toBe(400)
    }
    expect((await post({ domain: 'bad domain', destination: 'a@b.test' })).status).toBe(400)
    expect(mutations()).toHaveLength(0)
  })

  it('sets a valid destination and treats blank as "turn off"', async () => {
    expect((await post({ domain: DOMAIN, destination: 'Me@Gmail.test' })).status).toBe(200)
    expect(mutations()[0].body).toEqual({ address: `@${DOMAIN}`, goto: 'me@gmail.test', active: '1' })
    // Nothing to delete: still a success, and no further mutation.
    expect((await post({ domain: DOMAIN, destination: '   ' })).status).toBe(200)
    expect(mutations()).toHaveLength(1)
  })
})

describe('address helpers', () => {
  it('isMailAddress accepts one address only', () => {
    expect(isMailAddress('a@b.test')).toBe(true)
    for (const d of BAD_DESTINATIONS) expect(isMailAddress(d)).toBe(false)
    expect(isMailAddress(`${'a'.repeat(250)}@b.test`)).toBe(false)
  })

  it('aliasShadowsMailbox: only when the address is a mailbox not among the destinations', () => {
    const boxes = ['Info@site.test']
    expect(aliasShadowsMailbox('info@site.test', ['me@gmail.test'], boxes)).toBe(true)
    expect(aliasShadowsMailbox('INFO@site.test', ['info@SITE.test', 'me@gmail.test'], boxes)).toBe(false)
    expect(aliasShadowsMailbox('sales@site.test', ['me@gmail.test'], boxes)).toBe(false)
  })
})
