/**
 * IP → country for website Analytics.
 *
 * Uses the free "IP to Country Lite" database by DB-IP (https://db-ip.com),
 * licensed CC BY 4.0 — the Analytics page credits it. No account or key is
 * needed: the panel downloads the monthly file itself (ensureGeoDatabase).
 *
 * The file is in the MaxMind DB format. A small reader lives here instead of
 * a dependency: it only needs the search tree and the data-section decoder
 * (https://maxmind.github.io/MaxMind-DB/). Lookups are cached per record, so
 * the full record (country names in many languages) is decoded once.
 *
 * Privacy: the IP is used for the lookup and dropped; only the country code
 * is counted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { gunzipSync } from 'zlib'

const METADATA_MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')])

export interface MmdbMetadata {
  nodeCount: number
  recordSize: number
  ipVersion: number
  databaseType: string
  buildEpoch: number
}

export class MmdbReader {
  readonly meta: MmdbMetadata
  private readonly buf: Buffer
  private readonly treeSize: number
  private readonly dataStart: number
  private readonly ipv4Start: number
  private readonly cache = new Map<number, string | null>()

  constructor(buf: Buffer) {
    this.buf = buf
    const at = buf.lastIndexOf(METADATA_MARKER)
    if (at < 0) throw new Error('Not a MaxMind DB file (no metadata).')
    const [raw] = decodeData(buf, at + METADATA_MARKER.length, at + METADATA_MARKER.length)
    const m = raw as Record<string, unknown>
    this.meta = {
      nodeCount: Number(m?.node_count),
      recordSize: Number(m?.record_size),
      ipVersion: Number(m?.ip_version),
      databaseType: String(m?.database_type ?? ''),
      buildEpoch: Number(m?.build_epoch ?? 0),
    }
    const { nodeCount, recordSize, ipVersion } = this.meta
    if (!Number.isInteger(nodeCount) || nodeCount <= 0) throw new Error('Bad node count.')
    if (![24, 28, 32].includes(recordSize)) throw new Error(`Unsupported record size ${recordSize}.`)
    if (ipVersion !== 4 && ipVersion !== 6) throw new Error('Bad IP version.')
    this.treeSize = ((recordSize * 2) / 8) * nodeCount
    this.dataStart = this.treeSize + 16
    if (this.dataStart > at) throw new Error('Search tree runs past the data.')
    // IPv4 addresses sit under ::/96 in an IPv6 tree.
    let node = 0
    if (ipVersion === 6) {
      for (let i = 0; i < 96 && node < nodeCount; i++) node = this.record(node, 0)
    }
    this.ipv4Start = node
  }

  private record(node: number, bit: 0 | 1): number {
    const b = this.buf
    const size = this.meta.recordSize
    const off = node * ((size * 2) / 8)
    if (size === 24) {
      const o = off + bit * 3
      return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2]
    }
    if (size === 28) {
      if (bit === 0) return ((b[off + 3] & 0xf0) << 20) | (b[off] << 16) | (b[off + 1] << 8) | b[off + 2]
      return ((b[off + 3] & 0x0f) << 24) | (b[off + 4] << 16) | (b[off + 5] << 8) | b[off + 6]
    }
    return b.readUInt32BE(off + bit * 4)
  }

  /** Two-letter country code (upper case) for an IP, or null when unknown. */
  country(ip: string): string | null {
    const bytes = parseIp(ip)
    if (!bytes) return null
    const { nodeCount } = this.meta
    if (bytes.length === 16 && this.meta.ipVersion === 4) return null
    let node = bytes.length === 4 ? this.ipv4Start : 0
    const bits = bytes.length * 8
    for (let i = 0; i < bits && node < nodeCount; i++) {
      const bit = ((bytes[i >> 3] >> (7 - (i & 7))) & 1) as 0 | 1
      node = this.record(node, bit)
    }
    if (node <= nodeCount) return null
    const offset = this.treeSize + (node - nodeCount)
    if (this.cache.has(offset)) return this.cache.get(offset)!
    let code: string | null = null
    try {
      const [rec] = decodeData(this.buf, offset, this.dataStart)
      const c = (rec as { country?: { iso_code?: unknown } })?.country?.iso_code
      code = typeof c === 'string' && /^[A-Z]{2}$/i.test(c) ? c.toUpperCase() : null
    } catch {
      code = null
    }
    this.cache.set(offset, code)
    return code
  }
}

/**
 * Decode one value of the MaxMind DB data section at `offset`. `base` is where
 * the data section starts (pointers are relative to it). Returns the value and
 * the offset after it.
 */
export function decodeData(buf: Buffer, offset: number, base: number, depth = 0): [unknown, number] {
  if (depth > 32) throw new Error('MaxMind DB data nested too deep.')
  if (offset >= buf.length) throw new Error('MaxMind DB data offset out of range.')
  const ctrl = buf[offset++]
  let type = ctrl >> 5
  if (type === 1) {
    // Pointer: the value lives elsewhere; decoding continues after the pointer.
    const ss = (ctrl >> 3) & 3
    const v = ctrl & 7
    let p: number
    if (ss === 0) p = (v << 8) | buf[offset]
    else if (ss === 1) p = ((v << 16) | (buf[offset] << 8) | buf[offset + 1]) + 2048
    else if (ss === 2) p = ((v << 24) | (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2]) + 526336
    else p = buf.readUInt32BE(offset)
    const [value] = decodeData(buf, base + p, base, depth + 1)
    return [value, offset + ss + 1]
  }
  if (type === 0) type = 7 + buf[offset++]
  let size = ctrl & 0x1f
  if (size === 29) size = 29 + buf[offset++]
  else if (size === 30) {
    size = 285 + ((buf[offset] << 8) | buf[offset + 1])
    offset += 2
  } else if (size === 31) {
    size = 65821 + ((buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2])
    offset += 3
  }
  switch (type) {
    case 2: // UTF-8 string
      return [buf.toString('utf8', offset, offset + size), offset + size]
    case 3: // double
      return [buf.readDoubleBE(offset), offset + 8]
    case 4: // bytes
      return [buf.subarray(offset, offset + size), offset + size]
    case 5: // uint16
    case 6: // uint32
    case 9: // uint64
    case 10: {
      // uint128
      let n = BigInt(0)
      for (let i = 0; i < size; i++) n = (n << BigInt(8)) | BigInt(buf[offset + i])
      return [n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n, offset + size]
    }
    case 7: {
      // map
      const out: Record<string, unknown> = {}
      for (let i = 0; i < size; i++) {
        const [k, o1] = decodeData(buf, offset, base, depth + 1)
        const [v, o2] = decodeData(buf, o1, base, depth + 1)
        out[String(k)] = v
        offset = o2
      }
      return [out, offset]
    }
    case 8: {
      // int32
      let n = 0
      for (let i = 0; i < size; i++) n = (n << 8) | buf[offset + i]
      if (size === 4) n = n | 0
      return [n, offset + size]
    }
    case 11: {
      // array
      const out: unknown[] = []
      for (let i = 0; i < size; i++) {
        const [v, o] = decodeData(buf, offset, base, depth + 1)
        out.push(v)
        offset = o
      }
      return [out, offset]
    }
    case 14: // boolean (the size is the value)
      return [size !== 0, offset]
    case 15: // float
      return [buf.readFloatBE(offset), offset + 4]
    default:
      throw new Error(`Unsupported MaxMind DB data type ${type}.`)
  }
}

/** IPv4 → 4 bytes, IPv6 (incl. ::ffff:1.2.3.4) → 16 bytes; mapped IPv4 → 4 bytes. Null when invalid. */
export function parseIp(input: string): Uint8Array | null {
  let ip = String(input || '').trim()
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'))
  const zone = ip.indexOf('%')
  if (zone >= 0) ip = ip.slice(0, zone)
  const v4 = parseIpv4(ip)
  if (v4) return v4
  if (!ip.includes(':')) return null
  let tail: number[] = []
  const lastColon = ip.lastIndexOf(':')
  if (ip.slice(lastColon + 1).includes('.')) {
    const t = parseIpv4(ip.slice(lastColon + 1))
    if (!t) return null
    tail = [(t[0] << 8) | t[1], (t[2] << 8) | t[3]]
    // Drop the dotted part; keep "::" intact, drop a single trailing ":".
    ip = ip.slice(0, lastColon + 1)
    if (!ip.endsWith('::')) ip = ip.slice(0, -1)
  }
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const part = (s: string) => (s === '' ? [] : s.split(':'))
  const head = part(halves[0])
  const rest = halves.length === 2 ? part(halves[1]) : []
  const groups: number[] = []
  for (const g of [...head, ...rest]) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
  }
  const total = head.length + rest.length + tail.length
  if (halves.length === 1 && total !== 8) return null
  if (halves.length === 2 && total > 7) return null
  groups.push(...head.map((g) => parseInt(g, 16)))
  if (halves.length === 2) for (let i = 0; i < 8 - total; i++) groups.push(0)
  groups.push(...rest.map((g) => parseInt(g, 16)), ...tail)
  if (groups.length !== 8) return null
  const out = new Uint8Array(16)
  groups.forEach((g, i) => {
    out[i * 2] = g >> 8
    out[i * 2 + 1] = g & 0xff
  })
  // IPv4-mapped (::ffff:a.b.c.d) is looked up as IPv4.
  if (out.slice(0, 10).every((b) => b === 0) && out[10] === 0xff && out[11] === 0xff) return out.slice(12)
  return out
}

function parseIpv4(s: string): Uint8Array | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (!m) return null
  const b = m.slice(1).map(Number)
  if (b.some((x) => x > 255)) return null
  return Uint8Array.from(b)
}

// ── The database file on the panel host ─────────────────────────────────

export const GEO_ATTRIBUTION = { name: 'DB-IP', url: 'https://db-ip.com', license: 'CC BY 4.0' }

/** Where the country database is kept. */
export function geoDatabasePath(): string {
  // STORAGE_ROOT like the other stored files: the standalone server runs
  // from .next/standalone, which every update replaces.
  return (
    process.env.GEOIP_DB_PATH ||
    join(process.env.STORAGE_ROOT || join(process.cwd(), 'storage'), 'geoip', 'dbip-country-lite.mmdb')
  )
}

/** A file older than this is replaced (DB-IP publishes monthly). */
export const GEO_MAX_AGE_MS = 35 * 24 * 3600 * 1000
/** A failed download is not retried sooner than this. */
export const GEO_RETRY_MS = 6 * 3600 * 1000
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024

let loaded: { path: string; mtimeMs: number; reader: MmdbReader } | null = null
let lastAttempt = 0

/** The loaded reader, or null when there is no (valid) database file. Reloads when the file changes. */
export function loadGeoReader(path = geoDatabasePath()): MmdbReader | null {
  try {
    if (!existsSync(path)) return null
    const st = statSync(path)
    if (loaded && loaded.path === path && loaded.mtimeMs === st.mtimeMs) return loaded.reader
    const reader = new MmdbReader(readFileSync(path))
    loaded = { path, mtimeMs: st.mtimeMs, reader }
    return reader
  } catch (err) {
    console.error(`[geoip] cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** The DB-IP download URL for a month (UTC). */
export function dbipCountryUrl(d: Date): string {
  const m = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  return `https://download.db-ip.com/free/dbip-country-lite-${m}.mmdb.gz`
}

/**
 * A downloaded database is used only when it parses, is a country database
 * and answers well-known addresses correctly.
 */
export function checkCountryDatabase(reader: MmdbReader): string | null {
  if (!/country/i.test(reader.meta.databaseType)) return `unexpected database type "${reader.meta.databaseType}"`
  // Stable allocations only; IPv6 must resolve to some country.
  const got = reader.country('8.8.8.8')
  if (got !== 'US') return `8.8.8.8 resolved to ${got ?? 'nothing'}, expected US`
  if (!reader.country('2a00:1450:4001:80b::200e')) return 'IPv6 lookups return nothing'
  if (reader.country('127.0.0.1')) return 'a private address resolved to a country'
  return null
}

/**
 * Make sure a current country database is on disk: downloads this month's
 * file (or last month's, early in a month) when missing or older than
 * GEO_MAX_AGE_MS. Never throws; a failure keeps any older file in use and is
 * retried after GEO_RETRY_MS.
 */
export async function ensureGeoDatabase(now = Date.now(), path = geoDatabasePath()): Promise<'current' | 'updated' | 'skipped' | 'failed'> {
  try {
    if (existsSync(path) && now - statSync(path).mtimeMs < GEO_MAX_AGE_MS) return 'current'
    if (now - lastAttempt < GEO_RETRY_MS) return 'skipped'
    lastAttempt = now
    const d = new Date(now)
    const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))
    for (const url of [dbipCountryUrl(d), dbipCountryUrl(prev)]) {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) }).catch(() => null)
      if (!res || !res.ok) continue
      const len = Number(res.headers.get('content-length') || 0)
      if (len > MAX_DOWNLOAD_BYTES) throw new Error('download too large')
      const gz = Buffer.from(await res.arrayBuffer())
      if (gz.length > MAX_DOWNLOAD_BYTES) throw new Error('download too large')
      const raw = gunzipSync(gz, { maxOutputLength: 4 * MAX_DOWNLOAD_BYTES })
      const reader = new MmdbReader(raw)
      const problem = checkCountryDatabase(reader)
      if (problem) throw new Error(`rejected ${url}: ${problem}`)
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.download`
      writeFileSync(tmp, raw)
      renameSync(tmp, path)
      loaded = null
      return 'updated'
    }
    throw new Error('no DB-IP country file available for this or last month')
  } catch (err) {
    try {
      unlinkSync(`${path}.download`)
    } catch {}
    console.error(`[geoip] ${err instanceof Error ? err.message : String(err)}`)
    return 'failed'
  }
}

/** For tests. */
export function resetGeoState(): void {
  loaded = null
  lastAttempt = 0
}
