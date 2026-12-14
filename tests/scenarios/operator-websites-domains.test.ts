/**
 * Operator console (B2): the platform-wide Websites and Domains screens.
 *
 * Every endpoint: anonymous, customers and API keys get 403; operators get
 * the data. Filters and pagination, the detail aggregates, and each action's
 * rules: a written reason, the operator audited as the actor, and the
 * suspend → unsuspend round trip (demo mode: no server, nothing real runs).
 */
import { setDefaultTimeout, describe, it, expect, beforeAll } from 'bun:test'
setDefaultTimeout(30_000) // CI is slow; the 5 s default is too tight
import { db } from '@/lib/db'
import { hashApiKey } from '@/lib/auth'
import * as websites from '@/app/api/admin/websites/route'
import * as website from '@/app/api/admin/websites/[id]/route'
import * as websiteActions from '@/app/api/admin/websites/[id]/actions/route'
import * as domains from '@/app/api/admin/domains/route'
import * as domain from '@/app/api/admin/domains/[id]/route'
import * as domainActions from '@/app/api/admin/domains/[id]/actions/route'
import * as deploy from '@/app/api/hosting/[id]/deploy/route'
import { makeUser, makePlan, makeProject, authed, params, uid, DAY } from './helpers'

// No DNS lookups leave the machine (lib/domain-verification).
process.env.DOMAIN_VERIFY_DNS = 'off'

type U = Awaited<ReturnType<typeof makeUser>>
let superAdmin: U
let admin: U
let carol: U // customer with sites and domains
let dave: U // second customer
let apiKey: string
let tag: string
let siteA: { id: string; name: string } // running, wordpress, container, deployPath, failed backup
let siteB: { id: string; name: string } // stopped nextjs
let siteSuspend: { id: string; name: string }
let managed: { id: string; name: string } // in our registrar account, expiring in 10 days
let external: { id: string; name: string } // pending verification
let externalWithSite: { id: string; name: string } // pending, but carol's site serves it (platform evidence)

const get = (token: string | null, url: string, headers?: Record<string, string>) => authed(token, url, { headers })
const post = (token: string | null, url: string, body: unknown, headers?: Record<string, string>) =>
  authed(token, url, { method: 'POST', body: JSON.stringify(body), headers })

const siteAction = (token: string | null, id: string, body: unknown, headers?: Record<string, string>) =>
  websiteActions.POST(post(token, `/api/admin/websites/${id}/actions`, body, headers), params({ id }))
const domainAction = (token: string | null, id: string, body: unknown, headers?: Record<string, string>) =>
  domainActions.POST(post(token, `/api/admin/domains/${id}/actions`, body, headers), params({ id }))

beforeAll(async () => {
  tag = uid('b2').replace(/[^a-z0-9]/g, '')
  superAdmin = await makeUser('b2-super', 'super_admin')
  admin = await makeUser('b2-admin', 'admin')
  carol = await makeUser('b2-carol')
  dave = await makeUser('b2-dave')

  apiKey = `dh_${uid('b2key').replace(/-/g, '')}${'d'.repeat(20)}`
  await db.apiKey.create({ data: { userId: superAdmin.id, name: 'ci', key: hashApiKey(apiKey), prefix: apiKey.slice(0, 8) } })

  const hosting = await makePlan({ name: `Hosting ${tag}` })
  const mail = await makePlan({ name: `Mail ${tag}`, planType: 'email' })
  const now = Date.now()
  for (const planId of [hosting.id, mail.id]) {
    await db.subscription.create({
      data: { userId: carol.id, planId, status: 'active', currentPeriodStart: new Date(now - DAY), currentPeriodEnd: new Date(now + 29 * DAY) },
    })
  }

  siteA = await makeProject(carol.id, {
    name: `${tag}-alpha`, status: 'running', framework: 'wordpress', containerName: `deployhub-${tag}-a`,
    deployPath: `/opt/deployhub/${tag}-a`, customDomain: `alpha-${tag}.example`, resourceRamMB: 1024, resourceStorageGB: 10,
  })
  siteB = await makeProject(carol.id, { name: `${tag}-beta`, status: 'stopped', framework: 'nextjs' })
  siteSuspend = await makeProject(dave.id, {
    name: `${tag}-gamma`, status: 'running', framework: 'static', containerName: `deployhub-${tag}-g`,
  })
  // A staging copy is never listed on its own.
  await makeProject(carol.id, { name: `${tag}-alpha-staging`, environment: 'staging', parentProjectId: siteA.id })

  await db.deployment.create({ data: { projectId: siteA.id, userId: carol.id, status: 'live', buildLog: 'ok' } })
  await db.websiteBackup.create({ data: { projectId: siteA.id, filename: 'old.tar.gz', status: 'completed', createdAt: new Date(now - 2 * DAY) } })
  await db.websiteBackup.create({ data: { projectId: siteA.id, filename: 'new.tar.gz', status: 'failed' } })
  await db.uptimeMonitor.create({ data: { projectId: siteA.id, url: `https://alpha-${tag}.example`, lastStatus: 'up' } })
  await db.websiteDomain.create({ data: { projectId: siteA.id, domain: `alpha-${tag}.example`, isPrimary: true, verified: true, sslStatus: 'issued' } })

  managed = await db.domain.create({
    data: {
      userId: carol.id, name: `managed-${tag}.example`, status: 'active', provider: 'dynadot', registrar: 'dynadot',
      externalId: 'dyn-1', expiresAt: new Date(now + 10 * DAY), autoRenew: false, emailHosted: true, authCode: 'SECRET-EPP',
      nameservers: JSON.stringify(['ns1.elsewhere.example', 'ns2.elsewhere.example']),
    },
  })
  await db.dnsRecord.create({ data: { domainId: managed.id, type: 'A', name: '@', value: '203.0.113.7' } })
  await db.domainLog.create({ data: { domainId: managed.id, userId: carol.id, action: 'register', message: 'Registered' } })
  external = await db.domain.create({
    data: { userId: dave.id, name: `external-${tag}.example`, status: 'pending_verification', provider: 'external', expiresAt: new Date(now + 200 * DAY) },
  })
  await db.domainVerification.create({ data: { domainId: external.id, verificationCode: 'x', verified: false } })
  externalWithSite = await db.domain.create({
    data: { userId: carol.id, name: `alpha-${tag}.example`, status: 'pending_verification', provider: 'external', projectId: siteA.id },
  })
  await db.domainVerification.create({ data: { domainId: externalWithSite.id, verificationCode: 'y', verified: false } })
})

describe('B2 endpoints: who may call them', () => {
  const cases: Array<[string, (token: string | null, h?: Record<string, string>) => Promise<Response>]> = [
    ['GET /admin/websites', (t, h) => websites.GET(get(t, '/api/admin/websites', h))],
    ['GET /admin/websites/[id]', (t, h) => website.GET(get(t, `/api/admin/websites/${siteA.id}`, h), params({ id: siteA.id }))],
    ['POST /admin/websites/[id]/actions', (t, h) => siteAction(t, siteA.id, { action: 'restart', reason: 'auth matrix check' }, h)],
    ['GET /admin/domains?view=console', (t, h) => domains.GET(get(t, '/api/admin/domains?view=console', h))],
    ['GET /admin/domains/[id]?view=console', (t, h) => domain.GET(get(t, `/api/admin/domains/${managed.id}?view=console`, h), params({ id: managed.id }))],
    ['POST /admin/domains/[id]/actions', (t, h) => domainAction(t, managed.id, { action: 'resend_reminder', reason: 'auth matrix check' }, h)],
  ]
  for (const [name, call] of cases) {
    it(`${name}: anonymous, customer and API key 403; admin allowed`, async () => {
      expect((await call(null)).status).toBe(403)
      expect((await call(carol.token)).status).toBe(403)
      expect((await call(null, { 'x-api-key': apiKey })).status).toBe(403)
      expect((await call(apiKey)).status).toBe(403)
      expect((await call(admin.token)).status).toBeLessThan(300)
    })
  }
})

describe('GET /api/admin/websites', () => {
  const list = async (qs: string) => {
    const res = await websites.GET(get(admin.token, `/api/admin/websites?${qs}`))
    expect(res.status).toBe(200)
    return res.json()
  }

  it('searches by owner email and reports owner, hosting plan, resources, last deploy and a failed last backup', async () => {
    const body = await list(`q=${encodeURIComponent(carol.email)}&facets=1`)
    const names = body.websites.map((w: { name: string }) => w.name).sort()
    expect(names).toEqual([siteA.name, siteB.name]) // staging copy left out
    const a = body.websites.find((w: { id: string }) => w.id === siteA.id)
    expect(a.owner.email).toBe(carol.email)
    expect(a.plans.map((p: { name: string }) => p.name)).toEqual([`Hosting ${tag}`]) // the email plan is not a hosting plan
    expect(a.resources).toMatchObject({ ramMB: 1024, storageGB: 10 })
    expect(a.lastDeploy.status).toBe('live')
    expect(a.lastBackup).toMatchObject({ status: 'failed', failed: true })
    expect(a.address).toBe(`alpha-${tag}.example`)
    expect(body.facets.frameworks.map((f: { id: string }) => f.id)).toContain('wordpress')
  })

  it('searches by domain and filters by status, framework, server and owner; paginates', async () => {
    expect((await list(`q=alpha-${tag}`)).websites.map((w: { id: string }) => w.id)).toEqual([siteA.id])
    expect((await list(`q=${tag}&status=stopped`)).websites.map((w: { id: string }) => w.id)).toEqual([siteB.id])
    expect((await list(`q=${tag}&framework=static`)).websites.map((w: { id: string }) => w.id)).toEqual([siteSuspend.id])
    expect((await list(`ownerId=${dave.id}&serverId=none`)).total).toBe(1)
    expect((await list(`ownerId=${dave.id}&serverId=not-a-server`)).total).toBe(0)
    const p2 = await list(`q=${tag}&pageSize=1&page=2&sort=name_asc`)
    expect(p2.total).toBe(3)
    expect(p2.pages).toBe(3)
    expect(p2.websites.map((w: { id: string }) => w.id)).toEqual([siteB.id])
  })
})

describe('GET /api/admin/websites/[id]', () => {
  it('aggregates deployments, backups, domains, monitors and plan; 404 for unknown', async () => {
    const res = await website.GET(get(admin.token, `/api/admin/websites/${siteA.id}`), params({ id: siteA.id }))
    expect(res.status).toBe(200)
    const d = await res.json()
    expect(d.website.user.email).toBe(carol.email)
    expect(d.website.deployments.length).toBe(1)
    expect(d.backups.map((b: { filename: string }) => b.filename)).toEqual(['new.tar.gz', 'old.tar.gz'])
    expect(d.website.websiteDomains[0]).toMatchObject({ domain: `alpha-${tag}.example`, sslStatus: 'issued' })
    expect(d.website.monitors[0].lastStatus).toBe('up')
    expect(d.website.plans.map((p: { name: string }) => p.name)).toEqual([`Hosting ${tag}`])
    expect(d.viewer).toEqual({ id: admin.id, role: 'admin' })
    expect(JSON.stringify(d)).not.toContain('wpAdminPassword')

    const live = await (await website.GET(get(admin.token, `/api/admin/websites/${siteA.id}?live=1`), params({ id: siteA.id }))).json()
    expect(live.simulated).toBe(true)
    expect(live.container.state).toBe('running')
    expect(live.usage).toBeNull() // demo numbers are random: never shown as real usage

    expect((await website.GET(get(admin.token, '/api/admin/websites/nope'), params({ id: 'nope' }))).status).toBe(404)
  })
})

describe('POST /api/admin/websites/[id]/actions', () => {
  it('requires a known action and a reason; 404 for an unknown site', async () => {
    expect((await siteAction(admin.token, siteA.id, { action: 'delete', reason: 'nope nope' })).status).toBe(400)
    expect((await siteAction(admin.token, siteA.id, { action: 'restart' })).status).toBe(400)
    expect((await siteAction(admin.token, siteA.id, { action: 'restart', reason: '  x ' })).status).toBe(400)
    expect((await siteAction(admin.token, 'nope', { action: 'restart', reason: 'ticket 1' })).status).toBe(404)
  })

  it('restart runs and is audited with the operator as actor and the reason', async () => {
    const res = await siteAction(admin.token, siteA.id, { action: 'restart', reason: 'Ticket #42: site slow' })
    expect(res.status).toBe(200)
    const log = await db.auditLog.findFirst({
      where: { action: 'admin.website.restart', resourceId: siteA.id, metadata: { contains: 'Ticket #42' } },
    })
    expect(log?.userId).toBe(admin.id)
    expect(JSON.parse(log!.metadata)).toMatchObject({ reason: 'Ticket #42: site slow', owner: carol.id })
  })

  it('redeploy without a server and start of a never-deployed site are refused (and audited as failures)', async () => {
    const r = await siteAction(admin.token, siteA.id, { action: 'redeploy', reason: 'Ticket #43' })
    expect(r.status).toBe(409)
    expect((await r.json()).code).toBe('NO_SERVER')
    const s = await siteAction(admin.token, siteB.id, { action: 'start', reason: 'Ticket #44' })
    expect(s.status).toBe(409)
    const failed = await db.auditLog.findFirst({ where: { action: 'admin.website.redeploy', resourceId: siteA.id } })
    expect(failed?.status).toBe('failure')
  })

  it('backup starts a background backup attributed to the operator', async () => {
    const res = await siteAction(admin.token, siteA.id, { action: 'backup', reason: 'Before investigating #45' })
    expect(res.status).toBe(202)
    const body = await res.json()
    const row = await db.websiteBackup.findUnique({ where: { id: body.backupId } })
    expect(row?.note).toContain(admin.email)
    expect(row?.note).toContain('Before investigating #45')
  })

  it('suspend → customer is blocked → unsuspend round trip', async () => {
    const id = siteSuspend.id
    const res = await siteAction(admin.token, id, { action: 'suspend', reason: 'Phishing report #46' })
    expect(res.status).toBe(200)
    expect((await db.project.findUnique({ where: { id } }))?.status).toBe('suspended')
    const note = await db.notification.findFirst({ where: { userId: dave.id, title: { contains: 'suspended' } } })
    expect(note?.message).toContain('Phishing report #46')

    // Suspended: the customer cannot redeploy, the operator cannot restart.
    expect((await deploy.POST(post(dave.token, `/api/hosting/${id}/deploy`, {}), params({ id }))).status).toBe(402)
    expect((await siteAction(admin.token, id, { action: 'restart', reason: 'try it' })).status).toBe(409)
    expect((await siteAction(admin.token, id, { action: 'suspend', reason: 'again' })).status).toBe(409)

    // The detail page shows who suspended it and why.
    const d = await (await website.GET(get(admin.token, `/api/admin/websites/${id}`), params({ id }))).json()
    expect(d.suspension).toMatchObject({ by: admin.email, reason: 'Phishing report #46' })

    // Not while the owner's whole account is suspended.
    await db.user.update({ where: { id: dave.id }, data: { status: 'suspended' } })
    const blocked = await siteAction(admin.token, id, { action: 'unsuspend', reason: 'Resolved #46' })
    expect(blocked.status).toBe(409)
    expect((await blocked.json()).code).toBe('account_suspended')
    await db.user.update({ where: { id: dave.id }, data: { status: 'active' } })

    const back = await siteAction(admin.token, id, { action: 'unsuspend', reason: 'Resolved #46' })
    expect(back.status).toBe(200)
    // Never deployed to a server here, so it comes back stopped (not rebuilt).
    expect((await db.project.findUnique({ where: { id } }))?.status).toBe('stopped')
    expect(await db.notification.findFirst({ where: { userId: dave.id, title: { contains: 'restored' } } })).not.toBeNull()
    const actions = (await db.auditLog.findMany({ where: { resourceId: id, action: { startsWith: 'admin.website.' } } })).map((a) => a.action)
    expect(actions).toContain('admin.website.suspend')
    expect(actions).toContain('admin.website.unsuspend')
  })
})

describe('GET /api/admin/domains?view=console', () => {
  const list = async (qs: string) => {
    const res = await domains.GET(get(admin.token, `/api/admin/domains?view=console&${qs}`))
    expect(res.status).toBe(200)
    return res.json()
  }
  const ids = (b: { domains: Array<{ id: string }> }) => b.domains.map((d) => d.id).sort()

  it('lists with owner, registrar kind, verification, nameservers, expiry and links', async () => {
    const body = await list(`q=${tag}&sort=expiry_asc`)
    expect(body.total).toBe(3)
    expect(body.domains[0].id).toBe(managed.id) // expires soonest; undated rows last
    expect(body.domains[2].id).toBe(externalWithSite.id)
    const m = body.domains[0]
    expect(m).toMatchObject({ managed: true, verified: true, ourNameservers: false, autoRenew: false, daysLeft: 10 })
    expect(m.owner.email).toBe(carol.email)
    expect(m.email).not.toBeNull()
    const w = body.domains.find((d: { id: string }) => d.id === externalWithSite.id)
    expect(w).toMatchObject({ managed: false, verified: false, ssl: 'issued' })
    expect(w.website.id).toBe(siteA.id)
    expect(JSON.stringify(body)).not.toContain('SECRET-EPP')
  })

  it('filters by kind, status, expiring, auto-renew, website, email and owner; paginates', async () => {
    expect(ids(await list(`q=${tag}&kind=registrar`))).toEqual([managed.id])
    expect(ids(await list(`q=${tag}&kind=external`))).toEqual([external.id, externalWithSite.id].sort())
    expect(ids(await list(`q=${tag}&status=pending_verification`))).toEqual([external.id, externalWithSite.id].sort())
    expect(ids(await list(`q=${tag}&expiring=1`))).toEqual([managed.id])
    expect(ids(await list(`q=${tag}&hasWebsite=yes`))).toEqual([externalWithSite.id])
    expect(ids(await list(`q=${tag}&hasWebsite=no`))).toEqual([external.id, managed.id].sort())
    expect(ids(await list(`q=${tag}&hasEmail=yes`))).toEqual([managed.id])
    expect(ids(await list(`ownerId=${dave.id}`))).toEqual([external.id])
    expect(ids(await list(`q=${encodeURIComponent(dave.email)}`))).toEqual([external.id])
    const p = await list(`q=${tag}&pageSize=2&page=2&sort=name_asc`)
    expect(p.pages).toBe(2)
    expect(p.domains.length).toBe(1)
  })
})

describe('GET /api/admin/domains/[id]?view=console', () => {
  it('shows the verification challenge, DNS records and logs, never the auth code; 404 for unknown', async () => {
    const res = await domain.GET(get(admin.token, `/api/admin/domains/${managed.id}?view=console`), params({ id: managed.id }))
    expect(res.status).toBe(200)
    const d = await res.json()
    expect(d.domain.managed).toBe(true)
    expect(d.verification).toMatchObject({ required: false, verified: true, challenge: null })
    expect(d.domain.dnsRecords[0]).toMatchObject({ type: 'A', value: '203.0.113.7' })
    expect(d.logs.some((l: { action: string }) => l.action === 'register')).toBe(true)
    expect(JSON.stringify(d)).not.toContain('SECRET-EPP')
    expect(d.domain.authCode).toBeUndefined()

    const ext = await (await domain.GET(get(admin.token, `/api/admin/domains/${external.id}?view=console`), params({ id: external.id }))).json()
    expect(ext.verification.required).toBe(true)
    expect(ext.verification.verified).toBe(false)
    expect(ext.verification.challenge.host).toBe(`_apsamo-verify.external-${tag}.example`)

    expect((await domain.GET(get(admin.token, '/api/admin/domains/nope?view=console'), params({ id: 'nope' }))).status).toBe(404)
  })
})

describe('POST /api/admin/domains/[id]/actions', () => {
  it('requires a known action and a reason', async () => {
    expect((await domainAction(admin.token, managed.id, { action: 'transfer_out', reason: 'nope nope' })).status).toBe(400)
    expect((await domainAction(admin.token, managed.id, { action: 'resend_reminder' })).status).toBe(400)
  })

  it('re-runs verification: no proof → still pending; platform evidence → verified', async () => {
    const no = await domainAction(admin.token, external.id, { action: 'recheck_verification', reason: 'Ticket #50' })
    expect(no.status).toBe(200)
    expect((await no.json()).verified).toBe(false)
    expect((await db.domain.findUnique({ where: { id: external.id } }))?.status).toBe('pending_verification')

    const yes = await domainAction(admin.token, externalWithSite.id, { action: 'recheck_verification', reason: 'Ticket #51' })
    expect(yes.status).toBe(200)
    expect((await yes.json()).verified).toBe(true)
    expect((await db.domain.findUnique({ where: { id: externalWithSite.id } }))?.status).toBe('active')
    expect((await domainAction(admin.token, managed.id, { action: 'recheck_verification', reason: 'x-y-z' })).status).toBe(409)
  })

  it('mark verified is super admin only, audited with the actor and reason', async () => {
    expect((await domainAction(admin.token, external.id, { action: 'mark_verified', reason: 'Ticket #52' })).status).toBe(403)
    const res = await domainAction(superAdmin.token, external.id, { action: 'mark_verified', reason: 'Ticket #52: registrar screenshot' })
    expect(res.status).toBe(200)
    const row = await db.domain.findUnique({ where: { id: external.id }, include: { verification: true } })
    expect(row?.status).toBe('active')
    expect(row?.verification?.verified).toBe(true)
    const log = await db.auditLog.findFirst({ where: { action: 'admin.domain.mark_verified', resourceId: external.id, status: 'success' } })
    expect(log?.userId).toBe(superAdmin.id)
    expect(JSON.parse(log!.metadata).reason).toBe('Ticket #52: registrar screenshot')
    expect(await db.domainLog.findFirst({ where: { domainId: external.id, action: 'verify_manual' } })).not.toBeNull()
    expect((await domainAction(superAdmin.token, external.id, { action: 'mark_verified', reason: 'again' })).status).toBe(409)
  })

  it('re-sends the renewal reminder for a registrar domain only', async () => {
    const res = await domainAction(admin.token, managed.id, { action: 'resend_reminder', reason: 'Customer missed it' })
    expect(res.status).toBe(200)
    expect(await db.notification.findFirst({ where: { userId: carol.id, title: { contains: `managed-${tag}` } } })).not.toBeNull()
    expect(await db.domainLog.findFirst({ where: { domainId: managed.id, action: 'expiry_reminder_manual' } })).not.toBeNull()
    expect((await domainAction(admin.token, external.id, { action: 'resend_reminder', reason: 'nope nope' })).status).toBe(409)
  })

  it('toggles auto-renew (registrar domains only) and audits it', async () => {
    expect((await domainAction(admin.token, managed.id, { action: 'set_auto_renew', reason: 'Ticket #53' })).status).toBe(400)
    const on = await domainAction(admin.token, managed.id, { action: 'set_auto_renew', enabled: true, reason: 'Ticket #53' })
    expect(on.status).toBe(200)
    expect((await db.domain.findUnique({ where: { id: managed.id } }))?.autoRenew).toBe(true)
    expect((await domainAction(admin.token, managed.id, { action: 'set_auto_renew', enabled: true, reason: 'again' })).status).toBe(409)
    expect((await domainAction(admin.token, external.id, { action: 'set_auto_renew', enabled: true, reason: 'Ticket #53' })).status).toBe(409)
    const log = await db.auditLog.findFirst({ where: { action: 'admin.domain.set_auto_renew', resourceId: managed.id, status: 'success' } })
    expect(log?.userId).toBe(admin.id)
  })

  it('sync: refused for external domains; registrar not configured → 502 and nothing changed', async () => {
    expect((await domainAction(admin.token, external.id, { action: 'sync_registrar', reason: 'Ticket #54' })).status).toBe(409)
    const before = await db.domain.findUnique({ where: { id: managed.id } })
    const res = await domainAction(admin.token, managed.id, { action: 'sync_registrar', reason: 'Ticket #54' })
    expect(res.status).toBe(502)
    const after = await db.domain.findUnique({ where: { id: managed.id } })
    expect(after?.expiresAt?.getTime()).toBe(before?.expiresAt?.getTime())
    expect(after?.status).toBe(before?.status)
  })
})
