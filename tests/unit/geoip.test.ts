/**
 * The MaxMind DB reader behind Analytics countries (lib/geoip). A tiny
 * database is built here byte by byte, so the tests need no download. The
 * reader was also run against the real DB-IP Country Lite file (December
 * 2026): 8.8.8.8 → US, 89.58.2.127 → DE, 41.78.72.1 → SO, private → none.
 */
import { describe, it, expect } from 'bun:test'
import { MmdbReader, parseIp, decodeData, checkCountryDatabase, dbipCountryUrl } from '@/lib/geoip'
import { addEntry, emptyHour, mergeHourJson, parseCountries, type AccessEntry } from '@/lib/site-traffic'

// ── A minimal MaxMind DB writer (strings, uint32, maps; 24-bit records) ──
function enc(v: unknown): Buffer {
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8')
    return Buffer.concat([Buffer.from([(2 << 5) | b.length]), b])
  }
  if (typeof v === 'number') {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(v)
    return Buffer.concat([Buffer.from([(6 << 5) | 4]), b])
  }
  const entries = Object.entries(v as Record<string, unknown>)
  return Buffer.concat([Buffer.from([(7 << 5) | entries.length]), ...entries.flatMap(([k, x]) => [enc(k), enc(x)])])
}

/**
 * IPv4 database, depth 2: 0.0.0.0/1 → first record, 128.0.0.0/2 → second,
 * 192.0.0.0/2 → nothing.
 */
function tinyDb(recordA: unknown, recordB: unknown, type = 'Test-Country'): Buffer {
  const a = enc(recordA)
  const b = enc(recordB)
  const nodeCount = 2
  const rec = (n: number) => Buffer.from([(n >> 16) & 255, (n >> 8) & 255, n & 255])
  const dataPtr = (off: number) => nodeCount + 16 + off
  const tree = Buffer.concat([
    rec(dataPtr(0)), rec(1), // node 0: bit 0 → record A, bit 1 → node 1
    rec(dataPtr(a.length)), rec(nodeCount), // node 1: 10… → record B, 11… → empty
  ])
  const meta = enc({ node_count: nodeCount, record_size: 24, ip_version: 4, database_type: type, build_epoch: 1 })
  return Buffer.concat([tree, Buffer.alloc(16), a, b, Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com'), meta])
}

describe('MaxMind DB reader', () => {
  const db = new MmdbReader(tinyDb({ country: { iso_code: 'US', names: { en: 'United States' } } }, { country: { iso_code: 'so' } }))

  it('reads the metadata', () => {
    expect(db.meta).toMatchObject({ nodeCount: 2, recordSize: 24, ipVersion: 4, databaseType: 'Test-Country' })
  })

  it('walks the tree to the right record and returns an upper-case code', () => {
    expect(db.country('8.8.8.8')).toBe('US')
    expect(db.country('127.255.0.1')).toBe('US')
    expect(db.country('128.0.0.1')).toBe('SO')
    expect(db.country('191.255.255.255')).toBe('SO')
    expect(db.country('192.168.1.1')).toBeNull()
    expect(db.country('::ffff:150.1.2.3')).toBe('SO')
    // An IPv4-only database has no answer for IPv6.
    expect(db.country('2001:db8::1')).toBeNull()
    expect(db.country('not an ip')).toBeNull()
  })

  it('refuses files that are not MaxMind DBs', () => {
    expect(() => new MmdbReader(Buffer.from('hello world'))).toThrow(/metadata/)
  })

  it('follows pointers in the data section', () => {
    // map{ "a": pointer → offset 0 } where offset 0 holds the string "x"
    const data = Buffer.concat([enc('x'), Buffer.from([(7 << 5) | 1]), enc('a'), Buffer.from([(1 << 5) | 0, 0])])
    const [v, next] = decodeData(data, 2, 0)
    expect(v).toEqual({ a: 'x' })
    expect(next).toBe(data.length)
  })

  it('the self-check rejects a database that is not a country database', () => {
    expect(checkCountryDatabase(new MmdbReader(tinyDb({}, {}, 'GeoLite2-ASN')))).toMatch(/database type/)
    // Right type and 8.8.8.8 is US, but an IPv4-only file cannot answer IPv6.
    expect(checkCountryDatabase(db)).toMatch(/IPv6/)
    const wrong = new MmdbReader(tinyDb({ country: { iso_code: 'DE' } }, {}))
    expect(checkCountryDatabase(wrong)).toMatch(/8\.8\.8\.8 resolved to DE/)
  })
})

describe('IP parsing', () => {
  it('IPv4, IPv6, mapped and bracketed forms', () => {
    expect([...parseIp('1.2.3.4')!]).toEqual([1, 2, 3, 4])
    expect(parseIp('256.1.1.1')).toBeNull()
    expect(parseIp('2001:db8::1')!.length).toBe(16)
    expect([...parseIp('::ffff:10.0.0.1')!]).toEqual([10, 0, 0, 1])
    expect([...parseIp('[::ffff:10.0.0.1]')!]).toEqual([10, 0, 0, 1])
    expect([...parseIp('fe80::1%eth0')!.slice(0, 2)]).toEqual([0xfe, 0x80])
    const full = parseIp('1:2:3:4:5:6:7:8')!
    expect(full[15]).toBe(8)
    expect([...parseIp('64:ff9b::1.2.3.4')!.slice(12)]).toEqual([1, 2, 3, 4])
    expect(parseIp('1:2:3:4:5:6:7')).toBeNull()
    expect(parseIp('1::2::3')).toBeNull()
    expect(parseIp('')).toBeNull()
  })

  it('builds the monthly DB-IP URL', () => {
    expect(dbipCountryUrl(new Date('2026-03-05T00:00:00Z'))).toBe('https://download.db-ip.com/free/dbip-country-lite-2026-03.mmdb.gz')
  })
})

describe('country counts in the hourly totals', () => {
  const view = (ip: string, ua = 'Mozilla/5.0'): AccessEntry => ({
    at: Date.UTC(2026, 11, 17, 10),
    method: 'GET',
    path: '/',
    status: 200,
    bytes: 100,
    durationMs: 20,
    ip,
    userAgent: ua,
  })
  const lookup = (ip: string) => (ip.startsWith('41.') ? 'SO' : ip.startsWith('8.') ? 'US' : null)

  it('counts page views per country, not bots or unknown addresses', () => {
    const t = emptyHour()
    addEntry(t, view('41.1.1.1'), 's', lookup)
    addEntry(t, view('41.1.1.2'), 's', lookup)
    addEntry(t, view('8.8.8.8'), 's', lookup)
    addEntry(t, view('10.0.0.1'), 's', lookup)
    addEntry(t, view('41.1.1.3', 'Googlebot/2.1'), 's', lookup)
    expect(Object.fromEntries(t.countries)).toEqual({ SO: 2, US: 1 })
    expect(t.pageViews).toBe(4)
  })

  it('no lookup means no countries', () => {
    const t = emptyHour()
    addEntry(t, view('41.1.1.1'), 's')
    expect(t.countries.size).toBe(0)
  })

  it('merges into the stored hour, busiest first, ignoring bad stored data', () => {
    const t = emptyHour()
    addEntry(t, view('41.1.1.1'), 's', lookup)
    addEntry(t, view('8.8.8.8'), 's', lookup)
    const merged = mergeHourJson({ countries: '{"US": 4, "bad": 3, "DE": -1}' }, t)
    expect(merged.countries).toBe('{"US":5,"SO":1}')
    expect(parseCountries('not json').size).toBe(0)
    expect(parseCountries('[1,2]').size).toBe(0)
  })
})

describe('where the country database is kept', () => {
  it('under STORAGE_ROOT (the standalone server runs from a folder updates replace)', async () => {
    const { geoDatabasePath } = await import('@/lib/geoip')
    const keep = { root: process.env.STORAGE_ROOT, path: process.env.GEOIP_DB_PATH }
    try {
      delete process.env.GEOIP_DB_PATH
      process.env.STORAGE_ROOT = '/opt/apsamo/storage'
      expect(geoDatabasePath().replace(/\\/g, '/')).toBe('/opt/apsamo/storage/geoip/dbip-country-lite.mmdb')
    } finally {
      if (keep.root === undefined) delete process.env.STORAGE_ROOT
      else process.env.STORAGE_ROOT = keep.root
      if (keep.path !== undefined) process.env.GEOIP_DB_PATH = keep.path
    }
  })
})
