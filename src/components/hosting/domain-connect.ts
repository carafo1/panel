/**
 * What a customer must change at their DNS host to connect a domain, derived
 * from the connection method the domain record actually has.
 *
 * The website wizard's success screen and the Domains & SSL tab both render
 * these steps (domain-connect-instructions.tsx), so the two screens can never
 * disagree again: one used to ask for A + TXT records while the other waited
 * for a nameserver change for the very same domain.
 *
 * Pure and dependency-free so it is unit-tested and safe in client code.
 */

export type ConnectionMethod = 'nameserver' | 'manual'

import { splitHostname } from '@/lib/hostname-zone'

export { splitHostname }

export interface ConnectRecord {
  type: 'NS' | 'A' | 'CNAME' | 'TXT'
  name: string
  /** One or more values; null when the value is not known (ask support). */
  values: string[] | null
}

export interface ConnectPlan {
  method: ConnectionMethod
  /** Where the change is made, in words. */
  where: 'registrar' | 'dns-host'
  /** Nameservers to enter at the registrar (apex + nameserver method only). */
  nameservers: string[]
  /** DNS records to create (everything else). */
  records: ConnectRecord[]
  zone: string
  isSubdomain: boolean
}

export const UNKNOWN_SERVER_ADDRESS = 'Ask support for the server address'

/**
 * The steps for one domain.
 *
 *   nameserver + apex      → set the domain's nameservers at the registrar.
 *   nameserver + subdomain → NS records named after the subdomain label, at
 *                            the parent domain's DNS host (a registrar can
 *                            only delegate whole domains).
 *   manual                 → an A record named `@` or the subdomain label,
 *                            pointing at the server; plus the TXT proof when
 *                            the server address is not known, so there is
 *                            always something the customer can add.
 */
export function connectPlan(opts: {
  domain: string
  method?: string | null
  nameservers?: string[] | null
  ips?: string[] | null
  txtPrefix?: string | null
  verificationToken?: string | null
}): ConnectPlan {
  const method: ConnectionMethod = opts.method === 'manual' ? 'manual' : 'nameserver'
  const { zone, name, isSubdomain } = splitHostname(opts.domain)
  const ns = (opts.nameservers ?? []).filter(Boolean)
  const ips = (opts.ips ?? []).filter(Boolean)

  if (method === 'nameserver') {
    if (!isSubdomain) {
      return { method, where: 'registrar', nameservers: ns, records: [], zone, isSubdomain }
    }
    return {
      method,
      where: 'dns-host',
      nameservers: [],
      records: [{ type: 'NS', name, values: ns.length ? ns : null }],
      zone,
      isSubdomain,
    }
  }

  const records: ConnectRecord[] = [{ type: 'A', name, values: ips.length ? ips : null }]
  if (!ips.length && opts.verificationToken && opts.txtPrefix) {
    records.push({
      type: 'TXT',
      name: isSubdomain ? `${opts.txtPrefix}.${name}` : opts.txtPrefix,
      values: [opts.verificationToken],
    })
  }
  return { method, where: 'dns-host', nameservers: [], records, zone, isSubdomain }
}

export { normalizeDomainInput } from '@/lib/hostname-zone'
