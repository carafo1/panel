/**
 * Read websites' access logs into hourly traffic totals (lib/site-traffic).
 *
 * Driven by the worker every 5 minutes (POST /api/cron/site-traffic). Per
 * server, over one connection:
 *   1. list the access logs (current and rotated, with inode and size);
 *   2. for each website, read only the bytes added since the stored cursor
 *      (following a rotation through the old file's inode), as base64 so a
 *      character split between output chunks can never shift the position;
 *   3. fold the complete lines into hourly totals and save them TOGETHER
 *      with the new cursor, so a line is never counted twice or lost;
 *   4. remove logs of websites that no longer exist.
 * Servers whose Caddyfile does not write access logs yet (sites routed before
 * this existed) get their proxy regenerated once, at most every 6 hours.
 *
 * Totals are kept 400 days; hashed visitor ids 35 days. Raw lines and IP
 * addresses are never stored by the panel.
 */
import { db } from '@/lib/db'
import { withConnection, exec, isServerInDemoMode, shellQuote } from '@/lib/vps/ssh'
import { getServerCredentials } from '@/lib/vps/provisioner'
import { siteAccessLogDir } from '@/lib/vps/proxy'
import { ensureGeoDatabase, loadGeoReader } from '@/lib/geoip'
import {
  aggregateLines,
  completeLines,
  mergeHourJson,
  planReads,
  type HourTotals,
  type LogCursor,
  type LogFile,
  type CountryLookup,
} from '@/lib/site-traffic'

/** Most log bytes read per website per run, and per server per run. */
const PER_SITE_BUDGET = 8 * 1024 * 1024
const PER_SERVER_BUDGET = 32 * 1024 * 1024
const HOUR_RETENTION_DAYS = 400
const VISITOR_RETENTION_DAYS = 35
const PROXY_REFRESH_EVERY_MS = 6 * 3_600_000
const DAY_MS = 86_400_000

/** A website's log file name: `<project id>.log` or rotated `<project id>-<time>.log`. */
const LOG_NAME = /^([a-z0-9]{8,40})(?:-[A-Za-z0-9.:_-]+)?\.log$/

function trafficSecret(): string {
  return process.env.ANALYTICS_SECRET || process.env.JWT_SECRET || process.env.ENCRYPTION_KEY || 'apsamo-site-traffic'
}

export interface SiteTrafficRun {
  servers: number
  sites: number
  lines: number
  hours: number
  removedLogs: number
  proxyRefreshed: number
  errors: string[]
}

let running = false

export async function ingestSiteTraffic(
  now = new Date(),
  /** Only these servers (tests); default every server. */
  opts: { serverIds?: string[]; country?: CountryLookup | null } = {}
): Promise<SiteTrafficRun> {
  const run: SiteTrafficRun = { servers: 0, sites: 0, lines: 0, hours: 0, removedLogs: 0, proxyRefreshed: 0, errors: [] }
  if (running) return run
  running = true
  try {
    const country = opts.country !== undefined ? opts.country : await countryLookup()
    const projects = await db.project.findMany({
      where: { serverId: opts.serverIds ? { in: opts.serverIds } : { not: null } },
      select: { id: true, serverId: true, status: true, sslEnabled: true, containerName: true },
    })
    const byServer = new Map<string, typeof projects>()
    for (const p of projects) byServer.set(p.serverId!, [...(byServer.get(p.serverId!) ?? []), p])

    const servers = await db.server.findMany({ where: { id: { in: [...byServer.keys()] } } })
    for (const server of servers) {
      if (isServerInDemoMode(server)) continue
      run.servers++
      try {
        const creds = await getServerCredentials(server.id)
        const known = new Set(projects.map((p) => p.id))
        const sites = byServer.get(server.id) ?? []
        const r = await withConnection(creds, (client) => ingestServer(client, sites, known, country))
        run.sites += r.sites
        run.lines += r.lines
        run.hours += r.hours
        run.removedLogs += r.removedLogs
        if (r.needsProxyRefresh && (await refreshProxyOnce(server.id, sites, now))) run.proxyRefreshed++
      } catch (err) {
        run.errors.push(`${server.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    await db.siteTrafficHour.deleteMany({ where: { hour: { lt: new Date(now.getTime() - HOUR_RETENTION_DAYS * DAY_MS) } } })
    await db.siteTrafficVisitor.deleteMany({ where: { hour: { lt: new Date(now.getTime() - VISITOR_RETENTION_DAYS * DAY_MS) } } })
    return run
  } finally {
    running = false
  }
}

type Client = Parameters<typeof exec>[0]

/** Parse `stat -c '%n %i %s'` output into files that are website logs. */
export function parseLogListing(stdout: string): LogFile[] {
  const out: LogFile[] = []
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\S+) (\d+) (\d+)$/)
    if (m && LOG_NAME.test(m[1])) out.push({ name: m[1], inode: m[2], size: Number(m[3]) })
  }
  return out
}

/** The project id a log file belongs to. */
export function logOwner(name: string): string | null {
  return name.match(LOG_NAME)?.[1] ?? null
}

async function ingestServer(
  client: Client,
  sites: Array<{ id: string; status: string; sslEnabled: boolean; containerName: string | null }>,
  known: Set<string>,
  country: CountryLookup | null
): Promise<{ sites: number; lines: number; hours: number; removedLogs: number; needsProxyRefresh: boolean }> {
  const dir = shellQuote(siteAccessLogDir())
  const listing = await exec(
    client,
    `cd ${dir} 2>/dev/null || exit 0; for f in *.log; do [ -f "$f" ] && stat -c '%n %i %s' -- "$f"; done; exit 0`,
    { timeoutMs: 20000 }
  )
  const files = parseLogListing(listing.stdout)
  const result = { sites: 0, lines: 0, hours: 0, removedLogs: 0, needsProxyRefresh: false }

  // A routed HTTPS site with no log at all: the Caddyfile predates access
  // logs (or could not enable them). Checked against the live Caddyfile.
  const servedSites = sites.filter((s) => s.status === 'running' && s.sslEnabled && s.containerName)
  if (servedSites.some((s) => !files.some((f) => f.name === `${s.id}.log`))) {
    const grep = await exec(client, `grep -c ${shellQuote(`${siteAccessLogDir()}/`)} /etc/caddy/Caddyfile 2>/dev/null || true`, {
      timeoutMs: 10000,
    })
    result.needsProxyRefresh = (Number.parseInt(grep.stdout.trim(), 10) || 0) === 0
  }

  // Logs of websites that no longer exist in the panel.
  const orphans = files.filter((f) => {
    const owner = logOwner(f.name)
    return owner && !known.has(owner)
  })
  if (orphans.length) {
    await exec(client, `cd ${dir} && rm -f -- ${orphans.map((f) => shellQuote(f.name)).join(' ')}`, { timeoutMs: 20000 })
    result.removedLogs = orphans.length
  }

  const cursors = new Map(
    (await db.accessLogCursor.findMany({ where: { projectId: { in: sites.map((s) => s.id) } } })).map((c) => [
      c.projectId,
      { inode: c.inode, offset: c.offset } as LogCursor,
    ])
  )

  let budget = PER_SERVER_BUDGET
  const secret = trafficSecret()
  for (const site of sites) {
    if (budget <= 0) break
    const segments = planReads(site.id, files, cursors.get(site.id) ?? null, Math.min(PER_SITE_BUDGET, budget))
    if (segments.length === 0) continue
    const script = segments
      .map(
        (s, i) =>
          `printf '@@SEG %d\\n' ${i}; tail -c +${s.from + 1} -- ${shellQuote(s.file)} | head -c ${s.length} | base64 -w0; printf '\\n'`
      )
      .join('; ')
    const read = await exec(client, `cd ${dir} && { ${script}; }`, { timeoutMs: 60000 })
    const chunks = parseSegments(read.stdout)

    const lines: string[] = []
    let cursor: LogCursor | null = null
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const buf = chunks.get(i)
      if (!buf) break
      budget -= buf.length
      const { lines: complete, consumed } = completeLines(buf)
      lines.push(...complete)
      cursor = { inode: seg.inode, offset: seg.from + consumed }
      const fileSize = files.find((f) => f.name === seg.file)?.size ?? 0
      // Stop at a partly read file: the rest of it comes before the next one.
      if (seg.from + consumed < fileSize) break
      // A rotated file read to its end: continue in the current file.
      const next = segments[i + 1]
      if (next) cursor = { inode: next.inode, offset: 0 }
    }
    if (!cursor) continue

    const hours = aggregateLines(lines, secret, country)
    await saveSite(site.id, hours, cursor)
    result.sites++
    result.lines += lines.length
    result.hours += hours.size
  }
  return result
}

/**
 * The country lookup for this run (lib/geoip), downloading the monthly DB-IP
 * file first when it is missing or old. Null when there is none: visits are
 * then counted without a country. Tests never download.
 */
async function countryLookup(): Promise<CountryLookup | null> {
  if (process.env.NODE_ENV !== 'test' && process.env.GEOIP_AUTO_DOWNLOAD !== '0') await ensureGeoDatabase()
  const reader = loadGeoReader()
  return reader ? (ip: string) => reader.country(ip) : null
}

/** Split the read script's output into segment index → decoded bytes. */
export function parseSegments(stdout: string): Map<number, Buffer> {
  const out = new Map<number, Buffer>()
  const rows = stdout.split('\n')
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i].match(/^@@SEG (\d+)$/)
    if (m) out.set(Number(m[1]), Buffer.from((rows[i + 1] ?? '').trim(), 'base64'))
  }
  return out
}

/** Merge one read into the stored hours and move the cursor, atomically. */
async function saveSite(projectId: string, hours: Map<number, HourTotals>, cursor: LogCursor): Promise<void> {
  await db.$transaction(async (tx) => {
    for (const [key, t] of hours) {
      const hour = new Date(key)
      const existing = await tx.siteTrafficHour.findUnique({ where: { projectId_hour: { projectId, hour } } })

      // Distinct visitors: add the new ids, then count the hour's ids.
      const ids = [...t.visitors]
      if (ids.length) {
        const seen = new Set(
          (
            await tx.siteTrafficVisitor.findMany({
              where: { projectId, hour, visitor: { in: ids } },
              select: { visitor: true },
            })
          ).map((v) => v.visitor)
        )
        const fresh = ids.filter((v) => !seen.has(v))
        if (fresh.length) await tx.siteTrafficVisitor.createMany({ data: fresh.map((visitor) => ({ projectId, hour, visitor })) })
      }
      const visitors = await tx.siteTrafficVisitor.count({ where: { projectId, hour } })
      const json = mergeHourJson(existing, t)
      const lastRequestAt = t.lastAt
        ? new Date(Math.max(t.lastAt, existing?.lastRequestAt?.getTime() ?? 0))
        : (existing?.lastRequestAt ?? null)
      const data = {
        requests: (existing?.requests ?? 0) + t.requests,
        pageViews: (existing?.pageViews ?? 0) + t.pageViews,
        botRequests: (existing?.botRequests ?? 0) + t.botRequests,
        errors4xx: (existing?.errors4xx ?? 0) + t.errors4xx,
        errors5xx: (existing?.errors5xx ?? 0) + t.errors5xx,
        bytesSent: (existing?.bytesSent ?? BigInt(0)) + BigInt(t.bytes),
        timed: (existing?.timed ?? 0) + t.timed,
        durationMsSum: (existing?.durationMsSum ?? 0) + t.durationMsSum,
        visitors,
        lastRequestAt,
        ...json,
      }
      await tx.siteTrafficHour.upsert({
        where: { projectId_hour: { projectId, hour } },
        create: { projectId, hour, ...data },
        update: data,
      })
    }
    await tx.accessLogCursor.upsert({
      where: { projectId },
      create: { projectId, inode: cursor.inode, offset: cursor.offset },
      update: { inode: cursor.inode, offset: cursor.offset },
    })
  })
}

/**
 * Regenerate a server's Caddyfile so every routed site writes its access
 * log. configureProjectProxy rewrites the WHOLE file, so one running site is
 * enough. At most once per PROXY_REFRESH_EVERY_MS per server.
 */
async function refreshProxyOnce(
  serverId: string,
  sites: Array<{ id: string; status: string; sslEnabled: boolean; containerName: string | null }>,
  now: Date
): Promise<boolean> {
  const site = sites.find((s) => s.status === 'running' && s.sslEnabled && s.containerName)
  if (!site) return false
  const key = `siteTraffic.proxyRefreshedAt.${serverId}`
  const last = await db.appSetting.findUnique({ where: { key } }).catch(() => null)
  if (last && now.getTime() - new Date(last.value).getTime() < PROXY_REFRESH_EVERY_MS) return false
  await db.appSetting.upsert({
    where: { key },
    create: { key, value: now.toISOString(), updatedBy: 'site-traffic' },
    update: { value: now.toISOString(), updatedBy: 'site-traffic' },
  })
  const { configureProjectProxy } = await import('@/lib/vps/proxy')
  const r = await configureProjectProxy(site.id).catch((err: unknown) => ({
    ok: false,
    message: err instanceof Error ? err.message : String(err),
  }))
  if (!r.ok) console.error(`[site-traffic] could not turn on access logs on server ${serverId}: ${r.message}`)
  else console.log(`[site-traffic] access logs turned on for the websites on server ${serverId}`)
  return r.ok
}
