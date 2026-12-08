/**
 * Domains & DNS hardening, against a real (test) database:
 *
 *   - ownership: an external connection is an unproven claim until DNS (TXT
 *     or delegation) or the account's own website proves it; only proven or
 *     registrar-managed rows count as owned; the claim sweep backfills legacy
 *     rows with evidence, downgrades the rest and expires stale claims;
 *   - DNS: the editor's save is a replace-set (deletions and edits persist,
 *     no duplicates), published to PowerDNS for hosted zones and refused for
 *     unverified / not-hosted domains;
 *   - renewals: the expiry sweep reminds once per stage, emits domain.expiring,
 *     raises ONE paid renewal order per expiry and settles it from credit;
 *   - smaller rules: EPP password + lock, unlock confirmation, nameserver
 *     duplicates, 404 for other tenants, verified email for renew, domain limit.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
process.env.DOMAIN_VERIFY_DNS = 'off'
import bcrypt from 'bcryptjs'
import { db } from '@/lib/db'
import { generateToken } from '@/lib/auth'
import {
  isDomainOwnedInPanel,
  proveDomainControl,
  sweepDomainClaims,
  verificationRecord,
  CLAIM_TTL_DAYS,
  type DnsProbe,
} from '@/lib/domain-verification'
import { connectExternalDomain } from '@/lib/connect-external-domain'
import { saveDomainDnsRecords, type DomainDnsDeps } from '@/lib/domain-dns'
import { validateRecordSet } from '@/lib/dns-records'
import type { ZoneRecord } from '@/lib/dns-zones'
import { runDomainExpirySweep } from '@/lib/domain-renewals'
import { checkLimit } from '@/lib/plan-limits'
import * as dnsRoute from '@/app/api/domains/[id]/dns/route'
import * as authCodeRoute from '@/app/api/domains/[id]/auth-code/route'
import * as lockRoute from '@/app/api/domains/[id]/lock/route'
import * as nsRoute from '@/app/api/domains/[id]/nameservers/route'
import * as renewRoute from '@/app/api/domains/renew/route'
import * as domainRoute from '@/app/api/domains/[id]/route'
import { makeUser, makeProject, makePlan, authed, params, uid, DAY } from './helpers'

const TLD = '.dnshard'
const host = (tag: string) => `${uid(tag).toLowerCase()}${TLD}`

const noDns: DnsProbe = { resolveTxt: async () => [], delegatedToUs: async () => false }
const txtProbe = (map: Record<string, string[]>): DnsProbe => ({
  resolveTxt: async (h) => map[h] ?? [],
  delegatedToUs: async () => false,
})

beforeAll(async () => {
  await db.domainPrice.deleteMany({ where: { tld: TLD } })
  await db.domainPrice.create({
    data: { tld: TLD, wholesale: 10, markup: 2, registration: 12, renewal: 12, transfer: 12, currency: 'USD', active: true },
  })
})

async function managedDomain(userId: string, extra: Record<string, unknown> = {}) {
  return db.domain.create({
    data: {
      userId, name: host('mng'), status: 'active', registrar: 'dynadot', provider: 'dynadot',
      externalId: uid('DYN'), locked: true, autoRenew: true, ...extra,
    },
  })
}

// ─── Ownership ──────────────────────────────────────────────────────────────

describe('external domain claims', () => {
  it('a new connection is unproven and not owned; the TXT record proves it', async () => {
    const u = await makeUser('claim-txt')
    const name = host('txt')
    const r = await connectExternalDomain({ userId: u.id, domain: name, probe: noDns })
    expect(r.ok && r.verified).toBe(false)
    expect(await isDomainOwnedInPanel(u.id, name)).toBe(false)

    const rec = verificationRecord(u.id, name)
    const proof = await proveDomainControl(u.id, name, { probe: txtProbe({ [rec.host]: [rec.value] }) })
    expect(proof).toMatchObject({ verified: true, method: 'dns-txt' })
    // Another user's token at the same name proves nothing for them.
    const other = await makeUser('claim-other')
    expect((await proveDomainControl(other.id, name, { probe: txtProbe({ [rec.host]: [rec.value] }) })).verified).toBe(false)
  })

  it('connect verifies at once when the TXT record is already published', async () => {
    const u = await makeUser('claim-pre')
    const name = host('pre')
    const rec = verificationRecord(u.id, name)
    const r = await connectExternalDomain({ userId: u.id, domain: name, probe: txtProbe({ [rec.host]: [rec.value] }) })
    expect(r.ok && r.verified).toBe(true)
    expect(await isDomainOwnedInPanel(u.id, name)).toBe(true)
  })

  it('delegation to our nameservers proves control only when no other account references the zone', async () => {
    const a = await makeUser('ns-a')
    const b = await makeUser('ns-b')
    const name = host('ns')
    const delegated: DnsProbe = { resolveTxt: async () => [], delegatedToUs: async () => true }
    expect((await proveDomainControl(a.id, name, { probe: delegated })).verified).toBe(true)
    const site = await makeProject(b.id)
    await db.websiteDomain.create({ data: { projectId: site.id, domain: `www.${name}`, verified: false } })
    expect((await proveDomainControl(a.id, name, { probe: delegated })).verified).toBe(false)
  })

  it('a verified claimant takes over an unproven claim; mail-carrying rows are never displaced', async () => {
    const squatter = await makeUser('squat')
    const owner = await makeUser('real-owner')
    const name = host('take')
    await connectExternalDomain({ userId: squatter.id, domain: name, probe: noDns })
    const rec = verificationRecord(owner.id, name)
    const r = await connectExternalDomain({ userId: owner.id, domain: name, probe: txtProbe({ [rec.host]: [rec.value] }) })
    expect(r.ok && r.tookOver).toBe(true)
    expect(r.ok && r.verified).toBe(true)
    const row = await db.domain.findUniqueOrThrow({ where: { name } })
    expect(row.userId).toBe(owner.id)

    const mailName = host('mail')
    await db.domain.create({
      data: { userId: squatter.id, name: mailName, status: 'pending_verification', provider: 'external', emailHosted: true },
    })
    const blocked = await connectExternalDomain({ userId: owner.id, domain: mailName, probe: noDns })
    expect(blocked.ok).toBe(false)
  })

  it('the claim sweep backfills evidence-backed legacy rows, downgrades the rest, expires stale claims', async () => {
    const u = await makeUser('sweep')
    const live = host('live')
    const bare = host('bare')
    const stale = host('stale')
    const site = await makeProject(u.id)
    await db.websiteDomain.create({ data: { projectId: site.id, domain: live, verified: true, sslStatus: 'issued' } })
    const liveRow = await db.domain.create({ data: { userId: u.id, name: live, status: 'active', provider: 'external' } })
    const bareRow = await db.domain.create({ data: { userId: u.id, name: bare, status: 'active', provider: 'external' } })
    const staleRow = await db.domain.create({
      data: {
        userId: u.id, name: stale, status: 'pending_verification', provider: 'external',
        verification: { create: { verificationCode: 'x', verified: false, createdAt: new Date(Date.now() - (CLAIM_TTL_DAYS + 1) * DAY) } },
      },
    })

    // Legacy live row counts as owned even before the sweep (evidence).
    expect(await isDomainOwnedInPanel(u.id, live)).toBe(true)
    expect(await isDomainOwnedInPanel(u.id, bare)).toBe(false)

    for (let i = 0; i < 20; i++) {
      await sweepDomainClaims({ probe: noDns, batch: 200 })
      const done =
        (await db.domain.findUnique({ where: { id: liveRow.id }, include: { verification: true } }))?.verification?.verified &&
        (await db.domain.findUnique({ where: { id: bareRow.id } }))?.status === 'pending_verification' &&
        !(await db.domain.findUnique({ where: { id: staleRow.id } }))
      if (done) break
    }
    const l = await db.domain.findUniqueOrThrow({ where: { id: liveRow.id }, include: { verification: true } })
    expect(l.status).toBe('active')
    expect(l.verification?.verified).toBe(true)
    const b = await db.domain.findUniqueOrThrow({ where: { id: bareRow.id }, include: { verification: true } })
    expect(b.status).toBe('pending_verification')
    expect(b.verification?.verified).toBe(false)
    expect(await db.domain.findUnique({ where: { id: staleRow.id } })).toBeNull()
  })

  it('removing a domain: external only, refused while a website uses it', async () => {
    const u = await makeUser('remove')
    const name = host('rm')
    const row = await db.domain.create({ data: { userId: u.id, name, status: 'pending_verification', provider: 'external' } })
    const site = await makeProject(u.id)
    const wd = await db.websiteDomain.create({ data: { projectId: site.id, domain: `shop.${name}` } })
    const del = (id: string) => domainRoute.DELETE(authed(u.token, `/api/domains/${id}`, { method: 'DELETE' }), params({ id }))
    expect((await del(row.id)).status).toBe(409)
    await db.websiteDomain.delete({ where: { id: wd.id } })
    expect((await del(row.id)).status).toBe(200)
    expect(await db.domain.findUnique({ where: { id: row.id } })).toBeNull()

    const managed = await managedDomain(u.id)
    expect((await del(managed.id)).status).toBe(409)
  })
})

// ─── DNS ────────────────────────────────────────────────────────────────────

/** In-memory PowerDNS. */
function fakePdns(zone: string, initial: ZoneRecord[] = []) {
  let records = [...initial]
  const deps: DomainDnsDeps = {
    dnsConfigured: () => true,
    zoneExists: async (z) => z === zone,
    getZoneRecords: async () => records.map((r) => ({ ...r })),
    replaceRecordSets: async (_z, sets) => {
      for (const s of sets) {
        records = records.filter((r) => !(r.name === s.name && r.type === s.type))
        for (const c of s.contents) records.push({ name: s.name, type: s.type, content: c, ttl: s.ttl })
      }
      return { ok: true, detail: 'ok' }
    },
    deleteRecordSets: async (_z, sets) => {
      records = records.filter((r) => !sets.some((s) => s.name === r.name && s.type === r.type))
      return { ok: true, detail: 'ok' }
    },
    registrarApply: async () => {
      throw new Error('registrar must not be called for a hosted zone')
    },
  }
  return { deps, get: () => records }
}

describe('DNS editor save (replace-set)', () => {
  it('publishes to the hosted zone, persists deletions and edits, never duplicates', async () => {
    const u = await makeUser('dns-hosted')
    const name = host('zone')
    const d = await db.domain.create({
      data: { userId: u.id, name, status: 'active', provider: 'external', verification: { create: { verificationCode: 'x', verified: true } } },
    })
    const keep: ZoneRecord = { name: `old.${name}`, type: 'A', content: '9.9.9.9', ttl: 3600 }
    const pdns = fakePdns(name, [keep])
    const set = (records: unknown[]) => {
      const v = validateRecordSet(records, name)
      if (!v.ok) throw new Error(v.error)
      return v.records
    }

    const first = await saveDomainDnsRecords(d, set([
      { type: 'A', name: '@', value: '1.1.1.1' },
      { type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none' },
      { type: 'SRV', name: '_sip._tcp', value: '10 5 5060 sip.example.net' },
      { type: 'CAA', name: '@', value: '0 issue "letsencrypt.org"' },
    ]), pdns.deps)
    expect(first).toMatchObject({ ok: true, published: true, target: 'hosted' })
    expect(await db.dnsRecord.count({ where: { domainId: d.id } })).toBe(4)
    expect(pdns.get().some((r) => r.name === `_sip._tcp.${name}` && r.content === '10 5 5060 sip.example.net.')).toBe(true)

    // Same set again: nothing to publish, nothing duplicated.
    const again = await saveDomainDnsRecords(d, set([
      { type: 'A', name: '@', value: '1.1.1.1' },
      { type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none' },
      { type: 'SRV', name: '_sip._tcp', value: '10 5 5060 sip.example.net' },
      { type: 'CAA', name: '@', value: '0 issue "letsencrypt.org"' },
    ]), pdns.deps)
    expect(again.published).toBe(false)
    expect(await db.dnsRecord.count({ where: { domainId: d.id } })).toBe(4)

    // Edit the A record, delete the TXT and the CAA.
    const edit = await saveDomainDnsRecords(d, set([
      { type: 'A', name: '@', value: '2.2.2.2' },
      { type: 'SRV', name: '_sip._tcp', value: '10 5 5060 sip.example.net' },
    ]), pdns.deps)
    expect(edit).toMatchObject({ ok: true, published: true, diff: { created: 1, removed: 3 } })
    const rows = await db.dnsRecord.findMany({ where: { domainId: d.id } })
    expect(rows.map((r) => `${r.type} ${r.value}`).sort()).toEqual(['A 2.2.2.2', 'SRV 5 5060 sip.example.net'])
    const zoneNow = pdns.get()
    expect(zoneNow.filter((r) => r.name === name && r.type === 'A').map((r) => r.content)).toEqual(['2.2.2.2'])
    expect(zoneNow.some((r) => r.type === 'TXT' || r.type === 'CAA')).toBe(false)
    // A record the panel never created is untouched.
    expect(zoneNow).toContainEqual(keep)
  })

  it('refuses unverified and not-hosted external domains without storing anything', async () => {
    const u = await makeUser('dns-refuse')
    const pending = await db.domain.create({ data: { userId: u.id, name: host('pend'), status: 'pending_verification', provider: 'external' } })
    const notHosted = await db.domain.create({
      data: { userId: u.id, name: host('elsewhere'), status: 'active', provider: 'external', verification: { create: { verificationCode: 'x', verified: true } } },
    })
    const put = (id: string, records: unknown[]) =>
      dnsRoute.PUT(authed(u.token, `/api/domains/${id}/dns`, { method: 'PUT', body: JSON.stringify({ records }) }), params({ id }))

    const r1 = await put(pending.id, [{ type: 'A', name: '@', value: '1.1.1.1' }])
    expect(r1.status).toBe(409)
    expect((await r1.json()).code).toBe('domain_unverified')

    const r2 = await put(notHosted.id, [{ type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none' }])
    expect(r2.status).toBe(409)
    const b2 = await r2.json()
    expect(b2.code).toBe('dns_not_hosted')
    expect(b2.published).toBe(false)
    expect(b2.error).toMatch(/nameservers/)
    expect(await db.dnsRecord.count({ where: { domainId: { in: [pending.id, notHosted.id] } } })).toBe(0)

    const r3 = await put(notHosted.id, [{ type: 'AAAA', name: '@', value: '2001:db8::zz' }])
    expect(r3.status).toBe(400)
    expect((await r3.json()).code).toBe('invalid_record')

    // Another tenant's domain: 404.
    const other = await makeUser('dns-other')
    const r4 = await dnsRoute.PUT(
      authed(other.token, `/api/domains/${notHosted.id}/dns`, { method: 'PUT', body: JSON.stringify({ records: [] }) }),
      params({ id: notHosted.id })
    )
    expect(r4.status).toBe(404)
  })
})

// ─── Renewals ───────────────────────────────────────────────────────────────

describe('domain expiry sweep', () => {
  const calls = () => {
    const c = {
      notify: [] as string[],
      email: [] as string[],
      webhook: [] as Array<{ event: string; data: Record<string, unknown> }>,
      fulfil: [] as string[],
    }
    return {
      c,
      deps: {
        notify: async (_u: string, title: string) => { c.notify.push(title) },
        email: async (_u: string, subject: string) => { c.email.push(subject) },
        webhook: (async (_u: string, event: string, data: Record<string, unknown>) => { c.webhook.push({ event, data }) }) as never,
        fulfil: async (inv: { id: string }) => { c.fulfil.push(inv.id) },
      },
    }
  }

  it('auto-renew on + enough credit: one order, paid from credit, fulfilled; reminders once', async () => {
    const u = await makeUser('renew-credit')
    await db.user.update({ where: { id: u.id }, data: { creditBalance: 50 } })
    const d = await managedDomain(u.id, { expiresAt: new Date(Date.now() + 20 * DAY), autoRenew: true })
    const { c, deps } = calls()

    const r1 = await runDomainExpirySweep(deps)
    expect(r1.ordersCreated).toBeGreaterThanOrEqual(1)
    const orders = await db.domainOrder.findMany({ where: { domainId: d.id, type: 'renew' }, include: { invoices: true } })
    expect(orders).toHaveLength(1)
    expect(orders[0].totalAmount).toBeGreaterThan(0)
    expect(orders[0].invoices[0].status).toBe('paid')
    expect(c.fulfil).toEqual([orders[0].invoices[0].id])
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).creditBalance).toBeCloseTo(50 - orders[0].totalAmount, 2)
    expect(c.webhook.filter((w) => w.event === 'domain.expiring' && (w.data.domain as { id: string }).id === d.id)).toHaveLength(1)

    // Second run: no second order, no second reminder.
    await runDomainExpirySweep(deps)
    expect(await db.domainOrder.count({ where: { domainId: d.id, type: 'renew' } })).toBe(1)
    expect(c.webhook.filter((w) => (w.data.domain as { id: string }).id === d.id)).toHaveLength(1)
  })

  it('no credit: invoice raised and left for the customer; auto-renew off: reminder only', async () => {
    const u = await makeUser('renew-unpaid')
    const on = await managedDomain(u.id, { expiresAt: new Date(Date.now() + 5 * DAY), autoRenew: true })
    const off = await managedDomain(u.id, { expiresAt: new Date(Date.now() + 5 * DAY), autoRenew: false })
    const { c, deps } = calls()
    await runDomainExpirySweep(deps)
    const order = await db.domainOrder.findFirstOrThrow({ where: { domainId: on.id }, include: { invoices: true } })
    expect(order.status).toBe('pending_payment')
    expect(order.invoices[0].status).toBe('pending')
    expect(c.fulfil).toHaveLength(0)
    expect(await db.domainOrder.count({ where: { domainId: off.id } })).toBe(0)
    const reminder = await db.domainLog.findFirst({ where: { domainId: off.id, action: 'expiry_reminder' } })
    expect(JSON.parse(reminder!.metadata!).stage).toBe(7)

    // The customer's own renewal supersedes the unpaid automatic invoice.
    await db.user.update({ where: { id: u.id }, data: { emailVerified: true } })
    const { createDomainOrder } = await import('@/lib/domain-checkout')
    await getManual()
    const manual = await createDomainOrder({
      userId: u.id, email: u.email, domain: on.name, years: 1, kind: 'renew', method: 'manual', domainId: on.id,
    })
    expect(manual.success).toBe(true)
    expect((await db.domainOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('cancelled')
    expect((await db.invoice.findUniqueOrThrow({ where: { id: order.invoices[0].id } })).status).toBe('void')
  })

  it('renewal years are capped at 10 minus the years already registered', async () => {
    const u = await makeUser('renew-cap')
    const d = await managedDomain(u.id, { expiresAt: new Date(Date.now() + 8.5 * 365.25 * DAY) })
    const { createDomainOrder } = await import('@/lib/domain-checkout')
    const r = await createDomainOrder({ userId: u.id, email: u.email, domain: d.name, years: 2, kind: 'renew', method: 'manual', domainId: d.id })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/at most 1 more year/)
  })
})

async function getManual() {
  const { getPaymentMethod } = await import('@/lib/payment-methods')
  await getPaymentMethod('manual')
  await db.paymentMethodSetting.updateMany({ where: { method: 'manual' }, data: { active: true } })
}

// ─── Smaller rules ──────────────────────────────────────────────────────────

describe('registrar controls', () => {
  it('EPP code needs the password, is rate limited, and needs the domain unlocked; other tenants get 404', async () => {
    const hash = await bcrypt.hash('correct horse', 4)
    const owner = await db.user.create({ data: { email: `${uid('epp')}@example.test`, name: 'epp', password: hash } })
    const token = generateToken({ userId: owner.id, email: owner.email, role: 'user' })
    const d = await managedDomain(owner.id, { locked: true })
    const post = (t: string, body: unknown) =>
      authCodeRoute.POST(authed(t, `/api/domains/${d.id}/auth-code`, { method: 'POST', body: JSON.stringify(body) }), params({ id: d.id }))

    expect((await post(token, {})).status).toBe(403)
    expect((await post(token, { password: 'wrong' })).status).toBe(403)
    expect((await post(token, { password: 'correct horse' })).status).toBe(409) // locked
    const stranger = await makeUser('epp-stranger')
    expect((await post(stranger.token, { password: 'x' })).status).toBe(404)
    // 3 attempts used above; 2 left this hour, then 429.
    await post(token, { password: 'wrong' })
    await post(token, { password: 'wrong' })
    expect((await post(token, { password: 'correct horse' })).status).toBe(429)
  })

  it('unlocking requires confirmation; nameservers are de-duplicated case-insensitively', async () => {
    const u = await makeUser('lock')
    const d = await managedDomain(u.id)
    const unlock = await lockRoute.PUT(
      authed(u.token, `/api/domains/${d.id}/lock`, { method: 'PUT', body: JSON.stringify({ locked: false }) }),
      params({ id: d.id })
    )
    expect(unlock.status).toBe(400)
    expect((await unlock.json()).errors[0].code).toBe('confirmation_required')

    const ns = await nsRoute.PUT(
      authed(u.token, `/api/domains/${d.id}/nameservers`, {
        method: 'PUT',
        body: JSON.stringify({ nameservers: ['NS1.Example.net', 'ns1.example.net.'] }),
      }),
      params({ id: d.id })
    )
    expect(ns.status).toBe(422)
    expect((await ns.json()).errors[0].code).toBe('duplicate_ns')

    const other = await makeUser('lock-other')
    const foreign = await lockRoute.PUT(
      authed(other.token, `/api/domains/${d.id}/lock`, { method: 'PUT', body: JSON.stringify({ locked: true }) }),
      params({ id: d.id })
    )
    expect(foreign.status).toBe(404)
  })

  it('renew needs a verified email; another tenant gets 404', async () => {
    const u = await makeUser('renew-email')
    const d = await managedDomain(u.id, { expiresAt: new Date(Date.now() + 100 * DAY) })
    const call = (t: string) =>
      renewRoute.POST(authed(t, '/api/domains/renew', { method: 'POST', body: JSON.stringify({ domainId: d.id, duration: 1 }) }))
    const res = await call(u.token)
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('email_not_verified')
    const other = await makeUser('renew-other')
    expect((await call(other.token)).status).toBe(404)
  })

  it('the domain limit counts registrations, not external connections', async () => {
    const u = await makeUser('limit')
    await managedDomain(u.id)
    await db.domain.create({ data: { userId: u.id, name: host('ext'), status: 'active', provider: 'external' } })
    await db.domain.create({ data: { userId: u.id, name: host('gone'), status: 'deleted', provider: 'dynadot', externalId: 'X' } })
    const plan = await makePlan({ maxDomains: 5 })
    await db.subscription.create({
      data: { userId: u.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY) },
    })
    expect((await checkLimit(u.id, 'domains')).used).toBe(1)
  })
})
