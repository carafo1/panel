/**
 * Website traffic from access logs, end to end on a local "server": real
 * shell commands read the log files (lib/site-traffic-ingest), the totals
 * land in the database, and GET /api/analytics returns them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, appendFileSync, renameSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { db } from '@/lib/db'
import { makeUser, makeProject, authed, uid } from './helpers'

const logDir = mkdtempSync(join(tmpdir(), 'apsamo-access-logs-'))
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15'
const HOUR = 3_600_000

function line(ms: number, uri: string, o: { ip?: string; ua?: string; status?: number; duration?: number } = {}) {
  return (
    JSON.stringify({
      level: 'info',
      ts: ms / 1000,
      logger: 'http.log.access.log0',
      msg: 'handled request',
      request: {
        client_ip: o.ip ?? '203.0.113.5',
        method: 'GET',
        host: 'shop.test',
        uri,
        headers: { 'User-Agent': [o.ua ?? BROWSER] },
      },
      duration: o.duration ?? 0.15,
      size: 2048,
      status: o.status ?? 200,
    }) + '\n'
  )
}

/** Stands in for the DB-IP lookup (lib/geoip): documentation ranges → two countries. */
const testCountry = (ip: string) => (ip.startsWith('203.0.113.') ? 'SO' : ip.startsWith('192.0.2.') ? 'DJ' : null)

let ingest: typeof import('@/lib/site-traffic-ingest').ingestSiteTraffic
let serverId: string

beforeAll(async () => {
  process.env.SITE_ACCESS_LOG_DIR = logDir.replace(/\\/g, '/')
  ingest = (await import('@/lib/site-traffic-ingest')).ingestSiteTraffic
  const server = await db.server.create({
    data: { name: uid('traffic'), ip: '127.0.0.1', sshHost: 'localhost', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 },
  })
  serverId = server.id
})

afterAll(() => {
  delete process.env.SITE_ACCESS_LOG_DIR
  rmSync(logDir, { recursive: true, force: true })
})

describe('access logs → hourly totals → Analytics', () => {
  it('reads each line once, follows a rotation, and the API reports it', async () => {
    const owner = await makeUser('traffic-owner')
    // Not served over HTTPS here, so the run never tries to rewrite a real Caddyfile.
    const site = await makeProject(owner.id, { serverId, sslEnabled: false })
    const file = join(logDir, `${site.id}.log`)
    const hour = Math.floor(Date.now() / HOUR) * HOUR - HOUR // last full hour
    const t = (min: number) => hour + min * 60_000

    writeFileSync(
      file,
      line(t(1), '/') +
        line(t(2), '/about', { duration: 0.4 }) +
        line(t(3), '/style.css') +
        line(t(4), '/', { ip: '198.51.100.20' }) +
        line(t(5), '/', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }) +
        line(t(6), '/gone', { status: 404 })
    )

    const first = await ingest(new Date(), { serverIds: [serverId], country: testCountry })
    expect(first.errors).toEqual([])
    expect(first.lines).toBe(6)

    const row = await db.siteTrafficHour.findUnique({ where: { projectId_hour: { projectId: site.id, hour: new Date(hour) } } })
    expect(row).toMatchObject({ requests: 6, pageViews: 3, botRequests: 1, errors4xx: 1, errors5xx: 0, visitors: 2, timed: 3 })
    expect(Number(row!.bytesSent)).toBe(6 * 2048)
    // No IP address is stored anywhere.
    const visitors = await db.siteTrafficVisitor.findMany({ where: { projectId: site.id } })
    expect(visitors).toHaveLength(2)
    expect(JSON.stringify(visitors)).not.toContain('203.0.113.5')

    // Nothing new: nothing is counted twice.
    const again = await ingest(new Date(), { serverIds: [serverId], country: testCountry })
    expect(again.lines).toBe(0)

    // An unfinished line waits for its newline.
    appendFileSync(file, line(t(7), '/contact'))
    appendFileSync(file, line(t(8), '/contact').slice(0, 40))
    expect((await ingest(new Date(), { serverIds: [serverId], country: testCountry })).lines).toBe(1)

    // Caddy rotates the file: the rest of the old one, then the new one.
    appendFileSync(file, line(t(8), '/contact').slice(40))
    renameSync(file, join(logDir, `${site.id}-2026-12-17T10-00-00.000.log`))
    writeFileSync(file, line(t(9), '/about', { ip: '192.0.2.44' }))
    expect((await ingest(new Date(), { serverIds: [serverId], country: testCountry })).lines).toBe(2)

    const after = await db.siteTrafficHour.findUnique({ where: { projectId_hour: { projectId: site.id, hour: new Date(hour) } } })
    expect(after).toMatchObject({ requests: 9, pageViews: 6, visitors: 3 })

    // The Analytics API reads the totals.
    const analytics = await import('@/app/api/analytics/[projectId]/route')
    const res = await analytics.GET(authed(owner.token, `/api/analytics/${site.id}?period=24h`) as never, {
      params: Promise.resolve({ projectId: site.id }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.granularity).toBe('hour')
    expect(body.buckets).toHaveLength(24)
    expect(body.hasData).toBe(true)
    expect(body.totals).toMatchObject({ requests: 9, pageViews: 6, visitors: 3, botRequests: 1, errors4xx: 1 })
    expect(body.totals.avgResponseMs).toBeGreaterThan(0)
    expect(body.topPages[0]).toMatchObject({ path: '/', views: 2 })
    // Page views by country, from the lookup. 198.51.100.20 has no country,
    // so 5 of the 6 page views are located.
    expect(body.countries.located).toBe(5)
    expect(body.countries.top.map((c: { code: string }) => c.code).sort()).toEqual(['DJ', 'SO'])
    expect(body.countries.top.reduce((n: number, c: { views: number }) => n + c.views, 0)).toBe(5)
    expect(body.buckets.reduce((s: number, b: { requests: number }) => s + b.requests, 0)).toBe(9)

    // Another account cannot read it.
    const stranger = await makeUser('traffic-stranger')
    const denied = await analytics.GET(authed(stranger.token, `/api/analytics/${site.id}?period=24h`) as never, {
      params: Promise.resolve({ projectId: site.id }),
    })
    expect(denied.status).toBeGreaterThanOrEqual(403)

    // Analytics now shows in the owner's menu.
    const { developerToolsSummary } = await import('@/lib/developer-tools')
    expect((await developerToolsSummary(owner.id)).analyticsEvents).toBe(1)
  })

  it('a website that is gone has its logs removed', async () => {
    const orphan = `cm${'z'.repeat(22)}`
    const f = join(logDir, `${orphan}.log`)
    writeFileSync(f, line(Date.now(), '/'))
    const r = await ingest(new Date(), { serverIds: [serverId], country: testCountry })
    expect(r.removedLogs).toBeGreaterThanOrEqual(1)
    expect(existsSync(f)).toBe(false)
  })

  it('a site with no log yet reports that recording has not started', async () => {
    const owner = await makeUser('traffic-new')
    const site = await makeProject(owner.id, { serverId })
    const analytics = await import('@/app/api/analytics/[projectId]/route')
    const res = await analytics.GET(authed(owner.token, `/api/analytics/${site.id}?period=7d`) as never, {
      params: Promise.resolve({ projectId: site.id }),
    })
    const body = await res.json()
    expect(body).toMatchObject({ hasData: false, collecting: false, granularity: 'day' })
    expect(body.buckets).toHaveLength(7)
  })
})
