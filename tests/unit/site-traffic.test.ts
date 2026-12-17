import { describe, it, expect } from 'bun:test'
import {
  aggregateLines,
  completeLines,
  durationBucket,
  histP95,
  isBot,
  isPagePath,
  mergeHourJson,
  parseCaddyAccessLine,
  parseTopPaths,
  planReads,
  visitorId,
  MAX_LINE_BYTES,
  DURATION_BUCKETS_MS,
} from '@/lib/site-traffic'
import { parseLogListing, parseSegments, logOwner } from '@/lib/site-traffic-ingest'
import { accessLogLines, generateCaddyBlock, generateFullCaddyfile } from '@/lib/vps/proxy'

const SECRET = 'unit-test-secret'
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'

/** A Caddy access-log line as Caddy writes it. */
function line(o: { ts?: number; uri?: string; status?: number; ua?: string; ip?: string; method?: string; size?: number; duration?: number } = {}) {
  return JSON.stringify({
    level: 'info',
    ts: o.ts ?? 1797517200.25,
    logger: 'http.log.access.log0',
    msg: 'handled request',
    request: {
      remote_ip: o.ip ?? '203.0.113.9',
      client_ip: o.ip ?? '203.0.113.9',
      proto: 'HTTP/2.0',
      method: o.method ?? 'GET',
      host: 'example.so',
      uri: o.uri ?? '/',
      headers: { 'User-Agent': [o.ua ?? BROWSER], Cookie: ['REDACTED'] },
    },
    bytes_read: 0,
    duration: o.duration ?? 0.12,
    size: o.size ?? 5000,
    status: o.status ?? 200,
  })
}

describe('reading a Caddy access-log line', () => {
  it('keeps what the totals need and drops the query string', () => {
    const e = parseCaddyAccessLine(line({ uri: '/shop?utm=x#top', duration: 0.2345 }))
    expect(e).toEqual({
      at: 1797517200250,
      method: 'GET',
      path: '/shop',
      status: 200,
      bytes: 5000,
      durationMs: 235,
      ip: '203.0.113.9',
      userAgent: BROWSER,
    })
  })

  it('ignores anything that is not an access entry', () => {
    expect(parseCaddyAccessLine('')).toBeNull()
    expect(parseCaddyAccessLine('{"level":"info","msg":"server running"}')).toBeNull()
    expect(parseCaddyAccessLine('{"ts":1,"request":')).toBeNull()
    expect(parseCaddyAccessLine('not json')).toBeNull()
  })
})

describe('what counts as a page view', () => {
  it('pages yes; files, feeds, admin and API calls no', () => {
    for (const p of ['/', '/about', '/shop/item-1/', '/index.php', '/?p=12'.split('?')[0]]) expect(isPagePath(p)).toBe(true)
    for (const p of [
      '/wp-content/themes/a/style.css',
      '/app.js',
      '/logo.PNG',
      '/favicon.ico',
      '/robots.txt',
      '/sitemap_index.xml',
      '/wp-admin/',
      '/wp-admin/admin-ajax.php',
      '/wp-json/wp/v2/posts',
      '/index.php/wp-json/wp/v2/users',
      '/wp-login.php',
      '/wp-cron.php',
      '/blog/feed/',
      '/.well-known/acme-challenge/x',
    ]) {
      expect(isPagePath(p)).toBe(false)
    }
  })

  it('crawlers, monitors and scripts are bots; browsers are not', () => {
    expect(isBot(BROWSER)).toBe(false)
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0)',
      'curl/8.5.0',
      'python-requests/2.31',
      'Apsamo-Uptime-Monitor/1.0',
      'facebookexternalhit/1.1',
      'WordPress/6.7; https://example.so',
      '',
      '-',
    ]) {
      expect(isBot(ua)).toBe(true)
    }
  })
})

describe('hourly totals', () => {
  const hour = 1797516000000 // an exact UTC hour
  const at = (min: number) => (hour + min * 60_000) / 1000

  it('counts requests, page views, bots, errors, bytes and distinct visitors per hour', () => {
    const lines = [
      line({ ts: at(1), uri: '/', duration: 0.1 }),
      line({ ts: at(2), uri: '/about', duration: 0.3 }),
      line({ ts: at(3), uri: '/style.css', duration: 0.002, size: 100 }),
      line({ ts: at(4), uri: '/', ip: '198.51.100.7', duration: 0.2 }),
      line({ ts: at(5), uri: '/', ua: 'Googlebot/2.1' }),
      line({ ts: at(6), uri: '/missing', status: 404 }),
      line({ ts: at(7), uri: '/', status: 502 }),
      line({ ts: at(61), uri: '/contact' }), // next hour
      'garbage',
    ]
    const hours = aggregateLines(lines, SECRET)
    expect([...hours.keys()]).toEqual([hour, hour + 3_600_000])
    const h = hours.get(hour)!
    expect(h.requests).toBe(7)
    expect(h.pageViews).toBe(3)
    expect(h.botRequests).toBe(1)
    expect(h.errors4xx).toBe(1)
    expect(h.errors5xx).toBe(1)
    expect(h.bytes).toBe(5000 * 6 + 100)
    expect(h.visitors.size).toBe(2)
    expect(h.timed).toBe(3)
    expect(h.durationMsSum).toBe(100 + 300 + 200)
    expect(h.paths.get('/')![0]).toBe(2)
    expect(h.paths.has('/style.css')).toBe(false)
    expect(hours.get(hour + 3_600_000)!.pageViews).toBe(1)
  })

  it('a visitor id never contains the address and is stable for the same browser', () => {
    const a = visitorId('203.0.113.9', BROWSER, SECRET)
    expect(a).toBe(visitorId('203.0.113.9', BROWSER, SECRET))
    expect(a).not.toContain('203')
    expect(a).not.toBe(visitorId('203.0.113.9', 'other browser 1.0', SECRET))
    expect(a).not.toBe(visitorId('203.0.113.9', BROWSER, 'another-secret'))
  })

  it('merging into a stored hour sums paths and the histogram', () => {
    const t1 = aggregateLines([line({ ts: at(1), uri: '/a', duration: 0.04 })], SECRET).get(hour)!
    const t2 = aggregateLines([line({ ts: at(2), uri: '/a', duration: 0.9 }), line({ ts: at(3), uri: '/b', duration: 0.09 })], SECRET).get(hour)!
    const first = mergeHourJson(null, t1)
    const both = mergeHourJson(first, t2)
    expect(parseTopPaths(both.topPaths)).toEqual([
      ['/a', 2, 940, 2],
      ['/b', 1, 90, 1],
    ])
    const hist = JSON.parse(both.durationHist)
    expect(hist[durationBucket(40)]).toBe(1)
    expect(hist[durationBucket(90)]).toBe(1)
    expect(hist[durationBucket(900)]).toBe(1)
  })

  it('p95 is the upper edge of the bucket the 95th percentile falls in', () => {
    const hist = new Array(DURATION_BUCKETS_MS.length + 1).fill(0)
    hist[durationBucket(80)] = 95
    hist[durationBucket(2500)] = 5
    expect(histP95(hist)).toBe(100)
    hist[durationBucket(2500)] = 6
    expect(histP95(hist)).toBe(3000)
    expect(histP95(new Array(13).fill(0))).toBeNull()
  })
})

describe('reading only new log lines', () => {
  const id = 'cmx1abcdefghijklmnop'
  const cur = { name: `${id}.log`, inode: '200', size: 1000 }

  it('a new log is read from the start; a known one from the cursor', () => {
    expect(planReads(id, [cur], null, 1e6)).toEqual([{ file: cur.name, from: 0, length: 1000, inode: '200' }])
    expect(planReads(id, [cur], { inode: '200', offset: 600 }, 1e6)).toEqual([{ file: cur.name, from: 600, length: 400, inode: '200' }])
    expect(planReads(id, [cur], { inode: '200', offset: 1000 }, 1e6)).toEqual([])
  })

  it('after a rotation: the rest of the old file, then the new one from the start', () => {
    const old = { name: `${id}-2026-12-17T10-00-00.000.log`, inode: '100', size: 900 }
    expect(planReads(id, [old, cur], { inode: '100', offset: 850 }, 1e6)).toEqual([
      { file: old.name, from: 850, length: 50, inode: '100' },
      { file: cur.name, from: 0, length: 1000, inode: '200' },
    ])
  })

  it('a truncated file starts over; the budget caps what is read', () => {
    expect(planReads(id, [cur], { inode: '200', offset: 5000 }, 1e6)[0].from).toBe(0)
    expect(planReads(id, [cur], { inode: '200', offset: 100 }, 300)).toEqual([{ file: cur.name, from: 100, length: 300, inode: '200' }])
    expect(planReads(id, [], null, 1e6)).toEqual([])
  })

  it('only complete lines are taken; an unfinished one waits', () => {
    const r = completeLines(Buffer.from('{"a":1}\n{"b":2}\n{"c":'))
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}'])
    expect(r.consumed).toBe(16)
    expect(completeLines(Buffer.from('{"c":')).consumed).toBe(0)
    expect(completeLines(Buffer.alloc(MAX_LINE_BYTES, 0x61)).consumed).toBe(MAX_LINE_BYTES)
  })

  it('multi-byte characters are measured in bytes', () => {
    const text = '{"p":"/café"}\n'
    expect(completeLines(Buffer.from(text)).consumed).toBe(Buffer.byteLength(text))
  })

  it('listing and read output are parsed strictly', () => {
    const files = parseLogListing(`${id}.log 200 1000\n${id}-2026-12-17T10-00-00.000.log 100 900\nnotes.txt 5 5\n../x.log 1 1\n`)
    expect(files.map((f) => f.name)).toEqual([`${id}.log`, `${id}-2026-12-17T10-00-00.000.log`])
    expect(logOwner(`${id}-2026-12-17T10-00-00.000.log`)).toBe(id)
    const out = parseSegments(`@@SEG 0\n${Buffer.from('{"a":1}\n').toString('base64')}\n@@SEG 1\n\n`)
    expect(out.get(0)!.toString()).toBe('{"a":1}\n')
    expect(out.get(1)!.length).toBe(0)
  })
})

describe('website access logs in the Caddyfile', () => {
  const cfg = { hostname: 'example.so', upstream: 'localhost:8080', ssl: true, accessLogId: 'cmx1abcdefghijklmnop' }

  it('an HTTPS site writes a small rotating JSON log named after the project', () => {
    const block = generateCaddyBlock(cfg)
    expect(block).toContain('output file /var/log/caddy/sites/cmx1abcdefghijklmnop.log {')
    expect(block).toContain('roll_size 10MiB')
    expect(block).toContain('roll_keep_for 48h')
    expect(block).toContain('format json')
  })

  it('the whole file has logs only when they were prepared', () => {
    expect(generateFullCaddyfile([cfg], { accessLogs: true })).toContain('/var/log/caddy/sites/')
    expect(generateFullCaddyfile([cfg])).not.toContain('/var/log/caddy/sites/')
    expect(generateCaddyBlock({ ...cfg, ssl: false })).not.toContain('log {')
  })

  it('refuses an id that could break out of the config', () => {
    expect(() => accessLogLines('abc}\nexample.com {')).toThrow()
    expect(() => accessLogLines('../../etc/x')).toThrow()
  })
})
