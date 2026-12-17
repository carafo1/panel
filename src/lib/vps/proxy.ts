/**
 * Caddy Reverse Proxy Manager
 * ===========================
 *
 * Generates and maintains the Caddyfile entries on each VPS so that:
 *
 *   - Every project with `sslEnabled=true` gets automatic HTTPS via
 *     Let's Encrypt (Caddy's built-in ACME client handles cert issuance
 *     and renewal — no certbot needed).
 *   - HTTP→HTTPS redirects are automatic.
 *   - Requests to https://<domain>/ are reverse-proxied to the project's
 *     container on the deployhub docker network.
 *   - Sites are served on their REAL domains only (a domain in the account
 *     or a verified external one). No `<slug>.<platform domain>` host is
 *     ever written; a site with no such domain is simply not routed.
 *
 * The on-VPS Caddyfile lives at /etc/caddy/Caddyfile (Debian/Ubuntu default).
 * After every change we run `caddy reload --config /etc/caddy/Caddyfile`
 * which is non-disruptive (Caddy reloads in-place).
 *
 * In DEMO MODE we keep an in-memory snapshot of what *would* be written,
 * and report success without touching any real server.
 */
import { db } from '@/lib/db'
import { isValidHostname } from '@/lib/custom-domains'
import { isPlatformHostname } from '@/lib/site-address'
import {
  withConnection,
  exec,
  putFile,
  shellQuote,
  isVpsDemoMode,
  isServerInDemoMode,
} from './ssh'
import { getServerCredentials } from './provisioner'
import { isLocalHost, ensureDir } from './local-exec'
import { ADMIN_EMAIL, BRAND_DOMAIN } from '@/lib/brand-config'
import { caddyRedirLine, isSafeRedirect } from './redirect-rules'
import { recordCertificateStatus } from './ssl'
import path from 'path'
import fs from 'fs'

/**
 * Drop stored redirects that are unsafe to write (rows saved before input
 * validation existed). generateCaddyBlock would throw on them, and because the
 * Caddyfile is regenerated for EVERY site on the server at once, one bad row
 * would otherwise stop all tenants' proxy updates.
 */
function safeRedirectRows<T extends { fromPath: string; toUrl: string; statusCode: number }>(
  rows: T[]
): T[] {
  return rows.filter((r) => {
    if (isSafeRedirect(r)) return true
    console.error(
      `[proxy] skipping unsafe stored redirect ${JSON.stringify(r.fromPath).slice(0, 80)} — fix or delete it`
    )
    return false
  })
}

// ─── Local storage paths (for localhost servers) ─────────────────────────

const STORAGE_ROOT =
  process.env.STORAGE_ROOT || path.join(process.cwd(), 'storage')
const LOCAL_CADDY_DIR = path.join(STORAGE_ROOT, 'caddy')
const LOCAL_CADDYFILE = path.join(LOCAL_CADDY_DIR, 'Caddyfile')

export interface ProxyConfig {
  hostname: string
  /**
   * Additional VERIFIED custom domains served by the same site.
   *
   * Caddy accepts several hostnames per block (`a.com, b.com { … }`) and
   * issues a certificate for each. Only verified domains belong here — an
   * unverified one would let a customer serve a hostname they don't own.
   */
  extraHostnames?: string[]
  upstream: string // e.g. deployhub-myapp:3000 (container_name:port on deployhub net)
  ssl: boolean
  sslCertStatus?: 'none' | 'pending' | 'issued' | 'failed' | 'renewing'
  redirectToWww?: boolean
  basicAuth?: { username: string; passwordHash: string }[]
  /** Active URL redirects to inject as `redir` directives (BEFORE reverse_proxy). */
  redirects?: { fromPath: string; toUrl: string; statusCode: number }[]
  /** Active IP-block rules to inject as `@blocked client_ip ...` matchers (deny rules only). */
  ipBlocks?: { ipAddress: string; action: string }[]
  /**
   * Write this site's access log to siteAccessLogDir()/<accessLogId>.log
   * (the project id), read by lib/site-traffic-ingest for Analytics. HTTPS
   * sites only: the plain-HTTP form shares one block between sites.
   */
  accessLogId?: string
}

/**
 * Per-website access logs on each server (JSON, one file per project).
 * Kept small: rotated at 10 MiB, at most two old files and 48 hours — the
 * panel reads new lines every few minutes and keeps only hourly totals.
 */
export function siteAccessLogDir(): string {
  return process.env.SITE_ACCESS_LOG_DIR || '/var/log/caddy/sites'
}
const ACCESS_LOG_ID = /^[a-z0-9]{8,40}$/i

/** The site-block lines that write the access log. */
export function accessLogLines(accessLogId: string): string[] {
  if (!ACCESS_LOG_ID.test(accessLogId)) throw new Error(`Refusing to write proxy config: bad access log id "${accessLogId}".`)
  return [
    `    log {`,
    `      output file ${siteAccessLogDir()}/${accessLogId}.log {`,
    `        roll_size 10MiB`,
    `        roll_keep 2`,
    `        roll_keep_for 48h`,
    `      }`,
    `      format json`,
    `    }`,
  ]
}

/**
 * Make sure Caddy can create its access logs: the folder owned by the caddy
 * user where one exists (Caddy runs as caddy on Debian/Ubuntu). False when it
 * cannot be prepared — the Caddyfile is then written without access logs.
 */
async function prepareAccessLogDir(client: Parameters<typeof exec>[0]): Promise<boolean> {
  const dir = shellQuote(siteAccessLogDir())
  const r = await exec(
    client,
    `if id -u caddy >/dev/null 2>&1; then install -d -m 0750 -o caddy -g caddy ${dir}; else install -d -m 0750 ${dir}; fi && test -d ${dir} && echo ready`,
    { timeoutMs: 10000 }
  ).catch(() => null)
  return !!r && r.exitCode === 0 && r.stdout.includes('ready')
}

/**
 * Write, validate and reload the server's whole Caddyfile, restoring the
 * previous one when validation or the reload fails. With access logs on,
 * a failure is retried once without them, so logging can never stop a
 * site from being routed. Returns the Caddyfile that is now live.
 */
async function applyCaddyfile(
  client: Parameters<typeof exec>[0],
  configs: ProxyConfig[],
  isLocal: boolean,
  log: (m: string) => void
): Promise<string> {
  const attempt = async (accessLogs: boolean): Promise<{ ok: true; caddyfile: string } | { ok: false; error: string }> => {
    const caddyfile = generateFullCaddyfile(configs, { includePanelBlock: isLocal, accessLogs })
    log(`Writing Caddyfile (${caddyfile.length} bytes, ${configs.length} sites)…`)
    await exec(client, 'cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak 2>/dev/null || true', { timeoutMs: 5000 })
    await putFile(client, '/etc/caddy/Caddyfile.new', caddyfile, { mode: 0o644 })
    await exec(client, 'mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile', { timeoutMs: 5000 })
    const restore = () =>
      exec(client, 'mv /etc/caddy/Caddyfile.bak /etc/caddy/Caddyfile 2>/dev/null || true', { timeoutMs: 5000 })
    log('Validating Caddyfile…')
    const validate = await exec(client, 'caddy validate --config /etc/caddy/Caddyfile', { timeoutMs: 20000 })
    if (validate.exitCode !== 0) {
      await restore()
      return { ok: false, error: `Caddyfile validation failed: ${validate.stderr}` }
    }
    if (accessLogs) {
      // `caddy validate` runs as root and opens (creates) the log files;
      // hand them to the caddy user or the reload could not write them.
      const dir = shellQuote(siteAccessLogDir())
      await exec(client, `if id -u caddy >/dev/null 2>&1 && [ -d ${dir} ]; then chown -R caddy:caddy ${dir}; fi`, {
        timeoutMs: 10000,
      }).catch(() => null)
    }
    log('Reloading Caddy…')
    const reload = await exec(client, 'systemctl reload caddy', { timeoutMs: 20000 })
    if (reload.exitCode !== 0) {
      await restore()
      return { ok: false, error: `Caddy reload failed: ${reload.stderr}` }
    }
    log('Caddy reloaded successfully')
    return { ok: true, caddyfile }
  }

  const withLogs = configs.some((c) => c.ssl && c.accessLogId) && (await prepareAccessLogDir(client))
  let r = await attempt(withLogs)
  if (!r.ok && withLogs) {
    console.warn(`[proxy] Caddyfile with access logs was refused, writing it without: ${r.error}`)
    log('Retrying without website access logs…')
    r = await attempt(false)
  }
  if (!r.ok) throw new Error(r.error)
  return r.caddyfile
}

export interface ProjectProxyResult {
  ok: boolean
  message: string
  configSnippet?: string
}

// ─── Configure a project's proxy entry ───────────────────────────────────

/**
 * Add or update the Caddyfile entry for a project. The project's real domain
 * is mapped to the container's address on the deployhub docker network. A
 * project with no connected domain gets no entry (it keeps running, unrouted).
 */
export async function configureProjectProxy(
  projectId: string,
  opts: { onLog?: (msg: string) => void } = {}
): Promise<ProjectProxyResult> {
  const log = (m: string) => opts.onLog?.(m)
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) throw new Error(`Project ${projectId} not found`)
  if (!project.serverId || !project.server) {
    throw new Error('Project has no server assigned')
  }
  if (!project.containerName) {
    throw new Error('Project has no container — deploy first')
  }

  // Never the internal subdomain: a site is only served on a real domain.
  let hostname: string | null =
    project.customDomain && !isPlatformHostname(project.customDomain, BRAND_DOMAIN)
      ? project.customDomain
      : null
  const upstream = `${project.containerName}:${project.containerPort || 3000}`
  const ssl = project.sslEnabled

  log(
    hostname
      ? `Configuring proxy: ${hostname} → ${upstream} (SSL: ${ssl ? 'on' : 'off'})`
      : `Configuring proxy: no domain connected yet — ${upstream} stays unrouted until one is verified`
  )

  // Demo mode: pretend we wrote the config (but still load redirects + ipBlocks
  // so the returned snippet reflects the full site block).
  if (isServerInDemoMode(project.server)) {
    if (!hostname) {
      return { ok: true, message: 'No domain connected — the site is running but not routed yet.' }
    }
    const [redirects, ipBlocks] = await Promise.all([
      db.redirect.findMany({
        where: { projectId, enabled: true },
        select: { fromPath: true, toUrl: true, statusCode: true },
      }),
      db.ipBlock.findMany({
        where: { projectId, ...activeIpRuleWhere() },
        select: { ipAddress: true, action: true },
      }),
    ])
    const snippet = generateCaddyBlock({
      hostname,
      upstream,
      ssl,
      redirects: safeRedirectRows(redirects).map((r) => ({
        fromPath: r.fromPath,
        toUrl: r.toUrl,
        statusCode: r.statusCode,
      })),
      ipBlocks: ipBlocks.map((b) => ({
        ipAddress: b.ipAddress,
        action: b.action,
      })),
    })
    if (ssl) {
      await db.project.update({
        where: { id: projectId },
        data: {
          sslCertStatus: 'issued',
          sslCertExpiry: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
        },
      })
    }
    return { ok: true, message: 'Demo mode: proxy configured', configSnippet: snippet }
  }

  // Real mode: regenerate the FULL Caddyfile from all projects on this server
  // and atomically swap it in. Each project's redirects + ipBlocks are loaded
  // so the generated Caddyfile includes `redir` and `@blocked` directives.
  const isLocal = isLocalHost(project.server?.sshHost)
  const creds = await getServerCredentials(project.serverId)
  try {
    await withConnection(creds, async (client) => {
      const { configs, servedHosts } = await buildServerProxyConfigs(project.serverId!, isLocal)
      // The hostname actually served (an unproven customDomain falls back to
      // a verified WebsiteDomain, or to nothing), so the certificate probe
      // checks the right name.
      hostname = servedHosts.get(projectId) ?? null

      // On single-box installs, include the panel's own block so regenerating
      // the Caddyfile for a project never knocks the control panel offline.
      // Write the REAL system Caddyfile + validate + reload — for BOTH localhost
      // (LocalClient runs cp/mv/caddy/systemctl on the panel host) and remote.
      const caddyfile = await applyCaddyfile(client, configs, isLocal, log)
      // Keep a copy in storage for display/debugging.
      if (isLocal) {
        try {
          await ensureDir(LOCAL_CADDY_DIR)
          fs.writeFileSync(LOCAL_CADDYFILE, caddyfile, { mode: 0o644 })
        } catch {
          /* noop */
        }
      }
      // SSL status comes from a real TLS handshake, not from "we wrote the
      // config". This used to record 'issued' with a made-up 90-day expiry
      // whether or not Caddy ever obtained a certificate.
      if (ssl && hostname) {
        const cert = await recordCertificateStatus(client, projectId, hostname)
        log(
          cert.ok
            ? `Certificate verified for ${hostname} (expires ${cert.notAfter?.toISOString().slice(0, 10)}).`
            : `Certificate for ${hostname} not verified yet — status left as pending (Caddy issues it in the background).`
        )
      }
    })

    if (!ssl || !hostname) {
      // Unrouted: no certificate is (or will be) issued for it.
      await db.project.update({
        where: { id: projectId },
        data: { sslCertStatus: 'none', sslCertExpiry: null },
      })
    }
    if (!hostname) {
      return { ok: true, message: 'No domain connected — the site is running but not routed yet.' }
    }
    const servedHostname: string = hostname

    // Re-load this project's redirects + ipBlocks for the returned snippet.
    const [snippetRedirects, snippetIpBlocks] = await Promise.all([
      db.redirect.findMany({
        where: { projectId, enabled: true },
        select: { fromPath: true, toUrl: true, statusCode: true },
      }),
      db.ipBlock.findMany({
        where: { projectId, ...activeIpRuleWhere() },
        select: { ipAddress: true, action: true },
      }),
    ])
    return {
      ok: true,
      message: `Proxy configured for ${servedHostname}`,
      configSnippet: generateCaddyBlock({
        hostname: servedHostname,
        upstream,
        ssl,
        redirects: safeRedirectRows(snippetRedirects).map((r) => ({
          fromPath: r.fromPath,
          toUrl: r.toUrl,
          statusCode: r.statusCode,
        })),
        ipBlocks: snippetIpBlocks.map((b) => ({
          ipAddress: b.ipAddress,
          action: b.action,
        })),
      }),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log(`FAILED: ${message}`)
    await db.project.update({
      where: { id: projectId },
      data: { sslCertStatus: 'failed' },
    })
    return { ok: false, message }
  }
}

/** IP rules still in force: enabled and not past their expiry. */
export function activeIpRuleWhere(now = new Date()) {
  return { enabled: true, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
}

/**
 * Site configs for every running project on a server — the single source for
 * the generated Caddyfile (configure and remove both use it).
 *
 *   - customDomain is served only when backed by a VERIFIED WebsiteDomain or
 *     an active Domain the owner holds with us; otherwise the primary (then
 *     any) verified WebsiteDomain. An unproven hostname must never reach
 *     Caddy (dangling-DNS takeover, ACME abuse).
 *   - The platform domain is never served for a site: not the internal
 *     `subdomain`, not any `*.<brand>` name that old data might carry. A
 *     project with no real domain is left out entirely (running, unrouted),
 *     so every proxy write also drops the old subdomain routes.
 *   - IP rules past their expiresAt are left out (they used to stay forever).
 */
export async function buildServerProxyConfigs(
  serverId: string,
  isLocal: boolean,
  opts: { excludeProjectId?: string; now?: Date } = {}
): Promise<{ configs: ProxyConfig[]; servedHosts: Map<string, string> }> {
  const allProjects = await db.project.findMany({
    where: {
      serverId,
      status: 'running',
      containerName: { not: null },
      ...(opts.excludeProjectId ? { id: { not: opts.excludeProjectId } } : {}),
    },
    select: {
      id: true,
      userId: true,
      customDomain: true,
      subdomain: true,
      containerName: true,
      containerPort: true,
      externalPort: true,
      sslEnabled: true,
    },
  })
  const ids = allProjects.map((p) => p.id)
  const [allRedirects, allIpBlocks, allCustomDomains, ownedDomains] = await Promise.all([
    db.redirect.findMany({
      where: { projectId: { in: ids }, enabled: true },
      select: { projectId: true, fromPath: true, toUrl: true, statusCode: true },
    }),
    db.ipBlock.findMany({
      where: { projectId: { in: ids }, ...activeIpRuleWhere(opts.now) },
      select: { projectId: true, ipAddress: true, action: true },
    }),
    // VERIFIED custom domains only. An unverified row must never reach the
    // proxy — that check is the whole point of the verify step.
    db.websiteDomain.findMany({
      where: { projectId: { in: ids }, verified: true },
      select: { projectId: true, domain: true, zoneCreated: true, isPrimary: true, connectionMethod: true },
    }),
    db.domain.findMany({
      where: {
        name: { in: allProjects.map((p) => (p.customDomain || '').toLowerCase()).filter(Boolean) },
        status: 'active',
      },
      select: { name: true, userId: true },
    }),
  ])

  const brand = (process.env.BRAND_DOMAIN || BRAND_DOMAIN).toLowerCase()
  const isCustomerHost = (h: string) => !!h && !isPlatformHostname(h, brand)
  const servedHosts = new Map<string, string>()
  for (const p of allProjects) {
    const cd = (p.customDomain || '').toLowerCase()
    const backed =
      isCustomerHost(cd) &&
      (allCustomDomains.some((d) => d.projectId === p.id && d.domain.toLowerCase() === cd) ||
        ownedDomains.some((d) => d.name.toLowerCase() === cd && d.userId === p.userId))
    if (backed) {
      servedHosts.set(p.id, p.customDomain!)
      continue
    }
    const verified = allCustomDomains.filter(
      (d) => d.projectId === p.id && isCustomerHost(d.domain.toLowerCase())
    )
    const fallback = verified.find((d) => d.isPrimary) || verified[0]
    // No real domain → not routed at all.
    if (fallback) servedHosts.set(p.id, fallback.domain.toLowerCase())
  }

  const routed = allProjects.filter((p) => servedHosts.has(p.id))
  const configs: ProxyConfig[] = routed.map((p) => ({
    hostname: servedHosts.get(p.id)!,
    // A verified domain whose DNS zone we host also gets its www. name: every
    // zone we publish has www as a CNAME to the domain, so leaving it out of
    // the proxy made www.<domain> fail (no site, no certificate).
    extraHostnames: [
      ...new Set([
        ...allCustomDomains
          .filter((d) => d.projectId === p.id)
          .flatMap((d) => {
            const name = d.domain.toLowerCase()
            // zoneCreated can be unset on domains connected through our nameservers
            // (www.<domain> then resolved here but was not routed).
            const ourZone = d.zoneCreated || d.connectionMethod === 'nameserver'
            return ourZone && !name.startsWith('www.') ? [name, `www.${name}`] : [name]
          }),
      ]),
    ].filter((h) => h !== servedHosts.get(p.id) && isCustomerHost(h)),
    // Localhost single-box: the host Caddy isn't on the docker network, so it
    // reaches the container via its published host port. Remote VPS: Caddy
    // shares the deployhub network and resolves the container name.
    upstream: isLocal
      ? `localhost:${p.externalPort || p.containerPort || 3000}`
      : `${p.containerName}:${p.containerPort || 3000}`,
    ssl: p.sslEnabled,
    redirects: safeRedirectRows(allRedirects)
      .filter((r) => r.projectId === p.id)
      .map((r) => ({ fromPath: r.fromPath, toUrl: r.toUrl, statusCode: r.statusCode })),
    ipBlocks: allIpBlocks
      .filter((b) => b.projectId === p.id)
      .map((b) => ({ ipAddress: b.ipAddress, action: b.action })),
    accessLogId: p.id,
  }))
  return { configs, servedHosts }
}

/**
 * Disable IP rules whose expiry has passed and regenerate the proxy for the
 * affected sites, so temporary bans really end. Idempotent; run every few
 * minutes from the worker. Rows are kept (disabled) for the record.
 */
export async function expireIpRules(now = new Date()): Promise<number> {
  const expired = await db.ipBlock.findMany({
    where: { enabled: true, expiresAt: { lte: now } },
    select: { id: true, projectId: true },
    take: 500,
  })
  if (expired.length === 0) return 0
  await db.ipBlock.updateMany({ where: { id: { in: expired.map((e) => e.id) } }, data: { enabled: false } })
  for (const projectId of new Set(expired.map((e) => e.projectId))) {
    const p = await db.project.findUnique({ where: { id: projectId }, select: { status: true, containerName: true } })
    if (p?.status !== 'running' || !p.containerName) continue
    await configureProjectProxy(projectId).catch((err) =>
      console.error('[proxy] regenerate after IP rule expiry failed:', err instanceof Error ? err.message : err)
    )
  }
  return expired.length
}

// ─── Remove a project's proxy entry ──────────────────────────────────────

export async function removeProjectProxy(projectId: string): Promise<ProjectProxyResult> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) return { ok: false, message: 'Project not found' }
  if (!project.serverId || !project.server) {
    return { ok: false, message: 'Project has no server' }
  }

  if (isServerInDemoMode(project.server)) {
    return { ok: true, message: 'Demo mode: proxy removed (simulated)' }
  }

  // In real mode, we just regenerate the full Caddyfile without this project
  // (since the project's status will no longer be 'running' or container will be cleared).
  try {
    // Mark the project's container as null first so regenerate skips it
    const creds = await getServerCredentials(project.serverId)
    await withConnection(creds, async (client) => {
      const isLocal = isLocalHost(project.server?.sshHost)
      const { configs } = await buildServerProxyConfigs(project.serverId!, isLocal, { excludeProjectId: projectId })
      // An invalid config or failed reload restores the previous file and
      // throws (it used to be reported as removed).
      const caddyfile = await applyCaddyfile(client, configs, isLocal, () => {})
      if (isLocal) {
        try {
          await ensureDir(LOCAL_CADDY_DIR)
          fs.writeFileSync(LOCAL_CADDYFILE, caddyfile, { mode: 0o644 })
        } catch {
          /* noop */
        }
      }
    })
    return { ok: true, message: 'Proxy entry removed' }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

// ─── Caddyfile generation ────────────────────────────────────────────────

/**
 * Generate the Caddyfile block for a single site.
 *
 * SSL on:  Caddy's automatic HTTPS — issues a Let's Encrypt cert on first
 *          request, auto-renews ~30 days before expiry. HTTP→HTTPS redirect
 *          is built-in.
 *
 * SSL off: Plain HTTP listener on port 80.
 */
/**
 * Paths no website may serve, matched at any depth (RE2-compatible, so it
 * works as a Caddy path_regexp and can be unit-tested with the JS engine):
 *   - leftovers of an import or a migration plugin: *.imported, copies of
 *     wp-config.php (wp-config.php.bak, wp-config.php.old …), archives and
 *     dumps (*.zip, *.tar*, *.tgz, *.gz, *.sql, *.wpress, *.daf, *.bak, *.bk),
 *     All-in-One WP Migration / UpdraftPlus / Duplicator backup folders;
 *   - version control and secrets: .git, .env (and .env.*);
 *   - files other hosts install into the site: monarx-analyzer.php.
 * Case-insensitive.
 */
export const BLOCKED_ANY_DEPTH_PATTERN = String.raw`(\.imported$|/wp-config\.php\.[^/]+$|\.(zip|tar|tgz|gz|bz2|xz|7z|rar|sql|wpress|daf|bak|bk)$|\.tar\.[^/]+$|/wp-content/(ai1wm-backups|updraft)(/|$)|/backups-dup-[^/]*(/|$)|/\.git(/|$)|/\.env(\.[^/]*)?$|/monarx-analyzer\.php$)`

/** The Caddy form: RE2 takes the case-insensitive flag inline. */
export const BLOCKED_ANY_DEPTH_CADDY = `(?i)${BLOCKED_ANY_DEPTH_PATTERN}`

const BLOCKED_ANY_DEPTH_JS = new RegExp(BLOCKED_ANY_DEPTH_PATTERN, 'i')

/** Is this request path refused by the any-depth block list? */
export function isBlockedWebPath(urlPath: string): boolean {
  return BLOCKED_ANY_DEPTH_JS.test(urlPath)
}

export function generateCaddyBlock(cfg: ProxyConfig): string {
  const lines: string[] = []

  // Deduplicate: the primary may also exist as a WebsiteDomain row, and a
  // hostname repeated in a Caddy site address is a config error.
  const allHosts = [cfg.hostname, ...(cfg.extraHostnames ?? [])].filter(
    (h, i, arr) => h && arr.indexOf(h) === i
  )

  // SECURITY: this Caddyfile is shared by every tenant on the server, and the
  // hostnames below are interpolated raw into the site address. A value
  // carrying a newline and a brace does not just break one site — it closes
  // this block early and opens a new one, for any hostname the author likes.
  //
  // Checked here rather than trusting callers because this is the last point
  // before the string becomes configuration, and several paths reach it.
  for (const h of allHosts) {
    if (!isValidHostname(h)) {
      throw new Error(
        `Refusing to write proxy config: "${h}" is not a valid hostname.`
      )
    }
  }

  if (cfg.ssl) {
    lines.push(`${allHosts.join(', ')} {`)
  } else {
    lines.push(`:80 {`)
    lines.push(`  @host host ${allHosts.join(' ')}`)
    lines.push(`  handle @host {`)
  }

  // ── Sensitive paths — denied before anything else can serve them. ──
  //
  // These are the files that actually get exploited on shared hosting: a
  // customer who deploys their repository with .env or .git in the webroot is
  // one request away from giving away their database password and their whole
  // source history, and a PHP handler that stops handling .php will serve
  // wp-config.php as plain text.
  //
  // Returns 404 rather than 403 on purpose — a 403 confirms the file is there.
  lines.push(`    @apsamo_blocked {`)
  lines.push(`      path /.env /.env.* /.git /.git/* /.htaccess /.htpasswd`)
  lines.push(`      path /wp-config.php /wp-config-sample.php /wp-config-docker.php`)
  lines.push(`      path /xmlrpc.php`)
  lines.push(`      path *.sql *.sql.gz *.bak *.old *.swp *.orig ~*`)
  lines.push(`      path /composer.json /composer.lock /package-lock.json /yarn.lock`)
  lines.push(`      path /Dockerfile /docker-compose.yml /docker-compose.yaml`)
  lines.push(`    }`)
  lines.push(`    respond @apsamo_blocked 404`)
  // Same idea at ANY depth: backups, archives, dumps and copies of
  // wp-config.php that imports and other hosts leave behind anywhere in the
  // tree (one path_regexp per matcher, so they share one expression).
  lines.push(`    @apsamo_blocked_any path_regexp ${BLOCKED_ANY_DEPTH_CADDY}`)
  lines.push(`    respond @apsamo_blocked_any 404`)

  // ── IP rules — injected BEFORE reverse_proxy so they take precedence. ──
  // Allow-list mode (any 'allow' rule): every other address gets 403. This
  // used to be left to the panel's own middleware, which never sees customer
  // site traffic (Caddy proxies straight to the container), so "allow only
  // my IP" left the site public. Deny rules apply as well, as before.
  const allowIps = (cfg.ipBlocks || [])
    .filter((b) => b.action === 'allow')
    .map((b) => b.ipAddress)
    .filter(Boolean)
  if (allowIps.length > 0) {
    lines.push(`    @notallowed {`)
    lines.push(`      not client_ip ${allowIps.join(' ')}`)
    lines.push(`    }`)
    lines.push(`    respond @notallowed 403`)
  }
  const denyIps = (cfg.ipBlocks || [])
    .filter((b) => b.action === 'deny')
    .map((b) => b.ipAddress)
    .filter(Boolean)
  if (denyIps.length > 0) {
    lines.push(`    @blocked {`)
    lines.push(`      client_ip ${denyIps.join(' ')}`)
    lines.push(`    }`)
    lines.push(`    respond @blocked 403`)
  }

  // ── Redirects — injected BEFORE reverse_proxy so they short-circuit. ──
  // Caddy syntax: `redir <from> <to> [code]` (code defaults to 301).
  // SECURITY: caddyRedirLine re-validates and throws, for the same reason as
  // the hostname check above — a newline plus `}` in either value would end
  // this site block and start one of the author's choosing.
  for (const r of cfg.redirects || []) {
    lines.push(`    ${caddyRedirLine(r)}`)
  }

  lines.push(`    reverse_proxy ${cfg.upstream} {`)
  lines.push(`      header_up Host {host}`)
  lines.push(`      header_up X-Real-IP {remote_host}`)
  lines.push(`      header_up X-Forwarded-For {remote_host}`)
  lines.push(`      header_up X-Forwarded-Proto {scheme}`)
  lines.push(`    }`)

  if (cfg.basicAuth && cfg.basicAuth.length > 0) {
    lines.push(`    basic_auth {`)
    for (const u of cfg.basicAuth) {
      lines.push(`      ${u.username} ${u.passwordHash}`)
    }
    lines.push(`    }`)
  }

  if (cfg.ssl) {
    lines.push(`    encode gzip zstd`)
    // Access log for Analytics (generateFullCaddyfile drops accessLogId
    // unless the log folder was prepared, see applyCaddyfile).
    if (cfg.accessLogId) lines.push(...accessLogLines(cfg.accessLogId))
    // Caddy will automatically use Let's Encrypt — no explicit tls directive needed.
    // But we can be explicit about the email for ACME account.
    // Hostname is explicit in the site address, so Caddy auto-issues a normal
    // Let's Encrypt cert. (No on_demand — that needs a global on_demand_tls ask
    // policy or Caddy refuses it.)
    const email = process.env.LE_EMAIL || ADMIN_EMAIL
    lines.push(`    tls ${email}`)
  }

  if (!cfg.ssl) {
    lines.push(`  }`)
  }
  lines.push(`}`)
  return lines.join('\n')
}

/**
 * Generate the full /etc/caddy/Caddyfile for a server. Includes the global
 * options block (ACME email, etc.) + one block per project.
 */
export function generateFullCaddyfile(
  configs: ProxyConfig[],
  opts: { includePanelBlock?: boolean; accessLogs?: boolean } = {}
): string {
  if (!opts.accessLogs) configs = configs.map((c) => ({ ...c, accessLogId: undefined }))
  const email = process.env.LE_EMAIL || ADMIN_EMAIL
  const out: string[] = [
    `# Managed by Apsamo Panel — DO NOT EDIT MANUALLY`,
    `# Generated: ${new Date().toISOString()}`,
    `# Sites: ${configs.length}`,
    ``,
    `{`,
    `  email ${email}`,
    `}`,
    ``,
  ]
  // On a single-box (localhost) install the panel AND the hosted projects share
  // this Caddy. ALWAYS emit the panel's own block first, so regenerating the
  // file for a project deploy never knocks the control panel offline.
  if (opts.includePanelBlock) {
    const panel = generatePanelBlock()
    if (panel) {
      out.push(panel)
      out.push('')
    }
    // Mail server (Mailcow) admin UI, when configured on this box.
    const mail = generateMailBlock()
    if (mail) {
      out.push(mail)
      out.push('')
    }
    // Customer webmail (SOGo) on its own host, root redirected to /SOGo/.
    const webmail = generateWebmailBlock()
    if (webmail) {
      out.push(webmail)
      out.push('')
    }
    // phpMyAdmin, reachable only via the panel's SSO hand-off.
    const pma = generatePmaBlock()
    if (pma) {
      out.push(pma)
      out.push('')
    }
    // pgAdmin 4, gated by forward_auth against the panel.
    const pgadmin = generatePgAdminBlock()
    if (pgadmin) {
      out.push(pgadmin)
      out.push('')
    }
  }
  for (const cfg of configs) {
    out.push(generateCaddyBlock(cfg))
    out.push('')
  }
  if (configs.length === 0 && !opts.includePanelBlock) {
    out.push(`# No sites configured yet — Apsamo Panel will add them here.`)
    out.push(`:80 { respond "Apsamo Panel — no sites configured" 200 }`)
  }
  return out.join('\n')
}

/**
 * The panel's own Caddy site block (control plane). Serves the dashboard on the
 * APP_URL host + the brand apex → the Next.js server on :3000, with Socket.IO
 * (realtime) on the fixed port 3003 (requests still carry the XTransformPort
 * query param, but its value is ignored). Included in the
 * generated Caddyfile only on single-box (localhost) servers, where the panel
 * shares Caddy with the projects it hosts.
 */
function generatePanelBlock(): string {
  let appHost = ''
  try {
    appHost = new URL(process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').host
  } catch {
    /* ignore malformed APP_URL */
  }
  const brand = process.env.BRAND_DOMAIN || BRAND_DOMAIN
  // www.<brand> was served by the install-time Caddyfile; dropping it on
  // regeneration took www.apsamo.com offline (no certificate).
  const hosts = [...new Set([appHost, brand, brand ? `www.${brand}` : ''].filter(Boolean))]
  if (hosts.length === 0) return ''
  return [
    `# ── Apsamo Panel (control plane) — auto-managed ──`,
    `${hosts.join(', ')} {`,
    `    encode gzip zstd`,
    `    @realtime {`,
    `        query XTransformPort=*`,
    `        path /socket.io/*`,
    `    }`,
    `    handle @realtime {`,
    // SECURITY: never take the upstream port from the request. Proxying to
    // localhost:{query.XTransformPort} let any client reach any local port
    // (Mailcow on 8080, databases, …). The realtime server listens on 3003;
    // the matcher above is kept so existing clients still match.
    `        reverse_proxy localhost:3003 {`,
    `            header_up Host {host}`,
    `        }`,
    `    }`,
    `    handle {`,
    `        reverse_proxy localhost:3000 {`,
    `            header_up Host {host}`,
    `            header_up X-Forwarded-For {remote_host}`,
    `            header_up X-Forwarded-Proto {scheme}`,
    `        }`,
    `    }`,
    `}`,
  ].join('\n')
}

/**
 * Caddy block for the mail server (Mailcow) web UI + webmail, emitted only on
 * single-box installs where `MAIL_SERVER_HOSTNAME` is set. Mailcow runs on
 * internal ports (HTTPS 8443, snake-oil cert); Caddy terminates the public
 * Let's Encrypt cert and proxies to it. Its SMTP/IMAP ports bind directly and
 * do not go through Caddy.
 */
function generateMailBlock(): string {
  const host = (process.env.MAIL_SERVER_HOSTNAME || '').trim()
  if (!host) return ''
  const email = process.env.LE_EMAIL || ADMIN_EMAIL
  const brand = process.env.BRAND_DOMAIN || BRAND_DOMAIN
  // Mail apps configure themselves from autodiscover./autoconfig.<brand>;
  // setup-email.sh adds them, so regeneration must keep them too.
  const hosts = [...new Set([host, ...(brand ? [`autodiscover.${brand}`, `autoconfig.${brand}`] : [])])]
  // The Apsamo Mail sign-in page (deploy/mail-login, installed by
  // setup-email.sh) is served in front of Mailcow for every login address.
  // Without these lines a regeneration silently replaced it with Mailcow's page.
  const loginPage = fs.existsSync('/srv/apsamo-mail-login/index.html')
    ? [
        // One sign-in address for everyone: / detects mailbox, domain admin
        // or admin itself. The old per-role sign-in addresses redirect there;
        // sign-in POSTs, dashboards and ?classic=1 (two-factor) reach Mailcow.
        `    @apsamo_login_alias {`,
        `        host ${host}`,
        `        method GET HEAD`,
        `        path /admin /admin/ /domainadmin /domainadmin/`,
        `        not query classic=*`,
        `    }`,
        `    redir @apsamo_login_alias / 302`,
        `    @apsamo_login {`,
        `        host ${host}`,
        `        method GET HEAD`,
        `        path /`,
        `        not query classic=*`,
        `    }`,
        `    handle @apsamo_login {`,
        `        root * /srv/apsamo-mail-login`,
        `        rewrite * /index.html`,
        `        header Cache-Control "no-store"`,
        `        file_server`,
        `    }`,
        `    handle_path /apsamo-login/* {`,
        `        root * /srv/apsamo-mail-login`,
        `        file_server`,
        `    }`,
      ]
    : []
  // The Apsamo Mail inbox (SnappyMail, deploy/webmail/install.sh). Its routes
  // live in files the installer owns, so publishing or rolling back the inbox
  // never needs a panel release; rollback leaves comment-only files there,
  // which keeps both imports valid.
  //  - apsamo-inbox-site.caddy: the inbox's own site block (its own host),
  //    so it is imported at the top level, outside this block.
  //  - apsamo-webmail.caddy: routes on the mail host (/apsamo-inbox-sso, the
  //    /mail redirect), imported inside this block.
  const inboxSite = fs.existsSync('/etc/caddy/apsamo-inbox-site.caddy')
    ? [`import /etc/caddy/apsamo-inbox-site.caddy`, ``]
    : []
  const inbox = fs.existsSync('/etc/caddy/apsamo-webmail.caddy')
    ? [`    import /etc/caddy/apsamo-webmail.caddy`]
    : []
  return [
    ...inboxSite,
    `# ── Mail server (Mailcow) — auto-managed ──`,
    `${hosts.join(', ')} {`,
    ...inbox,
    `    encode gzip zstd`,
    ...loginPage,
    `    handle {`,
    `        reverse_proxy https://localhost:8443 {`,
    // Keep the public host: over HTTPS Caddy would send Host: localhost:8443
    // and SOGo then redirected browsers to https://localhost:8443/... (blank).
    `            header_up Host {host}`,
    `            header_up X-Forwarded-Host {host}`,
    `            header_up X-Forwarded-Proto {scheme}`,
    `            transport http {`,
    `                tls_insecure_skip_verify`,
    `            }`,
    `        }`,
    `    }`,
    `    tls ${email}`,
    `}`,
  ].join('\n')
}

/**
 * Caddy block for customer webmail (SOGo), emitted when `WEBMAIL_HOSTNAME` is
 * set. The bare root redirects to `/SOGo/` so mailbox users land straight on the
 * clean webmail login (no admin / domain-admin screen); everything proxies to
 * Mailcow. Keep the admin UI on the separate `MAIL_SERVER_HOSTNAME` host.
 */
function generateWebmailBlock(): string {
  const host = (process.env.WEBMAIL_HOSTNAME || '').trim()
  if (!host) return ''
  const email = process.env.LE_EMAIL || ADMIN_EMAIL
  return [
    `# ── Webmail (SOGo) for mailbox users — auto-managed ──`,
    `${host} {`,
    `    redir / /SOGo/ 302`,
    `    reverse_proxy https://localhost:8443 {`,
    `        header_up Host {host}`,
    `        header_up X-Forwarded-Host {host}`,
    `        header_up X-Forwarded-Proto {scheme}`,
    `        transport http {`,
    `            tls_insecure_skip_verify`,
    `        }`,
    `    }`,
    `    tls ${email}`,
    `}`,
  ].join('\n')
}

/**
 * Caddy block for phpMyAdmin, emitted when `PMA_URL` is set. Customers reach it
 * only through the panel's SSO hand-off (see `src/lib/db-engine/pma-sso.ts`),
 * which signs them in as their own non-root database user.
 *
 * The container publishes on 127.0.0.1 only, so Caddy is the sole public entry
 * point and terminates TLS. `X-Frame-Options: DENY` is deliberate: phpMyAdmin
 * holds a live database session, so it must never be framed by another site
 * (clickjacking), and we don't embed it in the panel either — it opens in its
 * own tab.
 */
function generatePmaBlock(): string {
  const raw = (process.env.PMA_URL || '').trim()
  if (!raw) return ''
  let host = ''
  try {
    host = new URL(raw).host
  } catch {
    return ''
  }
  if (!host || host.startsWith('127.0.0.1') || host.startsWith('localhost')) return ''
  const port = process.env.PMA_HTTP_PORT || '8892'
  const email = process.env.LE_EMAIL || ADMIN_EMAIL
  return [
    `# ── phpMyAdmin (panel SSO only) — auto-managed ──`,
    `${host} {`,
    `    encode gzip zstd`,
    `    header {`,
    `        X-Frame-Options "DENY"`,
    `        X-Content-Type-Options "nosniff"`,
    `        Referrer-Policy "no-referrer"`,
    `        Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
    `        -Server`,
    `    }`,
    `    reverse_proxy localhost:${port} {`,
    `        header_up Host {host}`,
    `        header_up X-Forwarded-For {remote_host}`,
    `        header_up X-Forwarded-Proto {scheme}`,
    `    }`,
    `    tls ${email}`,
    `}`,
  ].join('\n')
}

/**
 * Caddy block for pgAdmin 4, emitted when `PGADMIN_URL` is set.
 *
 * Unlike phpMyAdmin (which authenticates itself from a signon ticket), pgAdmin
 * trusts an identity header supplied by the proxy, so this block IS the
 * security boundary:
 *
 *   1. `/apsamo-sso` is routed to the PANEL, which exchanges the hand-off token
 *      for a session cookie scoped to this host.
 *   2. Every other request is gated by `forward_auth` against the panel; on a
 *      2xx, Caddy copies `X-Remote-User` from that response onto the upstream
 *      request — replacing anything the client sent, so a tenant cannot
 *      impersonate another by setting the header themselves.
 */
function generatePgAdminBlock(): string {
  const raw = (process.env.PGADMIN_URL || '').trim()
  if (!raw) return ''
  let host = ''
  try {
    host = new URL(raw).host
  } catch {
    return ''
  }
  if (!host || host.startsWith('127.0.0.1') || host.startsWith('localhost')) return ''
  const port = process.env.PGADMIN_HTTP_PORT || '8896'
  const panelPort = process.env.PANEL_HTTP_PORT || '3000'
  const email = process.env.LE_EMAIL || ADMIN_EMAIL
  return [
    `# ── pgAdmin 4 (panel SSO only) — auto-managed ──`,
    `${host} {`,
    `    encode gzip zstd`,
    `    header {`,
    `        X-Frame-Options "DENY"`,
    `        X-Content-Type-Options "nosniff"`,
    `        Referrer-Policy "no-referrer"`,
    `        Strict-Transport-Security "max-age=31536000; includeSubDomains"`,
    `        -Server`,
    `    }`,
    `    handle /apsamo-sso* {`,
    `        rewrite * /api/pgadmin/sso?{query}`,
    `        reverse_proxy localhost:${panelPort} {`,
    `            header_up Host {host}`,
    `            header_up X-Forwarded-Proto {scheme}`,
    `        }`,
    `    }`,
    `    handle {`,
    `        forward_auth localhost:${panelPort} {`,
    `            uri /api/pgadmin/authorize`,
    `            copy_headers X-Remote-User`,
    `        }`,
    `        reverse_proxy localhost:${port} {`,
    `            header_up X-Forwarded-Proto {scheme}`,
    `        }`,
    `    }`,
    `    tls ${email}`,
    `}`,
  ].join('\n')
}

// ─── Get current Caddyfile from a server ─────────────────────────────────

export async function getServerCaddyfile(serverId: string): Promise<string> {
  const server = await db.server.findUnique({ where: { id: serverId } })
  if (!server) throw new Error('Server not found')

  if (isServerInDemoMode(server)) {
    const { configs } = await buildServerProxyConfigs(serverId, false)
    return generateFullCaddyfile(configs)
  }

  const creds = await getServerCredentials(serverId)
  // Local mode: read from storage/caddy/Caddyfile
  if (isLocalHost(server.sshHost)) {
    try {
      if (fs.existsSync(LOCAL_CADDYFILE)) {
        return fs.readFileSync(LOCAL_CADDYFILE, 'utf8')
      }
    } catch {
      /* fall through */
    }
  }
  return await withConnection(creds, async (client) => {
    const r = await exec(client, 'cat /etc/caddy/Caddyfile 2>/dev/null', {
      timeoutMs: 10000,
    })
    return r.stdout || '# Caddyfile not found on server'
  })
}

// ─── Reload Caddy (manual trigger) ───────────────────────────────────────

export async function reloadCaddy(serverId: string): Promise<{ ok: boolean; message: string }> {
  const server = await db.server.findUnique({ where: { id: serverId } })
  if (!server) return { ok: false, message: 'Server not found' }
  if (isServerInDemoMode(server)) {
    return { ok: true, message: 'Demo mode: Caddy reloaded (simulated)' }
  }
  // Local mode: no Caddy daemon running locally — enforcement is via the
  // Next.js proxy. The Caddyfile on disk is for display/debugging only.
  if (isLocalHost(server.sshHost)) {
    return {
      ok: true,
      message: 'Local mode: Caddyfile is in storage/caddy/Caddyfile (enforcement via Next.js proxy)',
    }
  }
  try {
    const creds = await getServerCredentials(serverId)
    return await withConnection(creds, async (client) => {
      const r = await exec(client, 'systemctl reload caddy 2>&1', { timeoutMs: 15000 })
      if (r.exitCode === 0) return { ok: true, message: 'Caddy reloaded' }
      return { ok: false, message: r.stderr || r.stdout }
    })
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}
