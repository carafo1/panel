/**
 * Connecting a domain the customer already owns elsewhere to their account
 * (Domains → "Connect a domain you own"), and listing the domains their
 * websites use that are not yet rows in the Domains table.
 *
 * Connecting creates an EXTERNAL Domain row only: no registrar call, no
 * registration claim (provider/registrar stay "external", no externalId), so
 * every registrar-only control stays off for it (see domain-ownership.ts).
 * Validation is the same as for a website's custom domain: hostname shape,
 * platform names, and the platform-wide one-owner rule.
 */
import { db } from '@/lib/db'
import { BRAND_DOMAIN } from '@/lib/brand-config'
import { isValidHostname, isReservedHostname, findConflict } from '@/lib/custom-domains'
import { normalizeDomainInput, splitHostname } from '@/lib/hostname-zone'

export type ConnectDomainResult =
  | { ok: true; created: boolean; domain: { id: string; name: string } }
  | { ok: false; status: number; code: string; error: string }

export async function connectExternalDomain(opts: { userId: string; domain: unknown }): Promise<ConnectDomainResult> {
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

  // Already a row? Idempotent for the same customer, refused for anyone else
  // (Domain.name is unique platform-wide: one owner per domain).
  const existing = await db.domain.findUnique({ where: { name }, select: { id: true, userId: true, status: true } })
  if (existing) {
    if (existing.userId === opts.userId) {
      if (existing.status === 'deleted') {
        await db.domain.update({ where: { id: existing.id }, data: { status: 'active' } })
      }
      return { ok: true, created: false, domain: { id: existing.id, name } }
    }
    return {
      ok: false,
      status: 409,
      code: 'DOMAIN_IN_USE',
      error: `${name} is already connected to another account on this platform. Contact support if you own it.`,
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

  const row = await db.domain.create({
    data: {
      userId: opts.userId,
      name,
      // External: no registrar relationship. These defaults would otherwise
      // read as "privacy on / locked / auto-renew" for a domain we cannot
      // query (the API reports them as null for external rows anyway).
      status: 'active',
      registrar: 'external',
      provider: 'external',
      autoRenew: false,
      whoisPrivacy: false,
      locked: false,
    },
    select: { id: true, name: true },
  })
  return { ok: true, created: true, domain: row }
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
