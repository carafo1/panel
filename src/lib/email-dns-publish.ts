/**
 * Publish email DNS for customer mail domains whose zone WE host (PowerDNS).
 *
 * A mail domain whose zone is on our nameservers has nobody else to publish
 * its DKIM, DMARC and client-autodiscovery records: the customer cannot add
 * them at a registrar that is no longer authoritative, and the panel used to
 * publish only A/MX/SPF when it took the zone over. Mail then went out
 * unsigned with no DMARC policy and was filtered as spam (seen live: a
 * customer domain with a 2048-bit key in Mailcow and no DKIM record at all).
 *
 * What is published, per domain:
 *   - DKIM   TXT   <selector>._domainkey.<domain>  — Mailcow's key (created
 *                  in Mailcow first if missing: 2048-bit, selector "mail")
 *   - DMARC  TXT   _dmarc.<domain>                  — see dmarcRecordValue()
 *   - CNAME        autodiscover.<domain>, autoconfig.<domain> → mail host
 *
 * Rules (the planner below is pure and unit-tested):
 *   - Only for zones that exist in our PowerDNS, and only for domains Mailcow
 *     actually hosts. Never the platform's own domain.
 *   - Create only when missing. A record the customer edited to a different
 *     value is kept as is and reported, never overwritten.
 *   - The one exception is DKIM: when a DKIM record at our selector carries a
 *     different key from Mailcow's, it is replaced, because the published key
 *     must match the one Mailcow signs with or every message fails DKIM.
 *   - Other TXT values at the same name are preserved (RRsets are written
 *     whole, so they are carried into the new RRset).
 *   - A CNAME at a name we want a TXT on (delegated DKIM/DMARC) is left alone.
 *   - DMARC is published only once DKIM is in place: a quarantine policy with
 *     SPF alone breaks forwarded mail.
 *
 * Idempotent: a second run with nothing changed writes nothing.
 */
import { db } from '@/lib/db'
import { BRAND_DOMAIN, MAIL_SERVER_HOSTNAME } from '@/lib/brand-config'
import {
  fromTxtContent,
  getZoneRecords,
  isDnsHostingConfigured,
  replaceRecordSets,
  toTxtContent,
  zoneExists,
  type ZoneRecord,
} from '@/lib/dns-zones'
import { dmarcRecordValue, formatDkimTxtValue } from '@/lib/email-dns'
import { generateDkim, getDomain, isMailcowConfigured, listMailboxes } from '@/lib/mailcow'
import { listAliases } from '@/lib/mailcow-manage'

export type EmailRecordKind = 'dkim' | 'dmarc' | 'autodiscover' | 'autoconfig'

export interface PlannedChange {
  kind: EmailRecordKind
  name: string
  type: 'TXT' | 'CNAME'
  action: 'create' | 'update'
  /** The complete RRset content to write (PowerDNS content form). */
  contents: string[]
}

export interface KeptRecord {
  kind: EmailRecordKind
  name: string
  reason: 'already_published' | 'customer_value_kept' | 'cname_present' | 'no_dkim_key'
}

export interface EmailDnsPlan {
  changes: PlannedChange[]
  kept: KeptRecord[]
}

export interface EmailDnsPlanInput {
  domain: string
  /** Mail server hostname, e.g. mail.apsamo.com (no trailing dot). */
  mailHost: string
  /** Mailcow's key, or null when there is none yet. */
  dkim: { selector: string; value: string } | null
  /** Whether postmaster@<domain> can receive the DMARC reports. */
  postmasterExists: boolean
}

const lc = (s: string) => s.trim().toLowerCase().replace(/\.+$/, '')

/** The `p=` (public key) tag of a DKIM record, whitespace removed. */
function dkimKey(value: string): string {
  const m = value.replace(/\s+/g, '').match(/(?:^|;)p=([^;]*)/i)
  return m ? m[1] : ''
}

const normDmarc = (v: string) => v.toLowerCase().replace(/\s+/g, '').replace(/;+$/, '')

/**
 * Decide what to write, given what the zone holds now. Pure: no network.
 * `existing` is the zone as getZoneRecords returns it.
 */
export function planEmailDnsChanges(existing: ZoneRecord[], input: EmailDnsPlanInput): EmailDnsPlan {
  const domain = lc(input.domain)
  const mailHost = lc(input.mailHost)
  const changes: PlannedChange[] = []
  const kept: KeptRecord[] = []

  const at = (name: string) => existing.filter((r) => lc(r.name) === name)
  const txtAt = (name: string) =>
    at(name)
      .filter((r) => r.type === 'TXT')
      .map((r) => ({ content: r.content, value: fromTxtContent(r.content) }))
  const hasCname = (name: string) => at(name).some((r) => r.type === 'CNAME')

  // ── DKIM ──
  let dkimInPlace = false
  if (!input.dkim) {
    kept.push({ kind: 'dkim', name: `mail._domainkey.${domain}`, reason: 'no_dkim_key' })
  } else {
    const selector = lc(input.dkim.selector || 'mail')
    const name = `${selector}._domainkey.${domain}`
    const desired = formatDkimTxtValue(input.dkim.value)
    if (hasCname(name)) {
      kept.push({ kind: 'dkim', name, reason: 'cname_present' })
    } else {
      const txts = txtAt(name)
      const dkimTxts = txts.filter((t) => dkimKey(t.value) !== '' || /^v=dkim1/i.test(t.value.trim()))
      const others = txts.filter((t) => !dkimTxts.includes(t)).map((t) => t.content)
      if (dkimTxts.some((t) => dkimKey(t.value) === dkimKey(desired))) {
        kept.push({ kind: 'dkim', name, reason: 'already_published' })
        dkimInPlace = true
      } else {
        changes.push({
          kind: 'dkim',
          name,
          type: 'TXT',
          action: dkimTxts.length ? 'update' : 'create',
          contents: [...others, toTxtContent(desired)],
        })
        dkimInPlace = true
      }
    }
  }

  // ── DMARC ── (only alongside a working DKIM)
  {
    const name = `_dmarc.${domain}`
    const desired = dmarcRecordValue(domain, { reports: input.postmasterExists })
    if (hasCname(name)) {
      kept.push({ kind: 'dmarc', name, reason: 'cname_present' })
    } else {
      const txts = txtAt(name)
      const current = txts.filter((t) => /^v=dmarc1/i.test(t.value.trim()))
      if (current.length) {
        kept.push({
          kind: 'dmarc',
          name,
          reason: current.some((t) => normDmarc(t.value) === normDmarc(desired))
            ? 'already_published'
            : 'customer_value_kept',
        })
      } else if (!dkimInPlace) {
        kept.push({ kind: 'dmarc', name, reason: 'no_dkim_key' })
      } else {
        changes.push({
          kind: 'dmarc',
          name,
          type: 'TXT',
          action: 'create',
          contents: [...txts.map((t) => t.content), toTxtContent(desired)],
        })
      }
    }
  }

  // ── Autodiscover / autoconfig ──
  for (const kind of ['autodiscover', 'autoconfig'] as const) {
    const name = `${kind}.${domain}`
    const recs = at(name)
    if (recs.length === 0) {
      changes.push({ kind, name, type: 'CNAME', action: 'create', contents: [`${mailHost}.`] })
    } else {
      const same = recs.length === 1 && recs[0].type === 'CNAME' && lc(recs[0].content) === mailHost
      kept.push({ kind, name, reason: same ? 'already_published' : 'customer_value_kept' })
    }
  }

  return { changes, kept }
}

// ─── Live publishing ───────────────────────────────────────────────────────

/** Everything that reaches the network. Injectable so tests never do. */
export interface EmailDnsDeps {
  dnsConfigured: () => boolean
  mailcowConfigured: () => boolean
  zoneExists: (domain: string) => Promise<boolean>
  getZoneRecords: (domain: string) => Promise<ZoneRecord[]>
  replaceRecordSets: typeof replaceRecordSets
  /** Mailcow's DKIM for the domain; null = domain not in Mailcow. Throws on lookup failure. */
  getDkim: (domain: string) => Promise<{ inMailcow: boolean; dkim: { selector: string; value: string } | null }>
  /** Create a key in Mailcow (2048-bit, selector "mail"). */
  createDkim: (domain: string) => Promise<{ selector: string; value: string } | null>
  postmasterExists: (domain: string) => Promise<boolean>
  mailHost: string
  platformDomain: string
  log: (line: string) => void
}

const realDeps: EmailDnsDeps = {
  dnsConfigured: isDnsHostingConfigured,
  mailcowConfigured: isMailcowConfigured,
  zoneExists,
  getZoneRecords,
  replaceRecordSets,
  getDkim: async (domain) => {
    const res = await getDomain(domain)
    if (!res.success) {
      if (/not found/i.test(res.error || '')) return { inMailcow: false, dkim: null }
      throw new Error(res.error || 'Mailcow lookup failed')
    }
    const d = res.domain?.dkim
    return {
      inMailcow: Boolean(res.domain),
      dkim: d?.public ? { selector: d.selector || 'mail', value: d.public } : null,
    }
  },
  createDkim: async (domain) => {
    // generateDkim reads an existing key first and only POSTs add/dkim
    // (2048-bit, selector "mail") when there is none.
    const res = await generateDkim(domain, 'mail')
    return res.success && res.publicKey ? { selector: res.selector || 'mail', value: res.publicKey } : null
  },
  postmasterExists: async (domain) => {
    const address = `postmaster@${domain}`
    const boxes = await listMailboxes(domain).catch(() => null)
    if (boxes?.success && boxes.mailboxes?.some((m) => m.address.toLowerCase() === address && m.active)) {
      return true
    }
    const aliases = await listAliases([domain]).catch(() => [])
    // An alias for postmaster@, or a catch-all for the domain, also delivers.
    return aliases.some(
      (a) => a.active && (a.address.toLowerCase() === address || a.address.toLowerCase() === `@${domain}`)
    )
  },
  mailHost: MAIL_SERVER_HOSTNAME,
  platformDomain: BRAND_DOMAIN,
  log: (line) => console.log(line),
}

export interface EmailDnsPublishResult {
  domain: string
  status: 'published' | 'unchanged' | 'skipped' | 'error'
  reason?: string
  changes: Array<Pick<PlannedChange, 'kind' | 'name' | 'type' | 'action'>>
  kept: KeptRecord[]
}

/**
 * Publish the email records for one domain, if its zone is ours. Never throws.
 */
export async function publishEmailDnsForDomain(
  rawDomain: string,
  overrides: Partial<EmailDnsDeps> = {}
): Promise<EmailDnsPublishResult> {
  const deps = { ...realDeps, ...overrides }
  const domain = lc(rawDomain)
  const base = { domain, changes: [], kept: [] }
  const platform = lc(deps.platformDomain)

  if (!deps.dnsConfigured()) return { ...base, status: 'skipped', reason: 'dns_hosting_not_configured' }
  // Without a real Mailcow there is no real key, and a fake one in DNS is
  // worse than none.
  if (!deps.mailcowConfigured()) return { ...base, status: 'skipped', reason: 'mailcow_not_configured' }
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) return { ...base, status: 'skipped', reason: 'invalid_domain' }
  if (domain === platform || domain.endsWith(`.${platform}`)) {
    return { ...base, status: 'skipped', reason: 'platform_domain' }
  }

  try {
    if (!(await deps.zoneExists(domain))) return { ...base, status: 'skipped', reason: 'zone_not_hosted' }

    const looked = await deps.getDkim(domain)
    // Autodiscover pointing at our mail server is wrong for a domain whose
    // mail is hosted elsewhere, so nothing is published for it.
    if (!looked.inMailcow) return { ...base, status: 'skipped', reason: 'not_a_mailcow_domain' }

    let dkim = looked.dkim
    if (!dkim) {
      dkim = await deps.createDkim(domain).catch(() => null)
      if (dkim) deps.log(`[email-dns] ${domain}: created a DKIM key in Mailcow (selector ${dkim.selector})`)
      else deps.log(`[email-dns] ${domain}: no DKIM key in Mailcow and creating one failed; DKIM/DMARC not published`)
    }

    const postmaster = await deps.postmasterExists(domain).catch(() => false)
    const existing = await deps.getZoneRecords(domain)
    const plan = planEmailDnsChanges(existing, {
      domain,
      mailHost: deps.mailHost,
      dkim,
      postmasterExists: postmaster,
    })

    const keptNote = plan.kept
      .filter((k) => k.reason !== 'already_published')
      .map((k) => `${k.kind}=${k.reason}`)
      .join(', ')

    if (plan.changes.length === 0) {
      if (keptNote) deps.log(`[email-dns] ${domain}: nothing written (${keptNote})`)
      return { ...base, status: 'unchanged', kept: plan.kept }
    }

    const write = await deps.replaceRecordSets(
      domain,
      plan.changes.map((c) => ({ name: c.name, type: c.type, contents: c.contents }))
    )
    const summary = plan.changes.map((c) => ({ kind: c.kind, name: c.name, type: c.type, action: c.action }))
    if (!write.ok) {
      deps.log(`[email-dns] ${domain}: write failed: ${write.detail}`)
      return { ...base, status: 'error', reason: write.detail, changes: summary, kept: plan.kept }
    }
    deps.log(
      `[email-dns] ${domain}: ${summary.map((c) => `${c.action}d ${c.type} ${c.name}`).join('; ')}` +
        (keptNote ? ` (kept: ${keptNote})` : '')
    )
    return { ...base, status: 'published', changes: summary, kept: plan.kept }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    deps.log(`[email-dns] ${domain}: failed: ${msg.slice(0, 200)}`)
    return { ...base, status: 'error', reason: msg.slice(0, 200) }
  }
}

/**
 * Hook for the places that set up mail for a domain. Fire-and-forget: setup
 * must not wait on, or fail because of, DNS publishing; the hourly sweep
 * retries anything that did not land.
 */
export function publishEmailDnsInBackground(domain: string): void {
  void publishEmailDnsForDomain(domain).catch(() => {})
}

/** Customer mail domains the panel knows about. */
async function knownMailDomains(): Promise<string[]> {
  const [services, domains] = await Promise.all([
    db.emailService.findMany({ where: { status: 'active' }, select: { domain: true } }),
    db.domain.findMany({
      where: { emailHosted: true, status: { notIn: ['deleted', 'expired'] } },
      select: { name: true },
    }),
  ])
  return [...new Set([...services.map((s) => lc(s.domain)), ...domains.map((d) => lc(d.name))])]
}

export interface EmailDnsSweepSummary {
  examined: number
  published: string[]
  errors: Array<{ domain: string; reason: string }>
  skipped?: string
}

/** Reconcile sweep: publish missing email records for every known mail domain. */
export async function sweepEmailDns(overrides: Partial<EmailDnsDeps> = {}): Promise<EmailDnsSweepSummary> {
  const deps = { ...realDeps, ...overrides }
  if (!deps.dnsConfigured()) return { examined: 0, published: [], errors: [], skipped: 'dns_hosting_not_configured' }
  if (!deps.mailcowConfigured()) return { examined: 0, published: [], errors: [], skipped: 'mailcow_not_configured' }

  const domains = await knownMailDomains()
  const summary: EmailDnsSweepSummary = { examined: domains.length, published: [], errors: [] }
  // Sequential on purpose: a handful of PowerDNS/Mailcow calls per domain,
  // once an hour; no reason to burst either API.
  for (const d of domains) {
    const r = await publishEmailDnsForDomain(d, overrides)
    if (r.status === 'published') summary.published.push(d)
    if (r.status === 'error') summary.errors.push({ domain: d, reason: r.reason || 'unknown' })
  }
  return summary
}
