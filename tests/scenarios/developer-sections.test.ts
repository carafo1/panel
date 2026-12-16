/**
 * /api/auth/me tells the client which developer sections to show
 * (lib/developer-sections): WordPress-only, mixed (incl. a team website),
 * and WordPress-only with existing pipeline / GitHub / webhook data. Also:
 * customers never get an internal server name, and the WordPress cron
 * template is accepted by the real cron API.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as me from '@/app/api/auth/me/route'
import * as hosting from '@/app/api/hosting/route'
import * as hostingOne from '@/app/api/hosting/[id]/route'
import * as cron from '@/app/api/hosting/[id]/cron/route'
import { showsDeveloperSection, visibleNavItems, type DeveloperToolsSummary } from '@/lib/developer-sections'
import { WORDPRESS_CRON_TEMPLATE } from '@/lib/wordpress-tools'
import { makeUser, makeProject, makePlan, authed, params, uid, DAY } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
const WP = { deploymentMethod: 'wordpress', stack: 'wordpress', framework: 'wordpress' }
const STATIC = { deploymentMethod: 'static', stack: 'static', framework: 'static' }
const MENU = ['overview', 'hosting', 'deployments', 'github', 'pipelines', 'webhooks'].map((id) => ({ id }))

async function summaryOf(u: U): Promise<DeveloperToolsSummary> {
  const res = await me.GET(authed(u.token, '/api/auth/me'))
  expect(res.status).toBe(200)
  const body = await res.json()
  return body.user.developerTools
}
const menuOf = async (u: U) => visibleNavItems(MENU, await summaryOf(u)).map((i) => i.id)

let wpOnly: U
let mixed: U
let teamMember: U
let withData: U
let wpSite: string

beforeAll(async () => {
  wpOnly = await makeUser('ds-wp')
  wpSite = (await makeProject(wpOnly.id, WP)).id

  mixed = await makeUser('ds-mixed')
  await makeProject(mixed.id, WP)
  await makeProject(mixed.id, STATIC)

  // Only WordPress of their own, but a coded website shared through a team.
  teamMember = await makeUser('ds-team')
  await makeProject(teamMember.id, WP)
  const teamOwner = await makeUser('ds-team-owner')
  const team = await db.team.create({ data: { name: 'Coders', slug: uid('coders'), ownerId: teamOwner.id } })
  await db.teamMember.createMany({
    data: [
      { teamId: team.id, userId: teamOwner.id, role: 'owner' },
      { teamId: team.id, userId: teamMember.id, role: 'developer' },
    ],
  })
  await makeProject(teamOwner.id, { ...STATIC, teamId: team.id })

  // WordPress-only, but with a pipeline, a GitHub connection and a webhook.
  withData = await makeUser('ds-data')
  const dataSite = await makeProject(withData.id, WP)
  await db.pipeline.create({ data: { userId: withData.id, projectId: dataSite.id, name: 'Old pipeline', stages: '[]' } })
  await db.githubIntegration.create({ data: { userId: withData.id, githubId: '1', accessToken: 'x', username: 'octo' } })
  await db.webhook.create({ data: { userId: withData.id, name: 'Hook', url: 'https://example.test/hook', secret: 's', events: '[]' } })
})

describe('developer sections from /api/auth/me', () => {
  it('a WordPress-only customer gets none', async () => {
    expect(await summaryOf(wpOnly)).toEqual({ pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 0, analyticsEvents: 0 })
    expect(await menuOf(wpOnly)).toEqual(['overview', 'hosting'])
  })

  it('a mixed customer gets all four', async () => {
    expect((await summaryOf(mixed)).pipelineSites).toBe(1)
    expect(await menuOf(mixed)).toEqual(MENU.map((m) => m.id))
  })

  it('a coded website shared by a team counts', async () => {
    expect((await summaryOf(teamMember)).pipelineSites).toBe(1)
    expect(await menuOf(teamMember)).toEqual(MENU.map((m) => m.id))
  })

  it('existing pipeline, GitHub and webhook data stay visible; Deployments does not appear', async () => {
    const s = await summaryOf(withData)
    expect(s).toEqual({ pipelineSites: 0, pipelines: 1, githubConnections: 1, webhooks: 1, analyticsEvents: 0 })
    expect(await menuOf(withData)).toEqual(['overview', 'hosting', 'github', 'pipelines', 'webhooks'])
    expect(showsDeveloperSection('deployments', s)).toBe(false)
  })
})

describe('internal server names', () => {
  it('a customer gets a friendly label, not the server name or capacity', async () => {
    const owner = await makeUser('ds-host')
    const server = await db.server.create({
      data: { name: 'local', ip: '203.0.113.7', cpuCores: 8, ramGB: 32, storageGB: 500, bandwidthGB: 1000, region: 'local', sshHost: 'localhost' },
    })
    const site = await makeProject(owner.id, { ...WP, serverId: server.id })

    const list = await hosting.GET(authed(owner.token, '/api/hosting'))
    const listed = (await list.json()).projects.find((p: { id: string }) => p.id === site.id)
    expect(listed.server).toEqual({ id: server.id, region: 'local', label: 'Apsamo cloud' })

    const one = await hostingOne.GET(authed(owner.token, `/api/hosting/${site.id}`), params({ id: site.id }))
    const detail = (await one.json()).project.server
    expect(detail.label).toBe('Apsamo cloud')
    for (const k of ['name', 'ip', 'cpuCores', 'ramGB', 'storageGB', 'sshHost']) expect(detail[k]).toBeUndefined()
    expect(JSON.stringify(detail)).not.toContain('localhost')
  })

  it('the list says when each site last backed up successfully', async () => {
    const list = await hosting.GET(authed(wpOnly.token, '/api/hosting'))
    const before = (await list.json()).projects.find((p: { id: string }) => p.id === wpSite)
    expect(before.lastBackupAt).toBeNull()
    const at = new Date(Date.now() - DAY)
    await db.websiteBackup.create({ data: { projectId: wpSite, filename: `${uid('b')}.tar.gz`, status: 'failed', createdAt: new Date() } })
    await db.websiteBackup.create({ data: { projectId: wpSite, filename: `${uid('b')}.tar.gz`, status: 'completed', createdAt: at } })
    const again = await hosting.GET(authed(wpOnly.token, '/api/hosting'))
    const after = (await again.json()).projects.find((p: { id: string }) => p.id === wpSite)
    expect(after.lastBackupAt).toBe(at.toISOString())
  })
})

describe('WordPress cron template', () => {
  it('is created by the cron API as it is', async () => {
    const plan = await makePlan({ projects: 3 })
    await db.subscription.create({
      data: { userId: wpOnly.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY) },
    })
    const res = await cron.POST(
      authed(wpOnly.token, `/api/hosting/${wpSite}/cron`, { method: 'POST', body: JSON.stringify(WORDPRESS_CRON_TEMPLATE) }),
      params({ id: wpSite })
    )
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(201)
    expect(body.job).toMatchObject({
      expression: WORDPRESS_CRON_TEMPLATE.expression,
      command: WORDPRESS_CRON_TEMPLATE.command,
      description: WORDPRESS_CRON_TEMPLATE.description,
      enabled: true,
    })
  })
})
