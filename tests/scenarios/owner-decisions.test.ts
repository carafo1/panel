/**
 * Owner decisions, end to end against a real database:
 *
 *   1. Pipelines exist only on websites deployed from Git. Creating one on any
 *      other site is refused; an existing one stays listed (nothing deleted)
 *      with a note, and running it is refused with a clear message.
 *   4. Only a website-hosting plan sets the website limit. An email plan never
 *      does, even when it is newer; without a hosting plan the limit is 0 and
 *      the create check says so. The usage display agrees.
 *   5. Only the newest successful deployment of a site is "Live". A deploy that
 *      goes live marks the earlier ones 'superseded'; rows written before that
 *      rule are corrected at read time. Deleting a replaced deployment is not
 *      refused as "serving the site"; the live one still is.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as pipelinesRoute from '@/app/api/pipelines/route'
import * as pipelineRunsRoute from '@/app/api/pipelines/[id]/runs/route'
import * as pipelineRoute from '@/app/api/pipelines/[id]/route'
import * as createRoute from '@/app/api/hosting/create/route'
import * as usageRoute from '@/app/api/usage/route'
import * as deploymentsRoute from '@/app/api/deployments/route'
import * as deploymentRoute from '@/app/api/deployments/[id]/route'
import * as deploymentLogsRoute from '@/app/api/deployments/[id]/logs/route'
import * as hostingDetailRoute from '@/app/api/hosting/[id]/route'
import { checkLimit, findWebsiteSubscription } from '@/lib/plan-limits'
import { checkPlanLimits } from '@/lib/usage'
import { supersedePreviousLive, effectiveRunStatus } from '@/lib/deploy-history'
import { deployProject } from '@/lib/vps/deployer'
import { websiteDetail } from '@/lib/operator-websites'
import { PIPELINE_NOT_GIT_MESSAGE } from '@/lib/site-type'
import { NO_WEBSITE_PLAN_MESSAGE } from '@/lib/website-plan'
import { makeUser, makeProject, makePlan, authed, params, uid, DAY } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>

let ip = 1
/** A distinct client per call, so per-IP rate limits never interfere. */
const req = (u: U | null, path: string, init: RequestInit = {}) =>
  authed(u?.token ?? null, path, {
    ...init,
    headers: { 'x-forwarded-for': `198.51.100.${(ip++ % 250) + 1}`, ...(init.headers as Record<string, string> | undefined) },
  })

async function subscribe(userId: string, planId: string, status: string, createdAt: Date) {
  return db.subscription.create({
    data: {
      userId,
      planId,
      status,
      createdAt,
      currentPeriodStart: new Date(Date.now() - 5 * DAY),
      currentPeriodEnd: new Date(Date.now() + 25 * DAY),
    },
  })
}

// ─── 1. Pipelines only on Git sites ─────────────────────────────────────────

describe('pipelines run only for websites deployed from Git', () => {
  let owner: U
  let gitSite: { id: string }
  let wpSite: { id: string }
  let zipSite: { id: string }

  beforeAll(async () => {
    owner = await makeUser('pl-owner')
    gitSite = await makeProject(owner.id, {
      framework: 'nextjs', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'git',
      repoUrl: 'https://github.com/acme/app.git',
    })
    wpSite = await makeProject(owner.id, { framework: 'wordpress', stack: 'wordpress', deploymentMethod: 'wordpress', deploymentSource: 'manual' })
    zipSite = await makeProject(owner.id, { framework: 'express', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'zip' })
  })

  const create = (projectId: string) =>
    pipelinesRoute.POST(req(owner, '/api/pipelines', { method: 'POST', body: JSON.stringify({ name: uid('ci'), projectId }) }))

  it('creates a pipeline on a Git site', async () => {
    const res = await create(gitSite.id)
    expect(res.status).toBe(201)
  })

  it('refuses a pipeline on a WordPress or uploaded-files site, with a clear message', async () => {
    for (const site of [wpSite, zipSite]) {
      const res = await create(site.id)
      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.code).toBe('pipeline_site_not_git')
      expect(body.error).toBe(PIPELINE_NOT_GIT_MESSAGE)
    }
    expect(await db.pipeline.count({ where: { projectId: { in: [wpSite.id, zipSite.id] } } })).toBe(0)
  })

  it('keeps an existing pipeline on a non-Git site listed with a note, and refuses to run it', async () => {
    // Created before the rule existed.
    const legacy = await db.pipeline.create({
      data: { userId: owner.id, projectId: wpSite.id, name: uid('legacy'), stages: '[]', status: 'active' },
    })

    const list = await (await pipelinesRoute.GET(req(owner, '/api/pipelines'))).json()
    const listed = list.pipelines.find((p: { id: string }) => p.id === legacy.id)
    expect(listed).toBeTruthy()
    expect(listed.canRun).toBe(false)
    expect(listed.blockedReason).toBe(PIPELINE_NOT_GIT_MESSAGE)
    const onGit = list.pipelines.find((p: { projectId: string }) => p.projectId === gitSite.id)
    expect(onGit.canRun).toBe(true)
    expect(onGit.blockedReason).toBeNull()

    const detail = await (await pipelineRoute.GET(req(owner, `/api/pipelines/${legacy.id}`), params({ id: legacy.id }))).json()
    expect(detail.pipeline.canRun).toBe(false)

    const run = await pipelineRunsRoute.POST(
      req(owner, `/api/pipelines/${legacy.id}/runs`, { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) }),
      params({ id: legacy.id })
    )
    expect(run.status).toBe(409)
    const body = await run.json()
    expect(body.error).toBe(PIPELINE_NOT_GIT_MESSAGE)
    expect(body.code).toBe('pipeline_site_not_git')

    // Nothing ran and nothing was deleted.
    expect(await db.pipelineRun.count({ where: { pipelineId: legacy.id } })).toBe(0)
    expect(await db.pipeline.findUnique({ where: { id: legacy.id } })).not.toBeNull()
  })
})

// ─── 4. Website limits come from website-hosting plans only ─────────────────

describe('website limits come from the website-hosting plan only', () => {
  let hostingPlan: { id: string; name: string }
  let emailPlan: { id: string }
  let unlimitedPlan: { id: string }

  beforeAll(async () => {
    hostingPlan = await makePlan({ planType: 'hosting', projects: 3 })
    emailPlan = await makePlan({ planType: 'email', projects: 0 })
    unlimitedPlan = await makePlan({ planType: 'hosting', projects: 0 })
  })

  it('an email-only customer has a website limit of 0 and is told so', async () => {
    const u = await makeUser('pl-email-only')
    await subscribe(u.id, emailPlan.id, 'active', new Date())

    expect(await findWebsiteSubscription(u.id)).toBeNull()
    const verdict = await checkLimit(u.id, 'websites')
    expect(verdict.allowed).toBe(false)
    expect(verdict.limit).toBe(0)
    const body = await verdict.response!.json()
    expect(body).toMatchObject({ code: 'no_website_plan', error: NO_WEBSITE_PLAN_MESSAGE, limit: 0 })

    // The create route says the same thing (before any domain is needed).
    const res = await createRoute.POST(
      req(u, '/api/hosting/create', {
        method: 'POST',
        body: JSON.stringify({ name: uid('shop'), method: 'static', source: 'manual', deployMode: 'manual', domainType: 'external', domain: `${uid('x')}.example.org` }),
      })
    )
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe(NO_WEBSITE_PLAN_MESSAGE)
    expect(await db.project.count({ where: { userId: u.id } })).toBe(0)

    // The usage display agrees: websites not included, limit 0.
    const limits = await checkPlanLimits(u.id)
    expect(limits.websitesIncluded).toBe(false)
    expect(limits.checks).toEqual([expect.objectContaining({ key: 'websites', limit: 0, used: 0, over: false })])
    const usage = await (await usageRoute.GET(req(u, '/api/usage'))).json()
    expect(usage.quota.websitesIncluded).toBe(false)
    expect(usage.subscription).toBeNull()
  })

  it('a customer with no plan at all also has a website limit of 0', async () => {
    const u = await makeUser('pl-no-plan')
    const verdict = await checkLimit(u.id, 'websites')
    expect(verdict.allowed).toBe(false)
    expect(verdict.limit).toBe(0)
    // Other resources stay unenforced without a hosting plan, as before.
    expect((await checkLimit(u.id, 'databases')).allowed).toBe(true)
  })

  it('a mixed customer: a newer email plan never replaces the hosting plan’s limit', async () => {
    const u = await makeUser('pl-mixed')
    await subscribe(u.id, hostingPlan.id, 'active', new Date(Date.now() - 10 * DAY))
    await subscribe(u.id, emailPlan.id, 'active', new Date()) // newer
    for (let i = 0; i < 2; i++) await makeProject(u.id, { environment: 'production' })

    const sub = await findWebsiteSubscription(u.id)
    expect(sub?.planId).toBe(hostingPlan.id)
    const verdict = await checkLimit(u.id, 'websites')
    expect(verdict).toMatchObject({ allowed: true, limit: 3, used: 2, planName: hostingPlan.name })

    await makeProject(u.id, { environment: 'production' })
    const full = await checkLimit(u.id, 'websites')
    expect(full.allowed).toBe(false)
    expect((await full.response!.json()).code).toBe('plan_limit_reached')

    const limits = await checkPlanLimits(u.id)
    expect(limits.websitesIncluded).toBe(true)
    expect(limits.planName).toBe(hostingPlan.name)
    const usage = await (await usageRoute.GET(req(u, '/api/usage'))).json()
    expect(usage.subscription.planName).toBe(hostingPlan.name)
  })

  it('trialing and past_due hosting plans still count; cancelled ones do not', async () => {
    for (const status of ['trialing', 'past_due']) {
      const u = await makeUser(`pl-${status}`)
      await subscribe(u.id, hostingPlan.id, status, new Date())
      expect((await checkLimit(u.id, 'websites')).limit).toBe(3)
    }
    const gone = await makeUser('pl-cancelled')
    await subscribe(gone.id, hostingPlan.id, 'cancelled', new Date())
    expect((await checkLimit(gone.id, 'websites')).limit).toBe(0)
  })

  it('a hosting plan storing 0 websites means unlimited, in the check and the display', async () => {
    const u = await makeUser('pl-unlimited')
    await subscribe(u.id, unlimitedPlan.id, 'active', new Date())
    expect(await checkLimit(u.id, 'websites')).toMatchObject({ allowed: true, limit: null })
    const limits = await checkPlanLimits(u.id)
    expect(limits.checks.find((c) => c.key === 'websites')?.limit).toBeNull()
  })
})

// ─── 5. Only the newest successful deployment is Live ───────────────────────

describe('replaced deployments', () => {
  let owner: U
  let demoServerId: string

  beforeAll(async () => {
    owner = await makeUser('rd-owner')
    // A remote host with no SSH credentials: the deployer's demo mode.
    demoServerId = (
      await db.server.create({
        data: { name: uid('rd-demo'), ip: '203.0.113.20', sshHost: '203.0.113.20', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 },
      })
    ).id
  })

  const dep = (projectId: string, status: string, minutesAgo: number, commit: string | null = null) =>
    db.deployment.create({
      data: { projectId, userId: owner.id, status, commit, createdAt: new Date(Date.now() - minutesAgo * 60_000) },
    })

  it('a deploy that goes live marks the earlier live one replaced', async () => {
    const site = await makeProject(owner.id, {
      serverId: demoServerId, framework: 'static', stack: 'static', deploymentMethod: 'static', deploymentSource: 'manual',
    })
    const old = await dep(site.id, 'live', 60, 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0')
    const failed = await dep(site.id, 'failed', 30)
    const fresh = await dep(site.id, 'queued', 0)

    const result = await deployProject({ projectId: site.id, deploymentId: fresh.id })
    expect(result.ok).toBe(true)

    const rows = await db.deployment.findMany({ where: { projectId: site.id }, select: { id: true, status: true } })
    const by = Object.fromEntries(rows.map((r) => [r.id, r.status]))
    expect(by[fresh.id]).toBe('live')
    expect(by[old.id]).toBe('superseded')
    expect(by[failed.id]).toBe('failed')
  }, 30_000)

  it('supersedePreviousLive leaves other sites alone', async () => {
    const a = await makeProject(owner.id)
    const b = await makeProject(owner.id)
    const a1 = await dep(a.id, 'live', 20)
    const a2 = await dep(a.id, 'live', 10)
    const b1 = await dep(b.id, 'live', 20)
    expect(await supersedePreviousLive(a.id, a2.id)).toBe(1)
    expect((await db.deployment.findUnique({ where: { id: a1.id } }))?.status).toBe('superseded')
    expect((await db.deployment.findUnique({ where: { id: a2.id } }))?.status).toBe('live')
    expect((await db.deployment.findUnique({ where: { id: b1.id } }))?.status).toBe('live')
  })

  it('history written before superseding reads correctly without a migration', async () => {
    const site = await makeProject(owner.id, { framework: 'static', stack: 'static', deploymentMethod: 'static', deploymentSource: 'manual' })
    const older = await dep(site.id, 'live', 120, 'b'.repeat(40))
    const newer = await dep(site.id, 'live', 60, 'c'.repeat(40))
    const latestFailed = await dep(site.id, 'failed', 5)

    // Global Deployments page.
    const list = await (await deploymentsRoute.GET(req(owner, '/api/deployments'))).json()
    const mine = Object.fromEntries(
      list.deployments.filter((d: { projectId: string }) => d.projectId === site.id).map((d: { id: string; status: string }) => [d.id, d.status])
    )
    expect(mine).toEqual({ [older.id]: 'superseded', [newer.id]: 'live', [latestFailed.id]: 'failed' })

    // The customer's website history.
    const detail = await (await hostingDetailRoute.GET(req(owner, `/api/hosting/${site.id}`), params({ id: site.id }))).json()
    const hist = Object.fromEntries(detail.project.deployments.map((d: { id: string; status: string }) => [d.id, d.status]))
    expect(hist[older.id]).toBe('superseded')
    expect(hist[newer.id]).toBe('live')

    // The operator's website page.
    const op = await websiteDetail(site.id)
    const opHist = Object.fromEntries(op!.website.deployments.map((d) => [d.id, d.status]))
    expect(opHist[older.id]).toBe('superseded')
    expect(opHist[newer.id]).toBe('live')

    // One deployment's detail (build log view).
    const one = await (await deploymentLogsRoute.GET(req(owner, `/api/deployments/${older.id}/logs`), params({ id: older.id }))).json()
    expect(one.deployment.status).toBe('superseded')
    expect(await effectiveRunStatus(newer)).toBe('live')

    // The stored rows are untouched by reading.
    expect((await db.deployment.findUnique({ where: { id: older.id } }))?.status).toBe('live')
  })

  it('deleting a replaced deployment is allowed; the live one is still protected', async () => {
    const site = await makeProject(owner.id)
    const legacyOld = await dep(site.id, 'live', 90) // old row, never superseded
    const replaced = await dep(site.id, 'superseded', 60)
    const current = await dep(site.id, 'live', 30)

    const del = (id: string) =>
      deploymentRoute.DELETE(req(owner, `/api/deployments/${id}`, { method: 'DELETE' }), params({ id }))

    const live = await del(current.id)
    expect(live.status).toBe(409)
    const liveBody = await live.json()
    expect(liveBody.code).toBe('is_live')
    expect(liveBody.error).toMatch(/currently serving the site/)

    for (const id of [legacyOld.id, replaced.id]) {
      const res = await del(id)
      expect(res.status).toBe(200)
      expect(await db.deployment.findUnique({ where: { id } })).toBeNull()
    }
    expect(await db.deployment.findUnique({ where: { id: current.id } })).not.toBeNull()
  })
})
