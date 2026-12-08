/**
 * DNS editor records (lib/dns-records): validation of every record type the
 * editor offers, multi-label / underscore names, and the replace-set diff
 * that makes deletions and edits persist without duplicates.
 * Plus the pure renewal rules (registry 10-year cap, reminder stages).
 */
import { describe, it, expect } from 'bun:test'
import {
  validateDnsRecord,
  validateRecordSet,
  diffRecordSets,
  normaliseRecordName,
  toPdnsContent,
  comparablePdnsContent,
  type StoredDnsRecord,
  type NormalizedDnsRecord,
} from '@/lib/dns-records'
import { maxRenewYears } from '@/lib/domain-checkout'
import { reminderStage } from '@/lib/domain-renewals'

const Z = 'example.com'
const ok = (r: Record<string, unknown>) => {
  const v = validateDnsRecord(r, Z)
  if (!v.ok) throw new Error(v.error)
  return v.record
}
const bad = (r: Record<string, unknown>) => {
  const v = validateDnsRecord(r, Z)
  expect(v.ok).toBe(false)
  return v.ok ? '' : v.error
}

describe('record names', () => {
  it('accepts multi-label and underscore names, relative or fully qualified', () => {
    for (const [input, want] of [
      ['@', '@'], ['', '@'], ['example.com', '@'], ['example.com.', '@'],
      ['www', 'www'], ['_dmarc', '_dmarc'], ['default._domainkey', 'default._domainkey'],
      ['mail._domainkey.example.com', 'mail._domainkey'], ['_sip._tcp', '_sip._tcp'],
      ['blog.dev', 'blog.dev'], ['*', '*'], ['*.app', '*.app'], ['WWW', 'www'],
    ] as const) {
      expect(normaliseRecordName(input, Z)).toBe(want)
    }
  })

  it('rejects malformed names', () => {
    for (const n of ['-bad', 'a..b', 'a.*', 'sp ace', 'x'.repeat(64), 'bad-']) {
      expect(normaliseRecordName(n, Z)).toBeNull()
    }
  })
})

describe('record values', () => {
  it('A needs a real IPv4', () => {
    expect(ok({ type: 'A', name: '@', value: '203.0.113.10' }).value).toBe('203.0.113.10')
    bad({ type: 'A', name: '@', value: '999.1.1.1' })
    bad({ type: 'A', name: '@', value: '1.2.3' })
  })

  it('AAAA uses a real IPv6 parser', () => {
    expect(ok({ type: 'AAAA', name: '@', value: '2001:DB8::1' }).value).toBe('2001:db8::1')
    expect(ok({ type: 'AAAA', name: 'v6', value: '::ffff:192.0.2.1' }).type).toBe('AAAA')
    for (const v of ['::::', 'abcd', '2001:db8::g', '1:2:3:4:5:6:7:8:9', 'fe80::1%eth0']) {
      bad({ type: 'AAAA', name: '@', value: v })
    }
  })

  it('SRV accepts "priority weight port target" or priority in its own field', () => {
    const a = ok({ type: 'SRV', name: '_sip._tcp', value: '10 5 5060 sip.example.net.' })
    expect(a).toMatchObject({ priority: 10, value: '5 5060 sip.example.net' })
    const b = ok({ type: 'SRV', name: '_sip._tcp', value: '5 5060 sip.example.net', priority: 10 })
    expect(b).toMatchObject({ priority: 10, value: '5 5060 sip.example.net' })
    expect(toPdnsContent(a)).toBe('10 5 5060 sip.example.net.')
    bad({ type: 'SRV', name: '_sip._tcp', value: '10 5 99999 sip.example.net' })
    bad({ type: 'SRV', name: '_sip._tcp', value: 'sip.example.net' })
    bad({ type: 'SRV', name: 'sip', value: '10 5 5060 sip.example.net' })
  })

  it('CAA and NS are real types; NS only delegates subdomains; no CNAME at the apex', () => {
    expect(ok({ type: 'CAA', name: '@', value: '0 issue letsencrypt.org' }).value).toBe('0 issue "letsencrypt.org"')
    bad({ type: 'CAA', name: '@', value: '0 bogus "x"' })
    expect(ok({ type: 'NS', name: 'dev', value: 'ns1.other.net.' }).value).toBe('ns1.other.net')
    expect(bad({ type: 'NS', name: '@', value: 'ns1.other.net' })).toMatch(/Nameservers tab/)
    expect(bad({ type: 'CNAME', name: '@', value: 'x.example.net' })).toMatch(/cannot be used at the domain itself/)
  })

  it('MX needs a priority; TXT is unquoted and single-line; TTL bounded', () => {
    expect(ok({ type: 'MX', name: '@', value: 'mail.example.com.', priority: 10 })).toMatchObject({ value: 'mail.example.com', priority: 10 })
    bad({ type: 'MX', name: '@', value: 'mail.example.com' })
    expect(ok({ type: 'TXT', name: '_dmarc', value: '"v=DMARC1; p=none"' }).value).toBe('v=DMARC1; p=none')
    bad({ type: 'TXT', name: '@', value: 'a\nb' })
    bad({ type: 'A', name: '@', value: '1.1.1.1', ttl: 10 })
    bad({ type: 'PTR', name: '@', value: 'x' })
  })

  it("the panel's own Email DNS records validate", () => {
    const set = validateRecordSet(
      [
        { type: 'MX', name: '@', value: 'mail.apsamo.com', ttl: 3600, priority: 10 },
        { type: 'TXT', name: '@', value: 'v=spf1 mx a:mail.apsamo.com ~all', ttl: 3600, priority: null },
        { type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com', ttl: 3600, priority: null },
        { type: 'TXT', name: 'mail._domainkey', value: 'v=DKIM1; k=rsa; p=' + 'A'.repeat(380), ttl: 3600, priority: null },
        { type: 'CNAME', name: 'autodiscover', value: 'mail.apsamo.com', ttl: 3600, priority: null },
        { type: 'CNAME', name: 'autoconfig', value: 'mail.apsamo.com', ttl: 3600, priority: null },
      ],
      Z
    )
    expect(set.ok).toBe(true)
    if (set.ok) expect(set.records).toHaveLength(6)
  })

  it('a whole set is all-or-nothing, collapses exact duplicates and refuses CNAME conflicts', () => {
    const bad1 = validateRecordSet([{ type: 'A', name: '@', value: '1.1.1.1' }, { type: 'AAAA', name: '@', value: 'nope' }], Z)
    expect(bad1.ok).toBe(false)
    if (!bad1.ok) expect(bad1.index).toBe(1)
    const dup = validateRecordSet([{ type: 'A', name: 'www', value: '1.1.1.1' }, { type: 'A', name: 'WWW', value: '1.1.1.1' }], Z)
    expect(dup.ok && dup.records.length).toBe(1)
    const clash = validateRecordSet([{ type: 'CNAME', name: 'www', value: 'a.example.net' }, { type: 'A', name: 'www', value: '1.1.1.1' }], Z)
    expect(clash.ok).toBe(false)
  })
})

describe('replace-set diff', () => {
  const rec = (over: Partial<NormalizedDnsRecord>): NormalizedDnsRecord => ({
    type: 'A', name: '@', value: '1.1.1.1', ttl: 3600, priority: null, proxied: false, ...over,
  })
  const stored: StoredDnsRecord[] = [
    { id: 'a', ...rec({}) },
    { id: 'b', ...rec({ type: 'CNAME', name: 'www', value: 'example.com' }) },
    { id: 'c', ...rec({ type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none' }) },
  ]

  it('saving the same set changes nothing', () => {
    const d = diffRecordSets(stored, stored.map(({ id: _id, ...r }) => r))
    expect(d.create).toHaveLength(0)
    expect(d.remove).toHaveLength(0)
    expect(d.update).toHaveLength(0)
  })

  it('a deleted record is removed', () => {
    const d = diffRecordSets(stored, [rec({}), rec({ type: 'CNAME', name: 'www', value: 'example.com' })])
    expect(d.remove.map((r) => r.id)).toEqual(['c'])
    expect(d.create).toHaveLength(0)
  })

  it('an edited record replaces the old one (no duplicate); a TTL edit is an update', () => {
    const d = diffRecordSets(stored, [
      rec({ value: '2.2.2.2' }),
      rec({ type: 'CNAME', name: 'www', value: 'example.com', ttl: 600 }),
      rec({ type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none' }),
    ])
    expect(d.remove.map((r) => r.id)).toEqual(['a'])
    expect(d.create.map((r) => r.value)).toEqual(['2.2.2.2'])
    expect(d.update).toEqual([expect.objectContaining({ id: 'b', ttl: 600 })])
  })

  it('stored duplicates are cleaned up', () => {
    const d = diffRecordSets([...stored, { id: 'a2', ...rec({}) }], stored.map(({ id: _id, ...r }) => r))
    expect(d.remove.map((r) => r.id)).toEqual(['a2'])
  })

  it('PowerDNS content round-trips for comparison', () => {
    const txt = rec({ type: 'TXT', name: '@', value: 'x'.repeat(300) })
    expect(comparablePdnsContent('TXT', toPdnsContent(txt))).toBe('x'.repeat(300))
    const mx = rec({ type: 'MX', value: 'mail.example.com', priority: 10 })
    expect(comparablePdnsContent('MX', toPdnsContent(mx))).toBe(comparablePdnsContent('MX', '10 MAIL.example.com.'))
  })
})

describe('renewal rules', () => {
  const now = new Date('2026-01-01T00:00:00Z')
  const inYears = (y: number) => new Date(now.getTime() + y * 365.25 * 24 * 3600 * 1000)

  it('caps renewals at 10 years minus the time already registered', () => {
    expect(maxRenewYears(inYears(0.5), now)).toBe(9)
    expect(maxRenewYears(inYears(1), now)).toBe(9)
    expect(maxRenewYears(inYears(2.4), now)).toBe(7)
    expect(maxRenewYears(inYears(9.5), now)).toBe(0)
    expect(maxRenewYears(null, now)).toBe(9)
  })

  it('reminds at 30, 7 and 1 day(s)', () => {
    expect(reminderStage(45)).toBeNull()
    expect(reminderStage(30)).toBe(30)
    expect(reminderStage(8)).toBe(30)
    expect(reminderStage(7)).toBe(7)
    expect(reminderStage(2)).toBe(7)
    expect(reminderStage(1)).toBe(1)
    expect(reminderStage(-1)).toBeNull()
  })
})
