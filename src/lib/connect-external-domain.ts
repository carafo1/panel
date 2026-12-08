/**
 * Connecting a domain the customer already owns elsewhere to their account
 * (Domains → "Connect a domain you own"), and listing the domains their
 * websites use that are not yet rows in the Domains table.
 *
 * Connecting creates an EXTERNAL Domain row only: no registrar call and no
 * registration claim (provider/registrar stay "external", no externalId), so
 * every registrar-only control stays off for it (see domain-ownership.ts).
 *
 * The row starts as an UNPROVEN claim (status pending_verification) with a
 * TXT challenge and becomes active once control is proven (TXT record,
 * delegation to our nameservers, or the account's own verified website on
 * the name). An unproven claim never blocks anyone: another account that
 * connects the same name takes it over, and it expires after CLAIM_TTL_DAYS.
 */
import { db } from '@/lib/db'
import { BRAND_DOMAIN } from '@/lib/brand-config'
import { isValidHostname, isReservedHostname, findConflict } from '@/lib/custom-domains'
import { normalizeDomainInput, splitHostname } from '@/lib/hostname-zone'
import { APSAMO_NAMESERVERS } from '@/lib/dns-zones'
import {
  verificationRecord,
  isDisplaceableClaim,
  proveDomainControl,
  markClaimVerified,
  rowProvesOwnership,
  MAX_EXTERNAL_DOMAINS,
  MAX_PENDING_CLAIMS,
  type DnsProbe,
  type VerificationRecord,
} from '@/lib/domain-verification'
import { isRegistrarManaged } from '@/lib/domain-ownership'

export interface ExternalDomainSetup {
  /** Delegate here to let us host the DNS zone (recommended). */
  nameservers: string[]
  /** Or keep their DNS host and point the apex at this server. */
  aRecord: { type: 'A'; name: '@'; value: string } | null
  /** Proves control of the domain. */
  txt: VerificationRecord
}

export type ConnectDomainResult =
  | {
      ok: true
      created: boolean
      /** True when the row is owned (registrar-managed or proven). */
      verified: boolean
      /** True when another account's unproven claim was replaced. */
      tookOver?: boolean
      domain: { id: string; name: string; status: string }
      setup: ExternalDomainSetup
    }
  | { ok: false; status: number; code: string; error: string; setup?: ExternalDomainSetup }

/** First active server's IPv4, for the "point an A record" instructions. */
async function serverIp(): Promise<string | null> {
  const s = await db.server
    .findFirst({ where: { status: 'active' }, orderBy: { usedRamGB: 'asc' }, select: { ip: true } })
    .catch(() => null)
  return s?.ip ?? null
}

/** Everything a customer needs to finish connecting `name`. */
export async function externalDomainSetup(userId: string, name: string): Promise<ExternalDomainSetup> {
  const ip = await serverIp()
  return {
    nameservers: [...APSAMO_NAMESERVERS],
    aRecord: ip ? { type: 'A', name: '@', value: ip } : null,
    txt: verificationRecord(userId, name),
  }
}

async function createClaim(userId: string, name: string) {
  return db.domain.create({
    data: {
      userId,
      name,
      // Unproven until DNS (or the account's own verified website) says so.
      status: 'pending_verification',
      registrar: 'external',
      provider: 'external',
      // External: no registrar relationship. These defaults would otherwise
      // read as "privacy on / locked / auto-renew" for a domain we cannot
      // query (the API reports them as null for external rows anyway).
      autoRenew: false,
      whoisPrivacy: false,
      locked: false,
      verification: {
        create: { verificationCode: verificationRecord(userId, name).value, verified: false },
      },
    },
    select: { id: true, name: true, status: true },
  })
}

export async function connectExternalDomain(opts: {
  userId: string
  domain: unknown
  /** Injected in tests; live DNS otherwise. */
  probe?: DnsProbe
}): Promise<ConnectDomainResult> {
  const raw = typeof opts.domain === 'string' ? opts.domain : ''
  const name = normalizeDomainInput(raw)
  if (!name) {
    return { ok: false, status: 400, code: 'DOMAIN_REQUIRED', error: 'Enter the domain you own, like example.com.' }
  }
  if (!isValidHostname(name)) {
    return { ok: false, status: 400, code: 'INVALID_DOMAIN', error: `"${name}" is not a valid domain name. Use a format like example.com.` }
  }
  if (isReservedHostname(name, BRAND_DOMAIN)) {
    return {
      ok: false,
      status: 400,
      code: 'RESERVED_DOMAIN',
      error: `${name} belongs to the platform and cannot be connected. Use a domain you own.`,
    }
  }
  const { isSubdomain, zone } = splitHostname(name)
  if (isSubdomain) {
    return {
      ok: false,
      status: 400,
      code: 'SUBDOMAIN',
      error: `${name} is a subdomain. Connect ${zone} instead; you can point ${name} at a website from that website's Domains & SSL page.`,
    }
  }

  const setup = await externalDomainSetup(opts.userId, name)

  // Already a row? Idempotent for the same customer. For anyone else it
  // blocks only when it is owned (registrar-managed or proven); an unproven
  // claim is replaced (Domain.name is unique platform-wide: one row per name).
  const existing = await db.domain.findUnique({
    where: { name },
    select: {
      id: true, userId: true, name: true, status: true, provider: true, registrar: true,
      externalId: true, emailHosted: true,
      verification: { select: { verified: true, createdAt: true, verificationCode: true } },
    },
  })
  let tookOver = false
  if (existing && existing.userId === opts.userId) {
    if (existing.status === 'deleted') {
      await db.$transaction([
        db.domain.update({ where: { id: existing.id }, data: { status: 'pending_verification' } }),
        db.domainVerification.upsert({
          where: { domainId: existing.id },
          create: { domainId: existing.id, verificationCode: setup.txt.value, verified: false },
          update: { verificationCode: setup.txt.value, verified: false, verifiedAt: null },
        }),
      ])
      existing.status = 'pending_verification'
    }
    const verified = isRegistrarManaged(existing) || (await rowProvesOwnership(existing))
    return { ok: true, created: false, verified, domain: { id: existing.id, name, status: existing.status }, setup }
  }
  if (existing) {
    if (!(await isDisplaceableClaim(existing))) {
      return {
        ok: false,
        status: 409,
        code: 'DOMAIN_IN_USE',
        error: `${name} is already connected to another account on this platform. Contact support if you own it.`,
      }
    }
  }

  // A website on this platform already serves it: allowed only when that
  // website belongs to this customer.
  const clash = await findConflict(name)
  if (clash.conflict) {
    const owner = await db.project.findUnique({ where: { id: clash.owner }, select: { userId: true } })
    if (owner?.userId !== opts.userId) {
      return {
        ok: false,
        status: 409,
        code: 'DOMAIN_IN_USE',
        error: `${name} is already used by a website in another account on this platform.`,
      }
    }
  }

  // Caps: external connections are free, so bound them (and bound unproven
  // claims tighter, so one account cannot squat names in bulk).
  const [externalCount, pendingCount] = await Promise.all([
    db.domain.count({ where: { userId: opts.userId, status: { not: 'deleted' }, externalId: null } }),
    db.domain.count({ where: { userId: opts.userId, status: 'pending_verification' } }),
  ])
  if (externalCount >= MAX_EXTERNAL_DOMAINS) {
    return {
      ok: false,
      status: 422,
      code: 'EXTERNAL_LIMIT',
      error: `You can connect up to ${MAX_EXTERNAL_DOMAINS} domains registered elsewhere. Remove one you no longer use first.`,
    }
  }
  if (pendingCount >= MAX_PENDING_CLAIMS) {
    return {
      ok: false,
      status: 422,
      code: 'PENDING_LIMIT',
      error: `You have ${pendingCount} domains still waiting for verification. Verify or remove some of them first.`,
    }
  }

  let row: { id: string; name: string; status: string }
  if (existing) {
    // Replace the other account's unproven claim. The row (with its DNS
    // drafts and challenge) belonged to them, so it goes entirely; nothing
    // carrying mail is ever displaced (isDisplaceableClaim).
    row = await db.$transaction(async (tx) => {
      await tx.domain.delete({ where: { id: existing.id } })
      return tx.domain.create({
        data: {
          userId: opts.userId,
          name,
          status: 'pending_verification',
          registrar: 'external',
          provider: 'external',
          autoRenew: false,
          whoisPrivacy: false,
          locked: false,
          verification: { create: { verificationCode: setup.txt.value, verified: false } },
        },
        select: { id: true, name: true, status: true },
      })
    })
    tookOver = true
  } else {
    row = await createClaim(opts.userId, name)
  }

  // Already provable (their own verified website on it, the TXT record
  // published ahead of time, or delegation to us)? Verify at once.
  const proof = await proveDomainControl(opts.userId, name, { probe: opts.probe }).catch(() => ({ verified: false as const }))
  if (proof.verified && 'method' in proof && proof.method) {
    await markClaimVerified(row.id, opts.userId, name, proof.method)
    row = { ...row, status: 'active' }
  }

  return { ok: true, created: true, verified: row.status === 'active', tookOver, domain: row, setup }
}

/**
 * Can a NEW website use this hostname? Mirrors the platform-wide conflict
 * check site creation runs, so the wizard can say so at the address step
 * instead of only on the last one.
 */
export async function hostnameUseForNewSite(
  userId: string,
  domain: unknown
): Promise<{ valid: boolean; inUse: boolean; ownSite: string | null; message: string | null }> {
  const name = normalizeDomainInput(typeof domain === 'string' ? domain : '')
  if (!name || !isValidHostname(name)) {
    return { valid: false, inUse: false, ownSite: null, message: 'That does not look like a domain. Use a format like example.com.' }
  }
  const clash = await findConflict(name)
  if (!clash.conflict) return { valid: true, inUse: false, ownSite: null, message: null }
  const owner = await db.project.findUnique({ where: { id: clash.owner }, select: { userId: true, name: true } })
  if (owner?.userId === userId) {
    return {
      valid: true,
      inUse: true,
      ownSite: owner.name,
      message: `Your domain is already used by another website (${owner.name}). Remove it there first, or choose a different domain.`,
    }
  }
  return {
    valid: true,
    inUse: true,
    ownSite: null,
    message: `${name} is already used by another website on this platform.`,
  }
}

export interface WebsiteZone {
  /** Registrable name the website hostnames sit under. */
  name: string
  verified: boolean
  sites: Array<{ projectId: string; projectName: string; hostname: string; verified: boolean }>
}

/**
 * Domains the customer's own websites use that are not rows in the Domains
 * table yet, grouped by registrable name (www.example.com and example.com
 * are one entry). Owner-scoped: only projects whose userId is the caller.
 */
export async function websiteOnlyZones(userId: string, knownNames: Iterable<string>): Promise<WebsiteZone[]> {
  const known = new Set(Array.from(knownNames, (n) => n.toLowerCase()))
  const projects = await db.project.findMany({
    where: { userId, status: { not: 'deleting' } },
    select: {
      id: true,
      name: true,
      customDomain: true,
      websiteDomains: { select: { domain: true, verified: true } },
    },
  })
  const zones = new Map<string, WebsiteZone>()
  const add = (projectId: string, projectName: string, hostname: string, verified: boolean) => {
    const host = hostname.trim().toLowerCase()
    if (!host || isReservedHostname(host, BRAND_DOMAIN) || !isValidHostname(host)) return
    const { zone } = splitHostname(host)
    if (known.has(zone) || known.has(host)) return
    const z = zones.get(zone) ?? { name: zone, verified: false, sites: [] }
    if (!z.sites.some((s) => s.projectId === projectId && s.hostname === host)) {
      z.sites.push({ projectId, projectName, hostname: host, verified })
    }
    z.verified = z.verified || verified
    zones.set(zone, z)
  }
  for (const p of projects) {
    for (const wd of p.websiteDomains) add(p.id, p.name, wd.domain, wd.verified)
    // Legacy primary kept only in customDomain (verified by definition: it is
    // what the proxy serves).
    if (p.customDomain && !p.websiteDomains.some((w) => w.domain.toLowerCase() === p.customDomain!.toLowerCase())) {
      add(p.id, p.name, p.customDomain, true)
    }
  }
  return Array.from(zones.values()).sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * One status for an external domain, used by every API response so the list,
 * the detail header and the connection card never contradict each other:
 *
 *   pending_verification  claim not proven yet (TXT / nameservers needed)
 *   verified              proven, not attached to a website
 *   pending_dns           attached to a website, DNS not pointing here yet
 *   finishing_setup       DNS points here, zone/certificate still being set up
 *   connected             serving from this server
 */
export function externalDomainStatus(
  row: { status: string },
  conn?: { verified: boolean; sslStatus: string; zoneCreated: boolean } | null
): string {
  if (row.status === 'deleted') return 'deleted'
  if (row.status !== 'active') return 'pending_verification'
  if (!conn) return 'verified'
  if (conn.verified && (conn.sslStatus === 'issued' || conn.zoneCreated)) return 'connected'
  if (conn.verified) return 'finishing_setup'
  return 'pending_dns'
}
