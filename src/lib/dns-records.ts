/**
 * DNS records as the Domains → DNS editor sends them: validation,
 * normalisation and the diff between what is stored and what the customer
 * saved. Pure (no database, no network) so it is unit-tested directly.
 *
 * Stored shape (DnsRecord rows):
 *   name      '@' for the apex, otherwise RELATIVE to the zone
 *             ('www', '_dmarc', 'mail._domainkey', '_sip._tcp', 'blog.dev')
 *   value     A: IPv4 · AAAA: IPv6 (compressed, lower-case) · CNAME/NS/MX:
 *             hostname without the trailing dot · TXT: the logical text ·
 *             SRV: "weight port target" (priority in `priority`) ·
 *             CAA: 'flags tag "value"'
 *   priority  MX and SRV only
 */
import net from 'net'

export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS'] as const
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number]

export const MIN_TTL = 60
export const MAX_TTL = 86400
export const DEFAULT_TTL = 3600
/** Records one save may hold. */
export const MAX_RECORDS = 300

export interface DnsRecordInput {
  id?: unknown
  type?: unknown
  name?: unknown
  value?: unknown
  ttl?: unknown
  priority?: unknown
  proxied?: unknown
}

export interface NormalizedDnsRecord {
  type: DnsRecordType
  name: string
  value: string
  ttl: number
  priority: number | null
  proxied: boolean
}

export type ValidationResult = { ok: true; record: NormalizedDnsRecord } | { ok: false; error: string }

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/
/** Record-name labels may also use underscores (_dmarc, _domainkey, _tcp). */
const NAME_LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/

const lc = (v: string) => v.trim().toLowerCase()

/** A hostname target (CNAME/MX/NS/SRV): dotted labels, trailing dot dropped. */
export function normaliseHostTarget(value: string): string | null {
  const v = lc(value).replace(/\.+$/, '')
  if (!v || v.length > 253) return null
  const labels = v.split('.')
  if (labels.length < 2) return null
  // Underscores appear in real targets (e.g. _domainkey CNAME delegation).
  if (!labels.every((l) => NAME_LABEL.test(l))) return null
  if (/^\d+$/.test(labels[labels.length - 1])) return null
  return v
}

/**
 * Normalise a record name to be relative to `zone`. Accepts '@', '', the zone
 * itself, a fully-qualified name inside the zone, or a relative name with any
 * number of labels. '*' is allowed as the left-most label only.
 */
export function normaliseRecordName(raw: string, zone: string): string | null {
  const z = lc(zone).replace(/\.+$/, '')
  let n = lc(raw).replace(/\.+$/, '')
  if (n === '' || n === '@' || n === z) return '@'
  if (z && n.endsWith(`.${z}`)) n = n.slice(0, -(z.length + 1))
  if (!n || n.length > 253 - z.length - 1) return null
  const labels = n.split('.')
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i]
    if (l === '*' && i === 0) continue
    if (!NAME_LABEL.test(l)) return null
  }
  return n
}

/** Strip one layer of surrounding double quotes from a TXT value. */
function unquoteTxt(v: string): string {
  const t = v.trim()
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') && !t.slice(1, -1).includes('"') ? t.slice(1, -1) : t
}

function parseIntIn(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(String(v).trim())
  if (!Number.isInteger(n) || n < min || n > max) return null
  return n
}

/** Validate and normalise one record for `zone`. */
export function validateDnsRecord(input: DnsRecordInput, zone: string): ValidationResult {
  const type = typeof input.type === 'string' ? input.type.trim().toUpperCase() : ''
  if (!(DNS_RECORD_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `Unsupported record type "${String(input.type ?? '')}". Use one of ${DNS_RECORD_TYPES.join(', ')}.` }
  }
  const t = type as DnsRecordType
  if (typeof input.name !== 'string') return { ok: false, error: 'Every record needs a name (use @ for the domain itself).' }
  const name = normaliseRecordName(input.name, zone)
  if (!name) {
    return {
      ok: false,
      error: `"${input.name}" is not a valid record name. Use @, a label like www, or names like _dmarc, mail._domainkey or blog.dev.`,
    }
  }
  if (typeof input.value !== 'string' || !input.value.trim()) {
    return { ok: false, error: `The ${t} record "${name}" needs a value.` }
  }
  const raw = input.value.trim()
  if (/[\r\n]/.test(raw)) return { ok: false, error: `The ${t} record "${name}" must be on one line.` }

  let ttl = DEFAULT_TTL
  if (input.ttl !== undefined && input.ttl !== null && input.ttl !== '') {
    const parsed = parseIntIn(input.ttl, MIN_TTL, MAX_TTL)
    if (parsed === null) return { ok: false, error: `TTL must be a whole number between ${MIN_TTL} and ${MAX_TTL} seconds.` }
    ttl = parsed
  }

  let value = raw
  let priority: number | null = null
  const label = name === '@' ? 'the domain itself' : `"${name}"`

  switch (t) {
    case 'A':
      if (!net.isIPv4(raw)) return { ok: false, error: `A record for ${label} must be an IPv4 address like 203.0.113.10 (got "${raw}").` }
      break
    case 'AAAA': {
      if (!net.isIPv6(raw) || raw.includes('%')) {
        return { ok: false, error: `AAAA record for ${label} must be an IPv6 address like 2001:db8::1 (got "${raw}").` }
      }
      value = raw.toLowerCase()
      break
    }
    case 'CNAME': {
      if (name === '@') {
        return { ok: false, error: 'A CNAME cannot be used at the domain itself (@). Use an A or AAAA record there.' }
      }
      const host = normaliseHostTarget(raw)
      if (!host) return { ok: false, error: `CNAME for ${label} must point at a hostname like target.example.com (got "${raw}").` }
      value = host
      break
    }
    case 'NS': {
      if (name === '@') {
        return {
          ok: false,
          error: "NS records at the domain itself are the domain's nameservers. Change those on the Nameservers tab; NS records here delegate a subdomain.",
        }
      }
      const host = normaliseHostTarget(raw)
      if (!host) return { ok: false, error: `NS record for ${label} must be a nameserver hostname like ns1.example.net (got "${raw}").` }
      value = host
      break
    }
    case 'MX': {
      priority = parseIntIn(input.priority, 0, 65535)
      if (priority === null) return { ok: false, error: `MX record for ${label} needs a priority between 0 and 65535.` }
      const host = normaliseHostTarget(raw)
      if (!host) return { ok: false, error: `MX record for ${label} must point at a mail server hostname (got "${raw}").` }
      value = host
      break
    }
    case 'TXT': {
      value = unquoteTxt(raw)
      if (!value) return { ok: false, error: `The TXT record for ${label} is empty.` }
      if (value.length > 4096) return { ok: false, error: `TXT record for ${label} is too long (max 4096 characters).` }
      break
    }
    case 'SRV': {
      if (!/^_[a-z0-9-]+\._[a-z0-9-]+(\.|$)/.test(name)) {
        return { ok: false, error: `SRV record names look like _service._protocol, e.g. _sip._tcp (got "${name}").` }
      }
      // Accept "priority weight port target", or "weight port target" with
      // the priority in its own field.
      const parts = raw.split(/\s+/)
      let p: unknown = input.priority
      let rest = parts
      if (parts.length === 4) {
        p = parts[0]
        rest = parts.slice(1)
      }
      if (rest.length !== 3) {
        return { ok: false, error: `SRV value for ${label} must be "priority weight port target", e.g. 10 5 5060 sip.example.com.` }
      }
      priority = parseIntIn(p, 0, 65535)
      const weight = parseIntIn(rest[0], 0, 65535)
      const port = parseIntIn(rest[1], 0, 65535)
      const target = rest[2] === '.' ? '.' : normaliseHostTarget(rest[2])
      if (priority === null) return { ok: false, error: `SRV record for ${label} needs a priority between 0 and 65535.` }
      if (weight === null) return { ok: false, error: `SRV weight for ${label} must be between 0 and 65535.` }
      if (port === null) return { ok: false, error: `SRV port for ${label} must be between 0 and 65535.` }
      if (!target) return { ok: false, error: `SRV target for ${label} must be a hostname (got "${rest[2]}").` }
      value = `${weight} ${port} ${target}`
      break
    }
    case 'CAA': {
      const m = raw.match(/^(\d{1,3})\s+([a-z0-9]+)\s+(.+)$/i)
      if (!m) return { ok: false, error: `CAA value for ${label} must look like 0 issue "letsencrypt.org".` }
      const flags = Number(m[1])
      const tag = m[2].toLowerCase()
      const v = unquoteTxt(m[3])
      if (flags > 255) return { ok: false, error: 'CAA flags must be between 0 and 255.' }
      if (!['issue', 'issuewild', 'iodef'].includes(tag)) {
        return { ok: false, error: `CAA tag must be issue, issuewild or iodef (got "${m[2]}").` }
      }
      if (v.includes('"') || v.length > 255) return { ok: false, error: 'CAA value must be a single quoted string.' }
      value = `${flags} ${tag} "${v}"`
      break
    }
  }

  return { ok: true, record: { type: t, name, value, ttl, priority, proxied: input.proxied === true } }
}

/** Identity of a record, independent of TTL and the proxied flag. */
export function recordKey(r: { type: string; name: string; value: string; priority?: number | null }): string {
  const type = r.type.toUpperCase()
  const value = type === 'TXT' || type === 'CAA' ? r.value : r.value.toLowerCase()
  return `${type}|${r.name.toLowerCase()}|${value}|${r.priority ?? ''}`
}

/**
 * Validate a whole record set. All-or-nothing: the first error stops it, so
 * nothing is written for a set with a mistake in it. Exact duplicates are
 * collapsed; CNAME conflicts (a CNAME next to any other record at the same
 * name) are refused because resolvers reject them.
 */
export function validateRecordSet(
  inputs: unknown,
  zone: string
): { ok: true; records: NormalizedDnsRecord[] } | { ok: false; error: string; index?: number } {
  if (!Array.isArray(inputs)) return { ok: false, error: 'records must be an array.' }
  if (inputs.length > MAX_RECORDS) return { ok: false, error: `At most ${MAX_RECORDS} records can be saved at once.` }
  const out: NormalizedDnsRecord[] = []
  const seen = new Set<string>()
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]
    if (!item || typeof item !== 'object') return { ok: false, error: `Record ${i + 1} is not valid.`, index: i }
    const res = validateDnsRecord(item as DnsRecordInput, zone)
    if (!res.ok) return { ok: false, error: `Record ${i + 1}: ${res.error}`, index: i }
    const k = recordKey(res.record)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(res.record)
  }
  const byName = new Map<string, Set<string>>()
  for (const r of out) {
    const s = byName.get(r.name) ?? new Set<string>()
    s.add(r.type)
    byName.set(r.name, s)
  }
  for (const [name, types] of byName) {
    if (types.has('CNAME') && types.size > 1) {
      return { ok: false, error: `"${name}" has a CNAME and other records. A name with a CNAME cannot have any other record.` }
    }
    if (types.has('CNAME') && out.filter((r) => r.name === name && r.type === 'CNAME').length > 1) {
      return { ok: false, error: `"${name}" has more than one CNAME. A name can only point at one target.` }
    }
  }
  return { ok: true, records: out }
}

export interface StoredDnsRecord extends NormalizedDnsRecord {
  id: string
}

export interface DnsDiff {
  create: NormalizedDnsRecord[]
  remove: StoredDnsRecord[]
  /** Same record, different TTL / proxied flag. */
  update: Array<{ id: string; ttl: number; proxied: boolean; record: NormalizedDnsRecord }>
  unchanged: StoredDnsRecord[]
}

/**
 * What saving `desired` over `stored` changes. An edited record is a
 * remove + create (its identity changed); a TTL-only edit is an update.
 * Saving the same set twice changes nothing.
 */
export function diffRecordSets(stored: StoredDnsRecord[], desired: NormalizedDnsRecord[]): DnsDiff {
  const diff: DnsDiff = { create: [], remove: [], update: [], unchanged: [] }
  const pool = new Map<string, StoredDnsRecord[]>()
  for (const s of stored) {
    const k = recordKey(s)
    pool.set(k, [...(pool.get(k) ?? []), s])
  }
  for (const d of desired) {
    const k = recordKey(d)
    const matches = pool.get(k)
    const hit = matches?.shift()
    if (!hit) {
      diff.create.push(d)
      continue
    }
    if (hit.ttl !== d.ttl || hit.proxied !== d.proxied) {
      diff.update.push({ id: hit.id, ttl: d.ttl, proxied: d.proxied, record: d })
    } else {
      diff.unchanged.push(hit)
    }
  }
  // Whatever is left in the pool was removed — including stored duplicates.
  for (const rest of pool.values()) diff.remove.push(...rest)
  return diff
}

/** Fully-qualified owner name of a record in `zone` (no trailing dot). */
export function recordFqdn(name: string, zone: string): string {
  const z = lc(zone).replace(/\.+$/, '')
  return name === '@' ? z : `${name}.${z}`
}

const dot = (h: string) => (h === '.' ? '.' : `${h.replace(/\.+$/, '')}.`)

/** TXT content for PowerDNS: quoted 255-byte character-strings. */
export function txtContent(value: string): string {
  const escaped = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const chunks: string[] = []
  for (let i = 0; i < value.length; i += 255) chunks.push(value.slice(i, i + 255))
  if (chunks.length === 0) chunks.push('')
  return chunks.map((c) => `"${escaped(c)}"`).join(' ')
}

/** The record as PowerDNS content. */
export function toPdnsContent(r: NormalizedDnsRecord): string {
  switch (r.type) {
    case 'A':
    case 'AAAA':
      return r.value
    case 'CNAME':
    case 'NS':
      return dot(r.value)
    case 'MX':
      return `${r.priority ?? 10} ${dot(r.value)}`
    case 'TXT':
      return txtContent(r.value)
    case 'SRV': {
      const [weight, port, target] = r.value.split(/\s+/)
      return `${r.priority ?? 0} ${weight} ${port} ${dot(target)}`
    }
    case 'CAA':
      return r.value
    default:
      // A legacy row of a type this editor no longer writes.
      return String((r as { value: string }).value)
  }
}

/** Comparable form of PowerDNS content (case, trailing dots, TXT quoting). */
export function comparablePdnsContent(type: string, content: string): string {
  const t = type.toUpperCase()
  if (t === 'TXT') {
    const parts = [...content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'))
    return parts.length ? parts.join('') : content.trim()
  }
  if (t === 'CAA') return content.trim().replace(/\s+/g, ' ')
  return content
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((p) => p.replace(/\.+$/, ''))
    .join(' ')
}
