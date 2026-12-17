/**
 * Website traffic from the web server's own access log (pure: no I/O).
 *
 * Each website's Caddy block writes a JSON access log
 * (lib/vps/proxy generateCaddyBlock). lib/site-traffic-ingest reads the new
 * lines every few minutes and folds them into HOURLY totals per website with
 * the functions below; the Analytics page reads those totals.
 *
 * What counts as what:
 *   - request    every line in the log (pages, images, scripts, bots, errors)
 *   - bot        a client that names itself a crawler, monitor or script
 *   - page view  a successful GET of a page by a person: not a bot, 2xx, and
 *                not a static file, feed, WordPress admin or AJAX/REST call
 *   - visitor    a distinct person (hashed address + browser) with at least
 *                one page view; the raw IP address is never stored
 *   - response   time measured on page views only, so fast static files do
 *                not hide a slow site
 *
 * Nothing is estimated: a figure the log cannot give (country, for one) is
 * left out rather than guessed.
 */
import { createHmac } from 'crypto'

/** One access-log line, reduced to what the totals need. */
export interface AccessEntry {
  /** Epoch milliseconds. */
  at: number
  method: string
  /** Path without the query string. */
  path: string
  status: number
  bytes: number
  durationMs: number | null
  ip: string
  userAgent: string
}

/** Upper bounds (ms) of the response-time histogram buckets; one more bucket holds the rest. */
export const DURATION_BUCKETS_MS = [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000] as const

/** Most-visited pages kept per hour; the rest fall off. */
export const TOP_PATHS_PER_HOUR = 50

const MAX_PATH = 160

/**
 * Parse one Caddy JSON access-log line. Returns null for anything that is not
 * an access entry (a truncated line, another logger, garbage).
 */
export function parseCaddyAccessLine(line: string): AccessEntry | null {
  const s = line.trim()
  if (!s.startsWith('{')) return null
  let j: Record<string, unknown>
  try {
    j = JSON.parse(s)
  } catch {
    return null
  }
  const req = j.request as Record<string, unknown> | undefined
  if (!req || typeof req !== 'object') return null
  const ts = typeof j.ts === 'number' ? j.ts : NaN
  const status = typeof j.status === 'number' ? j.status : NaN
  if (!Number.isFinite(ts) || !Number.isFinite(status)) return null
  const uri = typeof req.uri === 'string' ? req.uri : '/'
  const headers = (req.headers ?? {}) as Record<string, unknown>
  const uaRaw = headers['User-Agent'] ?? headers['user-agent']
  const userAgent = Array.isArray(uaRaw) ? String(uaRaw[0] ?? '') : typeof uaRaw === 'string' ? uaRaw : ''
  const ip = String(req.client_ip || req.remote_ip || '')
  const duration = typeof j.duration === 'number' && j.duration >= 0 ? Math.round(j.duration * 1000) : null
  return {
    at: Math.round(ts * 1000),
    method: typeof req.method === 'string' ? req.method.toUpperCase() : 'GET',
    path: cleanPath(uri),
    status,
    bytes: typeof j.size === 'number' && j.size > 0 ? j.size : 0,
    durationMs: duration,
    ip,
    userAgent: userAgent.slice(0, 400),
  }
}

/** Path part of a request URI, without query or fragment, bounded in length. */
export function cleanPath(uri: string): string {
  let p = uri.split(/[?#]/, 1)[0] || '/'
  if (!p.startsWith('/')) p = `/${p}`
  return p.length > MAX_PATH ? `${p.slice(0, MAX_PATH)}…` : p
}

const BOT_UA =
  /bot\b|bot\/|crawl|spider|slurp|scrape|curl\/|wget\/|python|httpclient|http-client|go-http|okhttp|axios|node-fetch|undici|java\/|libwww|perl|ruby|php\/|guzzle|headless|phantom|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|statuscake|site24x7|facebookexternalhit|preview|embedly|feedfetcher|validator|scanner|nmap|masscan|zgrab|wordpress\/|apsamo/i

/** A client that names itself a crawler, monitor, script or scanner (or names nothing). */
export function isBot(userAgent: string): boolean {
  const ua = userAgent.trim()
  return ua.length < 8 || BOT_UA.test(ua)
}

const ASSET_EXT =
  /\.(css|js|mjs|map|json|xml|txt|png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|m4a|mov|pdf|zip|gz|rar|7z|csv|webmanifest|php\.bak)$/i

// /index.php/wp-json/… is the REST API on sites without pretty permalinks.
const NOT_A_PAGE =
  /^\/(wp-admin|wp-includes|wp-content|wp-json|index\.php\/wp-json|\.well-known)(\/|$)|^\/(wp-login\.php|wp-cron\.php|xmlrpc\.php|robots\.txt|favicon\.ico|ads\.txt|sitemap[^/]*)$|\/feed\/?$|\/(rss|atom)\/?$|^\/\?/i

/** A page a person reads, as opposed to a file, an API call or an admin screen. */
export function isPagePath(path: string): boolean {
  return !ASSET_EXT.test(path) && !NOT_A_PAGE.test(path)
}

export function isPageView(e: AccessEntry): boolean {
  return e.method === 'GET' && e.status >= 200 && e.status < 300 && isPagePath(e.path) && !isBot(e.userAgent)
}

/**
 * A stable, non-reversible id for a visitor: an HMAC of address and browser
 * under the panel's secret. Used only to count distinct visitors.
 */
export function visitorId(ip: string, userAgent: string, secret: string): string {
  return createHmac('sha256', secret).update(`site-visitor|${ip}|${userAgent}`).digest('hex').slice(0, 24)
}

/** Start of the UTC hour containing `ms`. */
export function hourStart(ms: number): Date {
  return new Date(Math.floor(ms / 3_600_000) * 3_600_000)
}

export function durationBucket(ms: number): number {
  const i = DURATION_BUCKETS_MS.findIndex((b) => ms <= b)
  return i === -1 ? DURATION_BUCKETS_MS.length : i
}

/** Totals for one website and one hour. */
export interface HourTotals {
  requests: number
  pageViews: number
  botRequests: number
  errors4xx: number
  errors5xx: number
  bytes: number
  timed: number
  durationMsSum: number
  /** Counts per DURATION_BUCKETS_MS bucket (length = buckets + 1). */
  hist: number[]
  /** path → [page views, total ms of the timed ones, timed count] */
  paths: Map<string, [number, number, number]>
  /** country code → page views (only when a country database is available) */
  countries: Map<string, number>
  visitors: Set<string>
  lastAt: number
}

export function emptyHour(): HourTotals {
  return {
    requests: 0,
    pageViews: 0,
    botRequests: 0,
    errors4xx: 0,
    errors5xx: 0,
    bytes: 0,
    timed: 0,
    durationMsSum: 0,
    hist: new Array(DURATION_BUCKETS_MS.length + 1).fill(0),
    paths: new Map(),
    countries: new Map(),
    visitors: new Set(),
    lastAt: 0,
  }
}

/** IP → two-letter country code, or null (lib/geoip). */
export type CountryLookup = (ip: string) => string | null

/** Add one entry to the hour's totals. */
export function addEntry(t: HourTotals, e: AccessEntry, secret: string, country?: CountryLookup | null): void {
  t.requests++
  t.bytes += e.bytes
  if (e.status >= 500) t.errors5xx++
  else if (e.status >= 400) t.errors4xx++
  if (e.at > t.lastAt) t.lastAt = e.at
  if (isBot(e.userAgent)) {
    t.botRequests++
    return
  }
  if (!isPageView(e)) return
  t.pageViews++
  t.visitors.add(visitorId(e.ip, e.userAgent, secret))
  const cc = country ? country(e.ip) : null
  if (cc) t.countries.set(cc, (t.countries.get(cc) ?? 0) + 1)
  const p = t.paths.get(e.path) ?? [0, 0, 0]
  p[0]++
  if (e.durationMs != null) {
    t.timed++
    t.durationMsSum += e.durationMs
    t.hist[durationBucket(e.durationMs)]++
    p[1] += e.durationMs
    p[2]++
  }
  t.paths.set(e.path, p)
}

/** Fold log lines into per-hour totals, keyed by the hour's epoch ms. */
export function aggregateLines(lines: Iterable<string>, secret: string, country?: CountryLookup | null): Map<number, HourTotals> {
  const hours = new Map<number, HourTotals>()
  for (const line of lines) {
    const e = parseCaddyAccessLine(line)
    if (!e) continue
    const key = hourStart(e.at).getTime()
    let t = hours.get(key)
    if (!t) {
      t = emptyHour()
      hours.set(key, t)
    }
    addEntry(t, e, secret, country)
  }
  return hours
}

// ── Stored form ──────────────────────────────────────────────────────────

/** The JSON columns of a stored hour. */
export interface StoredHourJson {
  durationHist: string
  topPaths: string
  countries: string
}

/** Stored country counts: JSON object { "SO": 12, ... }. Bad input → empty. */
export function parseCountries(json: string | null | undefined): Map<string, number> {
  const out = new Map<string, number>()
  try {
    const o = JSON.parse(json || '{}')
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const [k, v] of Object.entries(o)) {
        const n = Number(v)
        if (/^[A-Z]{2}$/.test(k) && Number.isFinite(n) && n > 0) out.set(k, n)
      }
    }
  } catch {}
  return out
}

export function parseHist(json: string | null | undefined): number[] {
  const out = new Array(DURATION_BUCKETS_MS.length + 1).fill(0)
  try {
    const a = JSON.parse(json || '[]')
    if (Array.isArray(a)) a.forEach((v, i) => (i < out.length && Number.isFinite(v) ? (out[i] = Number(v)) : 0))
  } catch {}
  return out
}

export function parseTopPaths(json: string | null | undefined): Array<[string, number, number, number]> {
  try {
    const a = JSON.parse(json || '[]')
    if (!Array.isArray(a)) return []
    return a
      .filter((r) => Array.isArray(r) && typeof r[0] === 'string')
      .map((r) => [r[0], Number(r[1]) || 0, Number(r[2]) || 0, Number(r[3]) || 0])
  } catch {
    return []
  }
}

/**
 * Merge new totals into a stored hour's JSON columns (histogram summed,
 * paths summed then trimmed to the busiest TOP_PATHS_PER_HOUR).
 */
export function mergeHourJson(stored: Partial<StoredHourJson> | null, add: HourTotals): StoredHourJson {
  const hist = parseHist(stored?.durationHist)
  add.hist.forEach((v, i) => (hist[i] += v))
  const paths = new Map<string, [number, number, number]>()
  for (const [p, c, ms, n] of parseTopPaths(stored?.topPaths)) paths.set(p, [c, ms, n])
  for (const [p, [c, ms, n]] of add.paths) {
    const cur = paths.get(p) ?? [0, 0, 0]
    paths.set(p, [cur[0] + c, cur[1] + ms, cur[2] + n])
  }
  const top = [...paths.entries()]
    .sort((a, b) => b[1][0] - a[1][0])
    .slice(0, TOP_PATHS_PER_HOUR)
    .map(([p, [c, ms, n]]) => [p, c, Math.round(ms), n])
  const countries = parseCountries(stored?.countries)
  for (const [c, n] of add.countries) countries.set(c, (countries.get(c) ?? 0) + n)
  return {
    durationHist: JSON.stringify(hist),
    topPaths: JSON.stringify(top),
    countries: JSON.stringify(Object.fromEntries([...countries.entries()].sort((a, b) => b[1] - a[1]))),
  }
}

/**
 * The 95th-percentile response time from a histogram, as the upper bound of
 * the bucket it falls in (the last bucket reports its lower bound). Null when
 * nothing was timed.
 */
export function histP95(hist: number[]): number | null {
  const total = hist.reduce((s, v) => s + v, 0)
  if (total === 0) return null
  const target = Math.ceil(total * 0.95)
  let seen = 0
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i]
    if (seen >= target) return DURATION_BUCKETS_MS[Math.min(i, DURATION_BUCKETS_MS.length - 1)]
  }
  return DURATION_BUCKETS_MS[DURATION_BUCKETS_MS.length - 1]
}

// ── Reading the log incrementally ────────────────────────────────────────

/** Where reading stopped in one website's log. */
export interface LogCursor {
  inode: string
  offset: number
}

/** A file on the server: current log `<id>.log` or a rotated `<id>-<time>.log`. */
export interface LogFile {
  name: string
  inode: string
  size: number
}

/** A byte range to read from one file. */
export interface ReadSegment {
  file: string
  from: number
  /** Most bytes to read. */
  length: number
  /** File identity, so the cursor can be stored after reading. */
  inode: string
}

/**
 * What to read next for one website, given where reading stopped.
 *   - same file, grown:          the new bytes
 *   - same file, smaller:        it was truncated; from the start
 *   - the log was rotated:       the rest of the old file (found by inode),
 *                                then the new file from the start
 *   - never read:                the whole current file
 * `budget` caps the bytes; the cursor then moves only as far as was read and
 * the rest comes next time.
 */
export function planReads(projectId: string, files: LogFile[], cursor: LogCursor | null, budget: number): ReadSegment[] {
  const current = files.find((f) => f.name === `${projectId}.log`)
  if (!current || budget <= 0) return []
  const out: ReadSegment[] = []
  let left = budget
  const take = (f: LogFile, from: number) => {
    if (left <= 0 || from >= f.size) return
    const length = Math.min(f.size - from, left)
    out.push({ file: f.name, from, length, inode: f.inode })
    left -= length
  }
  if (!cursor) {
    take(current, 0)
    return out
  }
  if (cursor.inode === current.inode) {
    take(current, cursor.offset <= current.size ? cursor.offset : 0)
    return out
  }
  const rotated = files.find((f) => f.inode === cursor.inode && f.name !== current.name)
  if (rotated) take(rotated, Math.min(cursor.offset, rotated.size))
  take(current, 0)
  return out
}

/** A "line" this long without a newline is not an access entry; it is skipped. */
export const MAX_LINE_BYTES = 256 * 1024

/**
 * Split a chunk read from a log into complete lines, and how many bytes they
 * take. Caddy ends every line with \n, so an unfinished last line (still being
 * written, or cut by the read budget) is left for the next read; a run of
 * MAX_LINE_BYTES with no newline is skipped so it can never block reading.
 */
export function completeLines(chunk: Buffer): { lines: string[]; consumed: number } {
  let end = chunk.lastIndexOf(0x0a)
  if (end === -1) {
    return { lines: [], consumed: chunk.length >= MAX_LINE_BYTES ? chunk.length : 0 }
  }
  end += 1
  const text = chunk.subarray(0, end).toString('utf8')
  return { lines: text.split('\n').filter(Boolean), consumed: end }
}
