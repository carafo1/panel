/**
 * Customer-safe text
 * ==================
 *
 * Build logs, migration logs and stage messages mix the customer's own build
 * output (which they need) with the platform's internals: container names
 * (`deployhub-<slug>`), the internal slug, the site's folder on the host
 * (`/opt/deployhub/projects/<slug>`), and the retired `<slug>.<brand>`
 * address. Docker Compose itself prints several of these
 * ("Container deployhub-foo Started", "Network foo_default Created"), so they
 * cannot all be kept out at the source.
 *
 * `scrubInternals` rewrites them for a customer's eyes. Admin views read the
 * raw text. Pure and dependency-free.
 */

import { platformDomain } from '@/lib/site-address'

export interface InternalNames {
  /** Absolute folder of the site on its server. */
  deployPath?: string | null
  /** Docker container name, normally `deployhub-<slug>`. */
  containerName?: string | null
  /** Internal slug, e.g. `qansorobad-695a`. */
  slug?: string | null
  /** Internal site key (`<slug>.<brand>`). */
  subdomain?: string | null
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Matches `value` only where it is not part of a longer word. */
function bounded(value: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(value)}(?![A-Za-z0-9])`, 'g')
}

/**
 * Text with the platform's internal names replaced:
 *
 *   <deployPath>/x            -> /x            (paths as the file manager shows them)
 *   <deployPath>              -> the site folder
 *   other /opt/deployhub|apsamo paths -> [server path]
 *   <containerName>-db        -> site-database
 *   <containerName>, deployhub-* -> site
 *   <slug>.<brand> / subdomain -> your site
 *   <slug>                    -> site
 *   the `deployhub` network   -> platform network
 */
export function scrubInternals(text: string, names: InternalNames = {}, brand = platformDomain()): string {
  if (!text) return text
  let out = text

  const deployPath = (names.deployPath || '').trim().replace(/\/+$/, '')
  if (deployPath.length > 1) {
    out = out.split(`${deployPath}/`).join('/')
    out = out.split(deployPath).join('the site folder')
  }
  out = out.replace(/\/opt\/(?:deployhub|apsamo)(?:\/[^\s'"`,;)\]…]*)?/g, '[server path]')

  const container = (names.containerName || '').trim()
  if (container) {
    out = out.replace(bounded(`${container}-db`), 'site-database')
    out = out.replace(bounded(container), 'site')
  }
  out = out.replace(/(?<![A-Za-z0-9])deployhub-db-[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?/g, 'site-database')
  out = out.replace(/(?<![A-Za-z0-9])deployhub-[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?-db(?![A-Za-z0-9])/g, 'site-database')
  out = out.replace(/(?<![A-Za-z0-9])deployhub-[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?/g, 'site')

  const slug = (names.slug || '').trim()
  const keys = new Set<string>()
  if (names.subdomain) keys.add(names.subdomain.trim().toLowerCase())
  if (slug && brand) keys.add(`${slug}.${brand}`.toLowerCase())
  for (const key of keys) {
    if (key) out = out.replace(new RegExp(`(?<![A-Za-z0-9.-])(?:https?:\\/\\/)?${escapeRe(key)}(?![A-Za-z0-9])\\/?`, 'gi'), 'your site')
  }
  if (slug.length >= 3) out = out.replace(bounded(slug), 'site')

  // Image names (`deployhub/wordpress:latest`) keep only the part that means
  // something; a bare `deployhub` is the Docker network.
  out = out.replace(/(?<![A-Za-z0-9_-])deployhub\//g, '')
  out = out.replace(/(?<![A-Za-z0-9_-])deployhub(?![A-Za-z0-9-])/g, 'platform network')
  // SSH/network errors name the server's IP ("connect ETIMEDOUT 203.0.113.5:22"),
  // which customers are not shown anywhere else.
  out = out.replace(
    /\b(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET)\s+\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?/g,
    '$1 (server)'
  )
  return out
}

/** `scrubInternals` for an optional value. */
export function scrubOptional(text: string | null | undefined, names: InternalNames = {}): string | null {
  return text == null ? null : scrubInternals(text, names)
}
