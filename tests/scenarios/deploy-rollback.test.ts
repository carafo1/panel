/**
 * Rollback of a Git-deployed site, through POST /api/deployments/[id]/rollback.
 *
 * The site sits on a demo server (an SSH host but no credentials), so the
 * real deployer runs its demo path end to end: a new deployment row marked
 * as a rollback, built from the target commit, goes live and replaces the
 * current one. Auto-deploy is paused with a pin until turned on again.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as rollbackRoute from '@/app/api/deployments/[id]/rollback/route'
import * as hostingRoute from '@/app/api/hosting/[id]/route'
import * as teamProjects from '@/app/api/teams/[teamId]/projects/route'
import { readRollbackPin, rollbackJobPromise, withRollbackPin } from '@/lib/deploy-rollback'
import { autoDeploySweep } from '@/lib/auto-deploy'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let owner: U
let dev: U
let viewer: U
let outsider: U
let serverId: string

const OLD = '1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c'
const NEW = '9a8b7c6d5e4f30219a8b7c6d5e4f30219a8b7c6d'

async function gitSite(extra: Record<string, unknown> = {}) {
  const site = await makeProject(owner.id, {
    serverId,
    framework: 'static',
    stack: 'static',
    deploymentMethod: 'static',
    deploymentSource: 'git',
    sourceProvider: 'github',
    repoUrl: 'https://github.com/acme/site.git',
    sourceBranch: 'main',
    sourceCommit: NEW,
    autoDeploy: true,
    deployPath: `/opt/deployhub/projects/${uid('git')}`,
    ...extra,
  })
  const old = await db.deployment.create({
    data: { projectId: site.id, userId: owner.id, status: 'superseded', commit: OLD, branch: 'main', createdAt: new Date(Date.now() - 2 * 3600_000) },
  })
  const live = await db.deployment.create({
    data: { projectId: site.id, userId: owner.id, status: 'live', commit: NEW, branch: 'main', createdAt: new Date(Date.now() - 3600_000) },
  })
  return { site, old, live }
}

const rollback = (u: U | null, deploymentId: string) =>
  rollbackRoute.POST(authed(u?.token ?? null, `/api/deployments/${deploymentId}/rollback`, { method: 'POST' }), params({ id: deploymentId }))

beforeAll(async () => {
  owner = await makeUser('rb-owner')
  dev = await makeUser('rb-dev')
  viewer = await makeUser('rb-viewer')
  outsider = await makeUser('rb-out')
  serverId = (
    await db.server.create({
      data: { name: uid('rb-demo'), ip: '203.0.113.21', sshHost: '203.0.113.21', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 },
    })
  ).id
})

describe('rollback', () => {
  it('rebuilds the replaced commit as a new rollback deployment that goes live, and pins auto-deploy', async () => {
    const { site, old, live } = await gitSite()
    await db.githubIntegration.create({
      data: {
        userId: owner.id,
        projectId: site.id,
        githubId: uid('gh'),
        username: 'acme',
        repoFullName: 'acme/site',
        repoUrl: 'https://github.com/acme/site',
        branch: 'main',
        autoDeploy: true,
        accessToken: 'not-a-real-token',
      },
    })

    const res = await rollback(owner, old.id)
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.deployment).toMatchObject({ projectId: site.id, status: 'building', commit: OLD, branch: 'main', triggeredBy: 'rollback' })
    expect(body.autoDeployPaused).toBe(true)
    expect(body.message).toContain('Auto-deploy is paused')

    // Paused before the build even starts.
    const during = await db.project.findUniqueOrThrow({ where: { id: site.id } })
    expect(during.autoDeploy).toBe(false)
    expect(readRollbackPin(during.installSettings)).toMatchObject({ commit: OLD, deploymentId: body.deployment.id, targetDeploymentId: old.id, autoDeployWasOn: true })
    expect((await db.githubIntegration.findUniqueOrThrow({ where: { projectId: site.id } })).autoDeploy).toBe(false)

    expect(await rollbackJobPromise(body.deployment.id)!).toBe(true)

    const rows = await db.deployment.findMany({ where: { projectId: site.id } })
    const by = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(by[body.deployment.id]).toMatchObject({ status: 'live', triggeredBy: 'rollback', commit: OLD })
    expect(by[body.deployment.id].buildLog).toContain('Rollback: checking out commit 1f2e3d4')
    expect(by[live.id].status).toBe('superseded')
    expect(by[old.id].status).toBe('superseded')

    const after = await db.project.findUniqueOrThrow({ where: { id: site.id } })
    expect(after.sourceCommit).toBe(OLD)
    // The pin survives the successful rollback deploy itself.
    expect(readRollbackPin(after.installSettings)?.commit).toBe(OLD)
    expect(after.autoDeploy).toBe(false)

    const audits = await db.auditLog.findMany({ where: { resourceId: site.id, action: { startsWith: 'project.deployment.rollback' } } })
    expect(audits.map((a) => [a.action, a.status]).sort()).toEqual([
      ['project.deployment.rollback', 'success'],
      ['project.deployment.rollback_result', 'success'],
    ])

    // The site API shows the note, and the old live deploy is now rollback-able.
    const view = await (await hostingRoute.GET(authed(owner.token, `/api/hosting/${site.id}`), params({ id: site.id }))).json()
    const project = view.project ?? view
    expect(project.rollbackPin).toMatchObject({ commit: OLD })
    expect(project.rollbackPin.note).toContain('Turn auto-deploy back on')

    // Turning auto-deploy back on removes the pin (and the link's switch follows).
    const patch = await hostingRoute.PATCH(
      authed(owner.token, `/api/hosting/${site.id}`, { method: 'PATCH', body: JSON.stringify({ autoDeploy: true }) }),
      params({ id: site.id })
    )
    expect(patch.status).toBe(200)
    const resumed = await db.project.findUniqueOrThrow({ where: { id: site.id } })
    expect(resumed.autoDeploy).toBe(true)
    expect(readRollbackPin(resumed.installSettings)).toBeNull()
    expect((await db.githubIntegration.findUniqueOrThrow({ where: { projectId: site.id } })).autoDeploy).toBe(true)
  }, 60_000)

  it('the auto-deploy sweep leaves a pinned site alone', async () => {
    const { site } = await gitSite()
    // Even if auto-deploy were switched on some other way, the pin wins.
    await db.project.update({
      where: { id: site.id },
      data: { installSettings: withRollbackPin(null, { commit: OLD, deploymentId: 'x', targetDeploymentId: 'y', at: new Date().toISOString(), autoDeployWasOn: true }) },
    })
    const r = await autoDeploySweep()
    expect(r.skipped).toContainEqual({ project: site.slug, reason: 'rolled back; auto-deploy paused until it is turned on again' })
    expect(await db.deployment.count({ where: { projectId: site.id } })).toBe(2)
  })

  it('gives auto-deploy back when the rollback build fails', async () => {
    const { site, old } = await gitSite()
    const { startRollback } = await import('@/lib/deploy-rollback')
    const started = await startRollback({
      deploymentId: old.id,
      actorEmail: owner.email,
      ownerId: owner.id,
      deploy: async () => ({ ok: false, error: 'Build failed' }) as never,
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(await rollbackJobPromise(started.deploymentId)!).toBe(false)
    const p = await db.project.findUniqueOrThrow({ where: { id: site.id } })
    expect(p.autoDeploy).toBe(true)
    expect(readRollbackPin(p.installSettings)).toBeNull()
  })

  describe('refusals', () => {
    it('401 without a session, 404 for an unknown deployment or an outsider', async () => {
      const { old } = await gitSite()
      expect((await rollback(null, old.id)).status).toBe(401)
      expect((await rollback(owner, 'cm0000000000000000000000')).status).toBe(404)
      expect((await rollback(outsider, old.id)).status).toBe(404)
    })

    it('needs the deploy permission: a team viewer is refused, a developer may', async () => {
      const { site, old } = await gitSite()
      const team = await db.team.create({ data: { name: 'Rollback crew', slug: uid('rbteam'), ownerId: owner.id } })
      await db.teamMember.createMany({
        data: [
          { teamId: team.id, userId: owner.id, role: 'owner' },
          { teamId: team.id, userId: dev.id, role: 'developer' },
          { teamId: team.id, userId: viewer.id, role: 'viewer' },
        ],
      })
      const r = await teamProjects.POST(
        authed(owner.token, `/api/teams/${team.id}/projects`, { method: 'POST', body: JSON.stringify({ projectId: site.id }) }),
        params({ teamId: team.id })
      )
      expect(r.status).toBeLessThan(300)
      expect((await rollback(viewer, old.id)).status).toBe(403)
      const ok = await rollback(dev, old.id)
      expect(ok.status).toBe(202)
      await rollbackJobPromise((await ok.json()).deployment.id)
    }, 60_000)

    it('refuses WordPress, non-Git sites, a missing commit, the live deployment and a suspended site', async () => {
      const cases: Array<[Record<string, unknown>, 'old' | 'live' | 'nocommit', number, string]> = [
        [{ deploymentMethod: 'wordpress', stack: 'wordpress', framework: 'wordpress' }, 'old', 409, 'rollback_managed_site'],
        [{ deploymentSource: 'zip' }, 'old', 409, 'rollback_not_git'],
        [{ repoUrl: null }, 'old', 409, 'rollback_not_git'],
        [{}, 'live', 409, 'rollback_already_live'],
        [{}, 'nocommit', 409, 'rollback_no_commit'],
        [{ status: 'suspended' }, 'old', 402, 'site_suspended'],
      ]
      for (const [extra, which, status, code] of cases) {
        const { site, old, live } = await gitSite(extra)
        let id = which === 'live' ? live.id : old.id
        if (which === 'nocommit') {
          id = (await db.deployment.create({ data: { projectId: site.id, userId: owner.id, status: 'superseded', commit: null, branch: 'main' } })).id
        }
        const res = await rollback(owner, id)
        expect({ code, status: res.status }).toEqual({ code, status })
        expect((await res.json()).code).toBe(code)
        // Nothing was started and nothing paused.
        expect(await db.deployment.count({ where: { projectId: site.id, triggeredBy: 'rollback' } })).toBe(0)
        expect((await db.project.findUniqueOrThrow({ where: { id: site.id } })).autoDeploy).toBe(true)
      }
      const refused = await db.auditLog.findFirst({ where: { action: 'project.deployment.rollback', status: 'failure' } })
      expect(refused).not.toBeNull()
    })

    it('refuses while another deploy is running', async () => {
      const { site, old } = await gitSite()
      await db.deployment.create({ data: { projectId: site.id, userId: owner.id, status: 'building', branch: 'main' } })
      const res = await rollback(owner, old.id)
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('deploy_in_progress')
      expect(readRollbackPin((await db.project.findUniqueOrThrow({ where: { id: site.id } })).installSettings)).toBeNull()
    })
  })
})
