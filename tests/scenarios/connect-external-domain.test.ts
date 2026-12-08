/**
 * Domains → "Connect a domain you own" (POST /api/domains) and the website
 * domains listed in My Domains (GET /api/domains → websiteDomains).
 *
 *   - creates an EXTERNAL row (no registrar claim), idempotent for the owner;
 *   - validated like a custom domain (shape, platform names, subdomains);
 *   - tenant isolation: another account's domain or website is refused, and
 *     one customer never sees another's website domains;
 *   - ?check= reports a hostname already used by a website.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
// No live DNS lookups from tests: claims stay unproven unless a test proves them.
process.env.DOMAIN_VERIFY_DNS = 'off'
import { db } from '@/lib/db'
import * as domains from '@/app/api/domains/route'
import { BRAND_DOMAIN } from '@/lib/brand-config'
import { makeUser, makeProject, authed, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let alice: U
let bob: U

beforeAll(async () => {
  alice = await makeUser('ced-alice')
  bob = await makeUser('ced-bob')
})

const connect = (u: U | null, domain: unknown) =>
  domains.POST(authed(u?.token ?? null, '/api/domains', { method: 'POST', body: JSON.stringify({ domain }) }))
const list = (u: U) => domains.GET(authed(u.token, '/api/domains'))
const check = (u: U, host: string) => domains.GET(authed(u.token, `/api/domains?check=${encodeURIComponent(host)}`))
const host = (tag: string) => `${uid(tag).toLowerCase()}.com`

describe('POST /api/domains', () => {
  it('requires a session', async () => {
    expect((await connect(null, host('anon'))).status).toBe(401)
  })

  it('creates an unproven external claim for the caller, with a TXT challenge and next steps', async () => {
    const name = host('own')
    const res = await connect(alice, `https://${name}/some/path`)
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.domain.name).toBe(name)
    expect(body.verified).toBe(false)
    expect(body.domain.status).toBe('pending_verification')
    expect(body.setup.txt.host).toBe(`_apsamo-verify.${name}`)
    expect(body.setup.nameservers.length).toBeGreaterThanOrEqual(2)
    const row = await db.domain.findUnique({ where: { name }, include: { verification: true } })
    expect(row?.userId).toBe(alice.id)
    expect(row?.status).toBe('pending_verification')
    expect(row?.verification?.verified).toBe(false)
    expect(row?.verification?.verificationCode).toBe(body.setup.txt.value)
    expect(row?.provider).toBe('external')
    expect(row?.registrar).toBe('external')
    expect(row?.externalId).toBeNull()

    const again = await connect(alice, name)
    expect(again.status).toBe(200)
    expect((await again.json()).domain.id).toBe(row!.id)

    const listed = await (await list(alice)).json()
    const mine = listed.domains.find((d: { name: string }) => d.name === name)
    expect(mine.mode).toBe('external')
  })

  it('rejects bad names, platform names and subdomains with the reason', async () => {
    for (const [value, code] of [
      ['', 'DOMAIN_REQUIRED'],
      ['not a domain', 'INVALID_DOMAIN'],
      [`shop.${BRAND_DOMAIN}`, 'RESERVED_DOMAIN'],
      ['a.b.example.com', 'SUBDOMAIN'],
    ] as const) {
      const res = await connect(alice, value)
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.code).toBe(code)
      expect(typeof body.error).toBe('string')
    }
  })

  it("an unproven claim never blocks another account; a verified one does", async () => {
    const claimed = host('bobclaim')
    expect((await connect(bob, claimed)).status).toBe(201)
    const takeover = await connect(alice, claimed)
    expect(takeover.status).toBe(201)
    expect((await db.domain.findUnique({ where: { name: claimed } }))?.userId).toBe(alice.id)

    const taken = host('bobs')
    expect((await connect(bob, taken)).status).toBe(201)
    const row = await db.domain.findUniqueOrThrow({ where: { name: taken } })
    await db.domain.update({ where: { id: row.id }, data: { status: 'active', verification: { update: { verified: true } } } })
    const res = await connect(alice, taken)
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('DOMAIN_IN_USE')

    const site = await makeProject(bob.id)
    const served = host('bobsite')
    await db.websiteDomain.create({ data: { projectId: site.id, domain: served, verified: true } })
    const res2 = await connect(alice, served)
    expect(res2.status).toBe(409)
    expect(await db.domain.findUnique({ where: { name: served } })).toBeNull()
  })
})

describe('GET /api/domains lists website domains', () => {
  it("shows the caller's website domains once per zone, and never another account's", async () => {
    const zone = host('alicesite')
    const site = await makeProject(alice.id)
    await db.websiteDomain.create({ data: { projectId: site.id, domain: zone, verified: true, isPrimary: true } })
    await db.websiteDomain.create({ data: { projectId: site.id, domain: `www.${zone}`, verified: false } })

    const bobSite = await makeProject(bob.id)
    const bobZone = host('bobonly')
    await db.websiteDomain.create({ data: { projectId: bobSite.id, domain: bobZone, verified: true } })

    const body = await (await list(alice)).json()
    const entries = body.websiteDomains.filter((w: { name: string }) => w.name === zone)
    expect(entries).toHaveLength(1)
    expect(entries[0].status).toBe('connected')
    expect(entries[0].sites.map((s: { hostname: string }) => s.hostname).sort()).toEqual([zone, `www.${zone}`].sort())
    expect(body.websiteDomains.some((w: { name: string }) => w.name === bobZone)).toBe(false)

    // Connecting it (Manage DNS) moves it into the domain rows: no duplicate.
    // The account's own verified website on it proves control at once.
    const conn = await connect(alice, zone)
    expect(conn.status).toBe(201)
    expect((await conn.json()).verified).toBe(true)
    const after = await (await list(alice)).json()
    expect(after.websiteDomains.some((w: { name: string }) => w.name === zone)).toBe(false)
    expect(after.domains.filter((d: { name: string }) => d.name === zone)).toHaveLength(1)
  })
})

describe('GET /api/domains?check=', () => {
  it('reports a hostname a website already uses, naming the own site', async () => {
    const site = await makeProject(alice.id, { name: 'Bakery site' })
    const used = host('used')
    await db.websiteDomain.create({ data: { projectId: site.id, domain: used } })
    const own = await (await check(alice, used)).json()
    expect(own.inUse).toBe(true)
    expect(own.message).toContain('already used by another website')
    expect(own.ownSite).toBe('Bakery site')

    const other = await (await check(bob, used)).json()
    expect(other.inUse).toBe(true)
    expect(other.ownSite).toBeNull()
    expect(other.message).not.toContain('Bakery')

    const free = await (await check(alice, host('free'))).json()
    expect(free).toMatchObject({ valid: true, inUse: false })
  })
})
