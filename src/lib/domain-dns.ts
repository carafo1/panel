/**
 * Saving a domain's DNS records from the Domains → DNS editor.
 *
 * The editor sends the COMPLETE record set; the server diffs it against the
 * stored rows (lib/dns-records) and publishes the difference to wherever the
 * domain's DNS is actually served, then records it. Nothing is stored that
 * was not published, so the panel never lists records that are not live:
 *
 *   registrar   registered through us and using the registrar's DNS: one
 *               full-zone write that keeps records the panel never created
 *   hosted      the zone is on our nameservers (PowerDNS): only the affected
 *               RRsets are replaced, other records in them are kept
 *   none        nowhere we can write (unverified claim, DNS hosted elsewhere,
 *               platform zone): refused with where to add the records instead
 */
import { db } from '@/lib/db'
import { isRegistrarManaged } from '@/lib/domain-ownership'
import {
  applyDnsChanges,
  isProtectedDnsDomain,
  DnsWriteRefusedError,
  dnsRefusalStatus,
} from '@/lib/dynadot'
import {
  APSAMO_NAMESERVERS,
  isDnsHostingConfigured,
  zoneExists,
  getZoneRecords,
  replaceRecordSets,
  deleteRecordSets,
  type ZoneRecord,
} from '@/lib/dns-zones'
import {
  diffRecordSets,
  recordFqdn,
  toPdnsContent,
  comparablePdnsContent,
  type DnsDiff,
  type NormalizedDnsRecord,
  type StoredDnsRecord,
} from '@/lib/dns-records'

export interface DomainForDns {
  id: string
  userId: string
  name: string
  status: string
  provider?: string | null
  registrar?: string | null
  externalId?: string | null
  nameservers?: string | null
}

export type DnsTarget =
  | { kind: 'registrar' }
  | { kind: 'hosted' }
  | { kind: 'none'; status: number; code: string; error: string }

/** Network edges, injectable so tests never reach PowerDNS or the registrar. */
export interface DomainDnsDeps {
  dnsConfigured: () => boolean
  zoneExists: (zone: string) => Promise<boolean>
  getZoneRecords: (zone: string) => Promise<ZoneRecord[]>
  replaceRecordSets: typeof replaceRecordSets
  deleteRecordSets: typeof deleteRecordSets
  registrarApply: typeof applyDnsChanges
}

export const liveDomainDnsDeps: DomainDnsDeps = {
  dnsConfigured: isDnsHostingConfigured,
  zoneExists,
  getZoneRecords,
  replaceRecordSets,
  deleteRecordSets,
  registrarApply: applyDnsChanges,
}

function parseNs(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function notHostedMessage(name: string): string {
  return (
    `DNS for ${name} is not hosted here, so records saved in this panel would not go live. ` +
    `Add them at the DNS provider your domain's nameservers point to, or change the nameservers at your registrar to ` +
    `${APSAMO_NAMESERVERS.join(' and ')} so we host the zone and you can manage it here.`
  )
}

/** Where (and whether) this domain's DNS can be written. */
export async function dnsPublishTarget(domain: DomainForDns, deps: DomainDnsDeps = liveDomainDnsDeps): Promise<DnsTarget> {
  if (isProtectedDnsDomain(domain.name)) {
    return {
      kind: 'none',
      status: 403,
      code: 'protected_domain',
      error: 'DNS for this domain is managed by the platform and cannot be changed from the panel.',
    }
  }
  const managed = isRegistrarManaged(domain)
  if (!managed && domain.status !== 'active') {
    return {
      kind: 'none',
      status: 409,
      code: 'domain_unverified',
      error: `Verify that you own ${domain.name} first (Overview → verification). DNS can only be changed for verified domains.`,
    }
  }
  const hosted = deps.dnsConfigured() && (await deps.zoneExists(domain.name).catch(() => false))
  if (!managed) {
    return hosted ? { kind: 'hosted' } : { kind: 'none', status: 409, code: 'dns_not_hosted', error: notHostedMessage(domain.name) }
  }
  const ours = APSAMO_NAMESERVERS.map((n) => n.toLowerCase())
  const ns = parseNs(domain.nameservers).map((n) => n.toLowerCase().replace(/\.+$/, ''))
  const usesOurs = ns.length > 0 && ns.every((n) => ours.includes(n))
  if (usesOurs) {
    if (hosted) return { kind: 'hosted' }
    if (deps.dnsConfigured()) {
      return {
        kind: 'none',
        status: 409,
        code: 'zone_missing',
        error: `${domain.name} uses our nameservers but its DNS zone has not been set up yet. Try again in a few minutes or contact support.`,
      }
    }
  }
  return { kind: 'registrar' }
}

export interface ApplyResult {
  ok: boolean
  status?: number
  code?: string
  error?: string
  target: DnsTarget['kind']
  /** True only when the change reached a live DNS server. */
  published: boolean
  diff: { created: number; removed: number; updated: number }
  records?: Array<{ id: string; type: string; name: string; value: string; ttl: number; priority: number | null; proxied: boolean }>
}

type RRKey = string
const rrKey = (fqdn: string, type: string): RRKey => `${fqdn.toLowerCase()}|${type.toUpperCase()}`

/** Publish a diff to PowerDNS by replacing only the affected RRsets. */
async function publishHosted(zone: string, diff: DnsDiff, deps: DomainDnsDeps): Promise<{ ok: boolean; detail: string }> {
  const current = await deps.getZoneRecords(zone)
  const sets = new Map<RRKey, { name: string; type: ZoneRecord['type']; ttl: number; contents: string[] }>()
  const touch = (r: NormalizedDnsRecord) => {
    const fq = recordFqdn(r.name, zone)
    const key = rrKey(fq, r.type)
    if (!sets.has(key)) {
      const existing = current.filter((c) => rrKey(c.name.replace(/\.+$/, ''), c.type) === key)
      sets.set(key, {
        name: fq,
        type: r.type,
        ttl: existing[0]?.ttl ?? r.ttl,
        contents: existing.map((c) => c.content),
      })
    }
    return sets.get(key)!
  }
  for (const r of diff.remove) {
    const set = touch(r)
    const want = comparablePdnsContent(r.type, toPdnsContent(r))
    set.contents = set.contents.filter((c) => comparablePdnsContent(r.type, c) !== want)
  }
  for (const r of diff.create) {
    const set = touch(r)
    const content = toPdnsContent(r)
    const want = comparablePdnsContent(r.type, content)
    if (!set.contents.some((c) => comparablePdnsContent(r.type, c) === want)) set.contents.push(content)
    set.ttl = r.ttl
  }
  for (const u of diff.update) {
    const set = touch(u.record)
    set.ttl = u.ttl
  }
  const replace = [...sets.values()].filter((s) => s.contents.length > 0)
  const remove = [...sets.values()].filter((s) => s.contents.length === 0)
  if (replace.length) {
    const r = await deps.replaceRecordSets(zone, replace)
    if (!r.ok) return r
  }
  if (remove.length) {
    const r = await deps.deleteRecordSets(zone, remove.map((s) => ({ name: s.name, type: s.type })))
    if (!r.ok) return r
  }
  return { ok: true, detail: `updated ${sets.size} record set(s)` }
}

/**
 * Make `desired` the domain's record set: publish the difference, then store
 * it. Validation (lib/dns-records validateRecordSet) is the caller's job.
 */
export async function saveDomainDnsRecords(
  domain: DomainForDns,
  desired: NormalizedDnsRecord[],
  deps: DomainDnsDeps = liveDomainDnsDeps
): Promise<ApplyResult> {
  const stored = await db.dnsRecord.findMany({
    where: { domainId: domain.id },
    orderBy: { createdAt: 'asc' },
  })
  const storedNorm: StoredDnsRecord[] = stored.map((s) => ({
    id: s.id,
    type: s.type.toUpperCase() as NormalizedDnsRecord['type'],
    name: s.name,
    value: s.value,
    ttl: s.ttl,
    priority: s.priority,
    proxied: s.proxied,
  }))
  const diff = diffRecordSets(storedNorm, desired)
  const counts = { created: diff.create.length, removed: diff.remove.length, updated: diff.update.length }
  const nothing = counts.created === 0 && counts.removed === 0 && counts.updated === 0

  const target = await dnsPublishTarget(domain, deps)
  if (target.kind === 'none') {
    return { ok: false, status: target.status, code: target.code, error: target.error, target: 'none', published: false, diff: counts }
  }
  if (nothing) {
    return { ok: true, target: target.kind, published: false, diff: counts, records: stored }
  }

  if (target.kind === 'registrar') {
    // The registrar's zone TTL is zone-wide: TTL-only edits are stored only.
    if (diff.create.length || diff.remove.length) {
      try {
        const res = await deps.registrarApply(domain.name, { remove: diff.remove, add: diff.create })
        if (!res.success) {
          return {
            ok: false, status: 502, error: 'The registrar did not confirm the DNS update. Nothing was changed.',
            target: 'registrar', published: false, diff: counts,
          }
        }
      } catch (err) {
        if (err instanceof DnsWriteRefusedError) {
          return { ok: false, status: dnsRefusalStatus(err.code), code: err.code, error: err.message, target: 'registrar', published: false, diff: counts }
        }
        console.error('[domain-dns] registrar write failed:', err instanceof Error ? err.message : err)
        return {
          ok: false, status: 502, error: 'Registrar sync failed. Nothing was changed. Please try again or contact support.',
          target: 'registrar', published: false, diff: counts,
        }
      }
    }
  } else {
    const res = await publishHosted(domain.name, diff, deps).catch((err: unknown) => ({
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }))
    if (!res.ok) {
      console.error(`[domain-dns] ${domain.name}: DNS hosting write failed: ${res.detail}`)
      return {
        ok: false, status: 502, error: 'Our DNS servers did not accept the change. Nothing was changed. Please try again.',
        target: 'hosted', published: false, diff: counts,
      }
    }
  }

  await db.$transaction([
    ...(diff.remove.length ? [db.dnsRecord.deleteMany({ where: { id: { in: diff.remove.map((r) => r.id) }, domainId: domain.id } })] : []),
    ...diff.update.map((u) => db.dnsRecord.update({ where: { id: u.id }, data: { ttl: u.ttl, proxied: u.proxied } })),
    ...diff.create.map((r) =>
      db.dnsRecord.create({
        data: { domainId: domain.id, type: r.type, name: r.name, value: r.value, ttl: r.ttl, priority: r.priority, proxied: r.proxied },
      })
    ),
  ])
  const records = await db.dnsRecord.findMany({ where: { domainId: domain.id }, orderBy: { createdAt: 'asc' } })
  return { ok: true, target: target.kind, published: true, diff: counts, records }
}
