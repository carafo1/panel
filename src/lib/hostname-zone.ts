/**
 * Hostname helpers shared by server routes and client components.
 * Pure and dependency-free. For display and de-duplication only, never for
 * authorization.
 */

/**
 * Two-label public suffixes common among our customers. Not a full public
 * suffix list: it only has to tell `example.co.uk` (a registrable name) from
 * `shop.example.com` (a subdomain) for display, never for authorization.
 */
const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'co.nz', 'org.nz', 'net.nz',
  'co.za', 'org.za', 'com.so', 'net.so', 'org.so', 'co.ke', 'or.ke', 'com.ng',
  'com.eg', 'com.sa', 'com.tr', 'com.br', 'com.mx', 'com.ar', 'co.in', 'net.in',
  'org.in', 'co.jp', 'ne.jp', 'or.jp', 'com.cn', 'net.cn', 'org.cn', 'com.sg',
  'com.my', 'co.il', 'com.pk', 'com.ph', 'com.vn', 'co.id', 'com.hk', 'co.kr',
  'com.tw', 'com.qa', 'com.kw', 'com.om', 'com.bh', 'com.et', 'co.ug', 'co.tz',
  'com.gh', 'co.zw', 'com.ly', 'com.dj', 'ae.org', 'co.ae',
])

/** Split a hostname into its registrable zone and the record name inside it. */
export function splitHostname(host: string): { zone: string; name: string; isSubdomain: boolean } {
  const h = host.trim().toLowerCase().replace(/\.$/, '')
  const labels = h.split('.').filter(Boolean)
  if (labels.length <= 2) return { zone: h, name: '@', isSubdomain: false }
  const lastTwo = labels.slice(-2).join('.')
  const zoneLabels = MULTI_LABEL_SUFFIXES.has(lastTwo) ? 3 : 2
  if (labels.length <= zoneLabels) return { zone: h, name: '@', isSubdomain: false }
  return {
    zone: labels.slice(-zoneLabels).join('.'),
    name: labels.slice(0, labels.length - zoneLabels).join('.'),
    isSubdomain: true,
  }
}

/**
 * Normalise what a customer pastes as a domain: drops a scheme, credentials,
 * port, path, query and a trailing dot. `https://www.Example.com/shop?x=1`
 * becomes `www.example.com`.
 */
export function normalizeDomainInput(raw: string): string {
  let v = raw.trim().toLowerCase()
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  v = v.replace(/^[^@/]*@/, '')
  v = v.split(/[/?#]/)[0]
  v = v.replace(/:\d+$/, '')
  return v.replace(/\.+$/, '')
}
