/**
 * Email DNS publishing for customer zones on our nameservers.
 *
 * Live case this guards: a customer domain on our PowerDNS had A, MX and SPF
 * but no DKIM (Mailcow held a 2048-bit key), no DMARC and no autodiscover, so
 * its mail went out unsigned. The planner must create what is missing, fix a
 * DKIM key that differs from Mailcow's, and never touch a record the customer
 * set to something else. No network: PowerDNS and Mailcow are injected.
 */
import { describe, it, expect } from 'bun:test'
import {
  planEmailDnsChanges,
  publishEmailDnsForDomain,
  type EmailDnsDeps,
} from '@/lib/email-dns-publish'
import { fromTxtContent, toTxtContent, type ZoneRecord } from '@/lib/dns-zones'
import { dmarcRecordValue, generateEmailDnsRecords } from '@/lib/email-dns'

const D = 'qansorobad.so'
const HOST = 'mail.apsamo.com'
const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'x'.repeat(340) + 'IDAQAB'
const DKIM_TXT = `v=DKIM1;k=rsa;t=s;s=email;p=${KEY}`

/** The live zone: A, MX, SPF only. */
const liveZone: ZoneRecord[] = [
  { name: D, type: 'A', content: '203.0.113.10' },
  { name: D, type: 'MX', content: `10 ${HOST}.` },
  { name: D, type: 'TXT', content: `"v=spf1 mx a:${D} ~all"` },
  { name: D, type: 'NS', content: 'ns1.apsamo.com.' },
]

const input = (over: Partial<Parameters<typeof planEmailDnsChanges>[1]> = {}) => ({
  domain: D,
  mailHost: HOST,
  dkim: { selector: 'mail', value: DKIM_TXT },
  postmasterExists: false,
  ...over,
})

describe('TXT content helpers', () => {
  it('splits long values into 255-byte strings and joins them back', () => {
    const content = toTxtContent(DKIM_TXT)
    const parts = content.match(/"[^"]*"/g)!
    expect(parts.length).toBe(Math.ceil(DKIM_TXT.length / 255))
    for (const p of parts) expect(p.length - 2).toBeLessThanOrEqual(255)
    expect(fromTxtContent(content)).toBe(DKIM_TXT)
  })

  it('round-trips quotes and backslashes', () => {
    const v = 'a "quoted" \\ value'
    expect(fromTxtContent(toTxtContent(v))).toBe(v)
  })
})

describe('planEmailDnsChanges', () => {
  it('creates DKIM, DMARC, autodiscover and autoconfig on the live zone', () => {
    const plan = planEmailDnsChanges(liveZone, input())
    const byKind = Object.fromEntries(plan.changes.map((c) => [c.kind, c]))
    expect(Object.keys(byKind).sort()).toEqual(['autoconfig', 'autodiscover', 'dkim', 'dmarc'])

    expect(byKind.dkim).toMatchObject({ name: `mail._domainkey.${D}`, type: 'TXT', action: 'create' })
    expect(fromTxtContent(byKind.dkim.contents[0])).toBe(DKIM_TXT)

    // No postmaster@ mailbox: monitoring-only policy without reports.
    expect(byKind.dmarc).toMatchObject({ name: `_dmarc.${D}`, type: 'TXT', action: 'create' })
    expect(fromTxtContent(byKind.dmarc.contents[0])).toBe('v=DMARC1; p=none')

    expect(byKind.autodiscover).toMatchObject({ name: `autodiscover.${D}`, type: 'CNAME', contents: [`${HOST}.`] })
    expect(byKind.autoconfig).toMatchObject({ name: `autoconfig.${D}`, type: 'CNAME', contents: [`${HOST}.`] })
  })

  it('uses quarantine with reports when postmaster@ can receive them', () => {
    const plan = planEmailDnsChanges(liveZone, input({ postmasterExists: true }))
    const dmarc = plan.changes.find((c) => c.kind === 'dmarc')!
    expect(fromTxtContent(dmarc.contents[0])).toBe(`v=DMARC1; p=quarantine; rua=mailto:postmaster@${D}`)
  })

  it('is idempotent: a zone that already has everything gets no changes', () => {
    const first = planEmailDnsChanges(liveZone, input())
    const after: ZoneRecord[] = [
      ...liveZone,
      ...first.changes.flatMap((c) => c.contents.map((content) => ({ name: c.name, type: c.type, content }))),
    ]
    const second = planEmailDnsChanges(after, input())
    expect(second.changes).toEqual([])
    expect(second.kept.every((k) => k.reason === 'already_published')).toBe(true)
  })

  it('replaces a DKIM record whose key differs from Mailcow, keeping other TXT values there', () => {
    const zone: ZoneRecord[] = [
      ...liveZone,
      { name: `mail._domainkey.${D}`, type: 'TXT', content: toTxtContent('v=DKIM1;k=rsa;p=OLDKEY') },
      { name: `mail._domainkey.${D}`, type: 'TXT', content: '"some-verification=abc"' },
    ]
    const dkim = planEmailDnsChanges(zone, input()).changes.find((c) => c.kind === 'dkim')!
    expect(dkim.action).toBe('update')
    expect(dkim.contents).toContain('"some-verification=abc"')
    expect(dkim.contents.map(fromTxtContent)).toContain(DKIM_TXT)
    expect(dkim.contents.map(fromTxtContent).some((v) => v.includes('OLDKEY'))).toBe(false)
  })

  it('treats the same key in a different textual form as already published', () => {
    const zone: ZoneRecord[] = [
      ...liveZone,
      { name: `mail._domainkey.${D}`, type: 'TXT', content: toTxtContent(`v=DKIM1; k=rsa; p=${KEY}`) },
    ]
    const plan = planEmailDnsChanges(zone, input())
    expect(plan.changes.find((c) => c.kind === 'dkim')).toBeUndefined()
    expect(plan.kept).toContainEqual({ kind: 'dkim', name: `mail._domainkey.${D}`, reason: 'already_published' })
  })

  it("never overwrites the customer's own DMARC or autodiscover", () => {
    const zone: ZoneRecord[] = [
      ...liveZone,
      { name: `_dmarc.${D}`, type: 'TXT', content: '"v=DMARC1; p=reject; rua=mailto:dmarc@example.org"' },
      { name: `autodiscover.${D}`, type: 'CNAME', content: 'autodiscover.outlook.com.' },
      { name: `autoconfig.${D}`, type: 'A', content: '198.51.100.7' },
    ]
    const plan = planEmailDnsChanges(zone, input({ postmasterExists: true }))
    expect(plan.changes.map((c) => c.kind)).toEqual(['dkim'])
    expect(plan.kept).toContainEqual({ kind: 'dmarc', name: `_dmarc.${D}`, reason: 'customer_value_kept' })
    expect(plan.kept).toContainEqual({ kind: 'autodiscover', name: `autodiscover.${D}`, reason: 'customer_value_kept' })
    expect(plan.kept).toContainEqual({ kind: 'autoconfig', name: `autoconfig.${D}`, reason: 'customer_value_kept' })
  })

  it('leaves a CNAME-delegated DKIM alone and then does not publish DMARC', () => {
    const zone: ZoneRecord[] = [
      ...liveZone,
      { name: `mail._domainkey.${D}`, type: 'CNAME', content: 'mail.dkim.example.net.' },
    ]
    const plan = planEmailDnsChanges(zone, input())
    expect(plan.changes.map((c) => c.kind).sort()).toEqual(['autoconfig', 'autodiscover'])
    expect(plan.kept).toContainEqual({ kind: 'dkim', name: `mail._domainkey.${D}`, reason: 'cname_present' })
  })

  it('does not publish DMARC without a DKIM key', () => {
    const plan = planEmailDnsChanges(liveZone, input({ dkim: null }))
    expect(plan.changes.map((c) => c.kind).sort()).toEqual(['autoconfig', 'autodiscover'])
    expect(plan.kept.map((k) => k.reason)).toContain('no_dkim_key')
  })

  it('keeps a non-DMARC TXT value at _dmarc when adding the policy', () => {
    const zone: ZoneRecord[] = [...liveZone, { name: `_dmarc.${D}`, type: 'TXT', content: '"note"' }]
    const dmarc = planEmailDnsChanges(zone, input()).changes.find((c) => c.kind === 'dmarc')!
    expect(dmarc.contents[0]).toBe('"note"')
    expect(dmarc.contents).toHaveLength(2)
  })
})

/** Fake PowerDNS + Mailcow, recording writes. */
function fakeDeps(over: Partial<EmailDnsDeps> = {}) {
  const writes: Array<{ zone: string; rrsets: Array<{ name: string; type: string; contents: string[] }> }> = []
  const lines: string[] = []
  const deps: Partial<EmailDnsDeps> = {
    dnsConfigured: () => true,
    mailcowConfigured: () => true,
    zoneExists: async (d) => d === D,
    getZoneRecords: async () => liveZone,
    replaceRecordSets: async (zone, rrsets) => {
      writes.push({ zone, rrsets })
      return { ok: true, detail: 'ok' }
    },
    getDkim: async () => ({ inMailcow: true, dkim: { selector: 'mail', value: DKIM_TXT } }),
    createDkim: async () => null,
    postmasterExists: async () => false,
    mailHost: HOST,
    platformDomain: 'apsamo.com',
    log: (l) => lines.push(l),
    ...over,
  }
  return { deps, writes, lines }
}

describe('publishEmailDnsForDomain', () => {
  it('writes the missing records for a hosted zone and logs what changed', async () => {
    const { deps, writes, lines } = fakeDeps()
    const r = await publishEmailDnsForDomain('QansoroBad.so.', deps)
    expect(r.status).toBe('published')
    expect(writes).toHaveLength(1)
    expect(writes[0].zone).toBe(D)
    expect(writes[0].rrsets.map((s) => s.name).sort()).toEqual(
      [`_dmarc.${D}`, `autoconfig.${D}`, `autodiscover.${D}`, `mail._domainkey.${D}`].sort()
    )
    expect(lines.join('\n')).toContain(`created TXT mail._domainkey.${D}`)
    // The key itself is not written to the log.
    expect(lines.join('\n')).not.toContain(KEY)
  })

  it('creates the DKIM key in Mailcow when there is none, then publishes it', async () => {
    let created = 0
    const { deps, writes } = fakeDeps({
      getDkim: async () => ({ inMailcow: true, dkim: null }),
      createDkim: async () => {
        created++
        return { selector: 'mail', value: DKIM_TXT }
      },
    })
    const r = await publishEmailDnsForDomain(D, deps)
    expect(created).toBe(1)
    expect(r.changes.map((c) => c.kind)).toContain('dkim')
    expect(writes[0].rrsets.some((s) => s.name === `mail._domainkey.${D}`)).toBe(true)
  })

  it('skips zones we do not host, domains Mailcow does not know, and the platform domain', async () => {
    const notOurs = fakeDeps()
    expect((await publishEmailDnsForDomain('elsewhere.example', notOurs.deps)).reason).toBe('zone_not_hosted')
    expect(notOurs.writes).toHaveLength(0)

    const notMail = fakeDeps({ getDkim: async () => ({ inMailcow: false, dkim: null }) })
    expect((await publishEmailDnsForDomain(D, notMail.deps)).reason).toBe('not_a_mailcow_domain')
    expect(notMail.writes).toHaveLength(0)

    const platform = fakeDeps({ zoneExists: async () => true })
    expect((await publishEmailDnsForDomain('apsamo.com', platform.deps)).reason).toBe('platform_domain')
    expect(platform.writes).toHaveLength(0)
  })

  it('does nothing without PowerDNS or a real Mailcow (no fake keys in DNS)', async () => {
    const a = fakeDeps({ dnsConfigured: () => false })
    expect((await publishEmailDnsForDomain(D, a.deps)).status).toBe('skipped')
    const b = fakeDeps({ mailcowConfigured: () => false })
    expect((await publishEmailDnsForDomain(D, b.deps)).reason).toBe('mailcow_not_configured')
    expect(a.writes.length + b.writes.length).toBe(0)
  })

  it('reports a write failure instead of throwing', async () => {
    const { deps } = fakeDeps({ replaceRecordSets: async () => ({ ok: false, detail: 'HTTP 422' }) })
    const r = await publishEmailDnsForDomain(D, deps)
    expect(r.status).toBe('error')
    expect(r.reason).toContain('422')
  })

  it('reports a Mailcow lookup failure instead of throwing', async () => {
    const { deps, writes } = fakeDeps({
      getDkim: async () => {
        throw new Error('403 not allowed from this IP')
      },
    })
    const r = await publishEmailDnsForDomain(D, deps)
    expect(r.status).toBe('error')
    expect(writes).toHaveLength(0)
  })
})

describe('records shown for domains NOT on our nameservers', () => {
  it('lists DKIM, DMARC and autodiscover/autoconfig with the right names', () => {
    const r = generateEmailDnsRecords(D, HOST, undefined, 'mail', undefined, { selector: 'mail', publicKey: DKIM_TXT })
    expect(r.dkim.name).toBe('mail._domainkey')
    expect(r.dkim.value).toContain(`p=${KEY}`)
    expect(r.dmarc).toEqual({ type: 'TXT', name: '_dmarc', value: dmarcRecordValue(D) })
    expect(r.dmarc.value).toBe(`v=DMARC1; p=quarantine; rua=mailto:postmaster@${D}`)
    expect(r.autodiscover).toEqual({ type: 'CNAME', name: 'autodiscover', value: `${HOST}.` })
    expect(r.autoconfig).toEqual({ type: 'CNAME', name: 'autoconfig', value: `${HOST}.` })
  })
})
