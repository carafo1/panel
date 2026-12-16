/**
 * Automatic WordPress updates, end to end against the scenario database.
 *
 * The WordPress sites run in demo mode (a server without SSH: the in-memory
 * WordPress model of lib/vps/wordpress, simulated backup and restore). Where a
 * test needs a failure — an unhealthy site, a failed restore — the matching
 * step is injected; everything else is the real code path, including the
 * backup rows, the run rows, the pause and the audit log.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as autoRoute from '@/app/api/hosting/[id]/wordpress/auto-updates/route'
import * as teamProjects from '@/app/api/teams/[teamId]/projects/route'
import {
  manualRunPromise,
  runAutoUpdateForSite,
  runWordPressAutoUpdates,
  type AutoUpdateDeps,
  type OwnerNotice,
} from '@/lib/wp-auto-update'
import { checkHealth as demoHealth, type HealthCheck } from '@/lib/vps/wordpress-updates'
import { demoState } from '@/lib/vps/wordpress'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let owner: U
let dev: U
let viewer: U
let outsider: U
let serverId: string

const wpFields = () => ({
  deploymentMethod: 'wordpress',
  stack: 'wordpress',
  framework: 'wordpress',
  environment: 'production',
  deployPath: `/opt/deployhub/projects/${uid('wp')}`,
  containerName: `deployhub-${uid('wp')}`,
  customDomain: `${uid('shop')}.example.com`,
})

async function wpSite(extra: Record<string, unknown> = {}, settings: Record<string, unknown> | null = { enabled: true }) {
  const p = await makeProject(owner.id, { ...wpFields(), serverId, ...extra })
  if (settings) await db.wpAutoUpdateSetting.create({ data: { projectId: p.id, ...settings } })
  return p
}

/** Captures owner notices (email + in-app) instead of sending them. */
function recorder(over: AutoUpdateDeps = {}) {
  const notices: OwnerNotice[] = []
  const calls = { apply: 0, backup: 0, restore: [] as string[], alerts: [] as string[] }
  const deps: AutoUpdateDeps = {
    sleep: async () => {},
    notifyOwner: async (n) => {
      notices.push(n)
    },
    alertAdmins: async (t) => {
      calls.alerts.push(t)
    },
    ...over,
  }
  // Count calls while keeping the real (demo) behaviour unless overridden.
  const realApply = deps.applyUpdates
  deps.applyUpdates = async (site, demo, plan) => {
    calls.apply++
    if (realApply) return realApply(site, demo, plan)
    const { applyUpdates } = await import('@/lib/vps/wordpress-updates')
    return applyUpdates(site, demo, plan)
  }
  const realBackup = deps.createBackup
  deps.createBackup = async (id, o) => {
    calls.backup++
    if (realBackup) return realBackup(id, o)
    const { createBackup } = await import('@/lib/vps/backups')
    return createBackup(id, o)
  }
  const realRestore = deps.restoreBackup
  deps.restoreBackup = async (id, backupId) => {
    calls.restore.push(backupId)
    if (realRestore) return realRestore(id, backupId)
    const { restoreBackup } = await import('@/lib/vps/backups')
    return restoreBackup(id, backupId)
  }
  return { deps, notices, calls }
}

const healthy: HealthCheck[] = [
  { path: '/', status: 200, markers: [] },
  { path: '/wp-login.php', status: 200, markers: [] },
]
const broken: HealthCheck[] = [
  { path: '/', status: 500, markers: ['There has been a critical error on this website'] },
  { path: '/wp-login.php', status: 200, markers: [] },
]

/** Healthy until the updates were applied, then broken. */
function breaksAfterUpdate(): Pick<AutoUpdateDeps, 'checkHealth' | 'applyUpdates'> & { applied: () => boolean } {
  let applied = false
  return {
    applied: () => applied,
    applyUpdates: async (site, demo, plan) => {
      applied = true
      const { applyUpdates } = await import('@/lib/vps/wordpress-updates')
      return applyUpdates(site, demo, plan)
    },
    checkHealth: async () => (applied ? broken : healthy),
  }
}

/** A local time today (the scheduler works in server-local time). */
const at = (h: number, m = 0) => {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  return d
}

beforeAll(async () => {
  owner = await makeUser('wpau-owner')
  dev = await makeUser('wpau-dev')
  viewer = await makeUser('wpau-viewer')
  outsider = await makeUser('wpau-out')
  // No SSH host: a demo server outside production.
  serverId = (await db.server.create({ data: { name: uid('srv'), ip: '203.0.113.20', cpuCores: 2, ramGB: 4, storageGB: 40, bandwidthGB: 100 } })).id
})

describe('a run', () => {
  it('backs up, installs minor core + plugin updates, checks the site and records from → to', async () => {
    const site = await wpSite()
    const { deps, notices, calls } = recorder()
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('updated')
    // The demo plugin with an update; the demo core offer (6.6 → 6.7) is MAJOR and left alone; themes are off by default.
    expect(r.changes).toEqual([{ kind: 'plugin', name: 'akismet', title: 'Akismet Anti-spam', from: '5.3.3', to: '5.3.5' }])
    expect(demoState(site.id).coreVersion).toBe('6.6.2')
    expect(demoState(site.id).themes.find((t) => t.name === 'twentytwentythree')!.version).toBe('1.4')
    expect(calls.backup).toBe(1)
    expect(calls.restore).toEqual([])

    const run = await db.wpAutoUpdateRun.findUniqueOrThrow({ where: { id: r.runId! } })
    expect(run).toMatchObject({ status: 'updated', trigger: 'scheduled', restored: null })
    expect(run.finishedAt).not.toBeNull()
    const backup = await db.websiteBackup.findUniqueOrThrow({ where: { id: run.backupId! } })
    expect(backup).toMatchObject({ projectId: site.id, status: 'completed', type: 'scheduled' })

    // Email/in-app summary: once, because something was updated.
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ ownerId: owner.id, outcome: 'updated', restored: null, siteUrl: `https://${site.customDomain}` })

    // WordPress activity on the dashboard reads this audit row.
    const audit = await db.auditLog.findFirst({ where: { resourceId: site.id, action: 'project.wordpress.auto_update' } })
    expect(audit).toMatchObject({ userId: owner.id, status: 'success' })
    expect(JSON.parse(audit!.metadata)).toMatchObject({ automatic: true, runId: r.runId })
  })

  it('does nothing (no backup, no email) when everything is up to date', async () => {
    const site = await wpSite({}, { enabled: true, plugins: 'none', core: true })
    const { deps, notices, calls } = recorder()
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('no_updates')
    expect(calls.backup).toBe(0)
    expect(calls.apply).toBe(0)
    expect(notices).toHaveLength(0)
    expect(await db.auditLog.count({ where: { resourceId: site.id } })).toBe(0)
  })

  it('updates only the chosen plugins, and themes when asked', async () => {
    const site = await wpSite({}, { enabled: true, plugins: 'selected', pluginList: JSON.stringify(['contact-form-7']), themes: true })
    const { deps } = recorder()
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('updated')
    expect(r.changes).toEqual([{ kind: 'theme', name: 'twentytwentythree', title: 'Twenty Twenty-Three', from: '1.4', to: '1.5' }])
    expect(demoState(site.id).plugins.find((p) => p.name === 'akismet')!.version).toBe('5.3.3')
  })

  it('uses tonight’s completed backup instead of taking another', async () => {
    const site = await wpSite()
    const nightly = await db.websiteBackup.create({ data: { projectId: site.id, filename: `${uid('b')}.tar.gz`, status: 'completed', type: 'scheduled' } })
    const { deps, calls } = recorder()
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', backupId: nightly.id, deps })
    expect(r.status).toBe('updated')
    expect(calls.backup).toBe(0)
    expect((await db.wpAutoUpdateRun.findUniqueOrThrow({ where: { id: r.runId! } })).backupId).toBe(nightly.id)
  })

  it('restores the pre-update backup when the health check fails, marks the run failed and pauses', async () => {
    const site = await wpSite()
    const b = breaksAfterUpdate()
    const { deps, notices, calls } = recorder({ checkHealth: b.checkHealth, applyUpdates: b.applyUpdates })
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(b.applied()).toBe(true)
    expect(r.status).toBe('failed')
    const run = await db.wpAutoUpdateRun.findUniqueOrThrow({ where: { id: r.runId! } })
    expect(run.restored).toBe(true)
    expect(calls.restore).toEqual([run.backupId!])
    expect(run.message).toContain('the home page shows a PHP error')
    expect(run.message).toContain('was restored')
    expect(JSON.parse(run.health!)).toEqual(broken)
    expect(JSON.parse(run.changes)).toEqual([{ kind: 'plugin', name: 'akismet', title: 'Akismet Anti-spam', from: '5.3.3', to: '5.3.5' }])

    const settings = await db.wpAutoUpdateSetting.findUniqueOrThrow({ where: { projectId: site.id } })
    expect(settings.pausedAt).not.toBeNull()
    expect(settings.pausedReason).toContain('Updates were undone')

    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ outcome: 'failed', restored: true, paused: true })
    expect(calls.alerts).toEqual([])
    expect(await db.auditLog.findFirst({ where: { resourceId: site.id, action: 'project.wordpress.auto_update' } })).toMatchObject({ status: 'failure' })

    // Paused: the next run does nothing until the owner turns it back on.
    const again = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(again.status).toBe('refused')
  })

  it('alerts the operators when the restore itself fails', async () => {
    const site = await wpSite()
    const b = breaksAfterUpdate()
    const { deps, notices, calls } = recorder({
      checkHealth: b.checkHealth,
      applyUpdates: b.applyUpdates,
      restoreBackup: async () => ({ ok: false, message: 'tar extract failed' }),
    })
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('failed')
    expect((await db.wpAutoUpdateRun.findUniqueOrThrow({ where: { id: r.runId! } })).restored).toBe(false)
    expect(calls.alerts).toEqual(['WordPress auto-update: restore failed'])
    expect(notices[0]).toMatchObject({ outcome: 'failed', restored: false })
    // Not paused: nothing was undone, an operator looks at it.
    expect((await db.wpAutoUpdateSetting.findUniqueOrThrow({ where: { projectId: site.id } })).pausedAt).toBeNull()
  })

  it('skips (no backup, no update, no email) a site that is already unhealthy', async () => {
    const site = await wpSite()
    const { deps, notices, calls } = recorder({ checkHealth: async () => broken })
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('skipped')
    expect(r.message).toContain('not answering normally before updating')
    expect(calls.backup).toBe(0)
    expect(calls.apply).toBe(0)
    expect(notices).toHaveLength(0)
  })

  it('never updates when the backup before updating fails', async () => {
    const site = await wpSite()
    const { deps, notices, calls } = recorder({
      createBackup: async () => ({ id: '', filename: '', sizeBytes: 0, status: 'failed', message: 'not enough disk space' }),
    })
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('skipped')
    expect(r.message).toContain('not enough disk space')
    expect(calls.apply).toBe(0)
    expect(notices).toHaveLength(0)
  })

  it('emails a failure when the updates did not install (site still healthy, nothing restored)', async () => {
    const site = await wpSite()
    const { deps, notices, calls } = recorder({
      applyUpdates: async () => ({ ok: false, error: 'Error: Download failed.', output: '' }),
      checkHealth: demoHealth,
    })
    const r = await runAutoUpdateForSite(site.id, { trigger: 'scheduled', deps })
    expect(r.status).toBe('failed')
    expect(r.message).toContain('Download failed')
    expect(calls.restore).toEqual([])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ outcome: 'failed', restored: null })
  })

  it('skips suspended and stopped sites and sites with updates off', async () => {
    const { deps, calls } = recorder()
    for (const extra of [{ status: 'suspended' }, { status: 'stopped' }]) {
      const s = await wpSite(extra)
      expect((await runAutoUpdateForSite(s.id, { trigger: 'scheduled', deps })).status).toBe('refused')
    }
    const off = await wpSite({}, { enabled: false })
    expect((await runAutoUpdateForSite(off.id, { trigger: 'scheduled', deps })).status).toBe('refused')
    const none = await wpSite({}, null)
    expect((await runAutoUpdateForSite(none.id, { trigger: 'scheduled', deps })).status).toBe('refused')
    expect(calls.backup + calls.apply).toBe(0)
  })
})

describe('the nightly sweep', () => {
  it('runs after a completed nightly backup, skips after a failed one, and waits otherwise', async () => {
    const ready = await wpSite()
    const failed = await wpSite()
    const retrying = await wpSite()
    await db.websiteBackup.create({ data: { projectId: ready.id, filename: `${uid('b')}.tar.gz`, status: 'completed', type: 'scheduled', createdAt: at(2, 40) } })
    for (const h of [2, 3]) {
      await db.websiteBackup.create({ data: { projectId: failed.id, filename: `${uid('f')}.tar.gz`, status: 'failed', type: 'scheduled', createdAt: at(h, 10) } })
    }
    await db.websiteBackup.create({ data: { projectId: retrying.id, filename: `${uid('r')}.tar.gz`, status: 'failed', type: 'scheduled', createdAt: at(3, 50) } })

    const { deps, notices, calls } = recorder({ now: () => at(4, 30) })
    const s = await runWordPressAutoUpdates({ deps, maxPerRun: 50 })

    expect(s.started).toContainEqual({ projectId: ready.id, status: 'updated' })
    expect(s.skipped).toContainEqual({ projectId: failed.id, reason: 'backup_failed' })
    expect(s.waiting).toContainEqual({ projectId: retrying.id, reason: 'backup_retry_pending' })
    // The failed-backup site: a skipped run row, nothing applied, no email.
    const skippedRun = await db.wpAutoUpdateRun.findFirstOrThrow({ where: { projectId: failed.id } })
    expect(skippedRun).toMatchObject({ status: 'skipped', trigger: 'scheduled' })
    expect(skippedRun.message).toContain("Tonight's backup failed")
    expect(demoState(failed.id).plugins.find((p) => p.name === 'akismet')!.version).toBe('5.3.3')
    expect(notices.map((n) => n.projectId)).not.toContain(failed.id)
    // The ready site used its nightly backup, no second one.
    const run = await db.wpAutoUpdateRun.findFirstOrThrow({ where: { projectId: ready.id } })
    expect((await db.websiteBackup.findUniqueOrThrow({ where: { id: run.backupId! } })).createdAt.getTime()).toBe(at(2, 40).getTime())
    expect(calls.apply).toBeGreaterThanOrEqual(1)

    // Once a night: a second pass leaves both alone.
    const again = await runWordPressAutoUpdates({ deps, maxPerRun: 50 })
    expect(again.started.map((x) => x.projectId)).not.toContain(ready.id)
    expect(again.waiting).toContainEqual({ projectId: ready.id, reason: 'done_tonight' })
    expect(again.waiting).toContainEqual({ projectId: failed.id, reason: 'done_tonight' })
  })

  it('does nothing outside the window', async () => {
    const { deps, calls } = recorder({ now: () => at(13, 0) })
    expect(await runWordPressAutoUpdates({ deps })).toEqual({ eligible: 0, started: [], skipped: [], waiting: [] })
    expect(calls.apply).toBe(0)
  })

  it('takes its own backup when the nightly one never ran', async () => {
    const site = await wpSite()
    const { deps, calls } = recorder({ now: () => at(5, 15) })
    const s = await runWordPressAutoUpdates({ deps, maxPerRun: 50 })
    expect(s.started).toContainEqual({ projectId: site.id, status: 'updated' })
    expect(calls.backup).toBeGreaterThanOrEqual(1)
    const run = await db.wpAutoUpdateRun.findFirstOrThrow({ where: { projectId: site.id } })
    expect((await db.websiteBackup.findUniqueOrThrow({ where: { id: run.backupId! } })).type).toBe('scheduled')
  })
})

describe('API', () => {
  let site: string
  let teamId: string
  const get = (u: U | null, id = site) => autoRoute.GET(authed(u?.token ?? null, `/api/hosting/${id}/wordpress/auto-updates`), params({ id }))
  const put = (u: U | null, body: unknown, id = site) =>
    autoRoute.PUT(authed(u?.token ?? null, `/api/hosting/${id}/wordpress/auto-updates`, { method: 'PUT', body: JSON.stringify(body) }), params({ id }))
  const post = (u: U | null, body: unknown, id = site) =>
    autoRoute.POST(authed(u?.token ?? null, `/api/hosting/${id}/wordpress/auto-updates`, { method: 'POST', body: JSON.stringify(body) }), params({ id }))
  const on = { enabled: true, core: true, plugins: 'all', themes: false }

  beforeAll(async () => {
    site = (await wpSite({}, null)).id
    const team = await db.team.create({ data: { name: 'WP auto crew', slug: uid('wpauto'), ownerId: owner.id } })
    teamId = team.id
    await db.teamMember.createMany({
      data: [
        { teamId, userId: owner.id, role: 'owner' },
        { teamId, userId: dev.id, role: 'developer' },
        { teamId, userId: viewer.id, role: 'viewer' },
      ],
    })
    const r = await teamProjects.POST(
      authed(owner.token, `/api/teams/${teamId}/projects`, { method: 'POST', body: JSON.stringify({ projectId: site }) }),
      params({ teamId })
    )
    expect(r.status).toBeLessThan(300)
  })

  it('is off by default and readable with view access', async () => {
    const res = await get(viewer)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.settings).toEqual({ enabled: false, core: true, plugins: 'all', pluginList: [], themes: false })
    expect(body.paused).toBeNull()
    expect(body.runs).toEqual([])
    expect(body.schedule.note).toContain('after the site')
  })

  it('answers 401 without a session and 404 to an outsider', async () => {
    expect((await get(null)).status).toBe(401)
    expect((await put(null, on)).status).toBe(401)
    expect((await post(null, { action: 'run_now' })).status).toBe(401)
    expect((await get(outsider)).status).toBe(404)
    expect((await put(outsider, on)).status).toBe(404)
  })

  it('needs configure to change settings or run now (a viewer gets 403)', async () => {
    expect((await put(viewer, on)).status).toBe(403)
    expect((await post(viewer, { action: 'run_now' })).status).toBe(403)
    const res = await put(dev, on)
    expect(res.status).toBe(200)
    expect((await res.json()).settings.enabled).toBe(true)
    const audit = await db.auditLog.findFirst({ where: { resourceId: site, action: 'project.wordpress.auto_update_settings' } })
    expect(audit).toMatchObject({ userId: dev.id })
  })

  it('validates the settings on the server', async () => {
    for (const bad of [
      null,
      {},
      { ...on, enabled: 'yes' },
      { ...on, plugins: 'most' },
      { ...on, major: true },
      { ...on, plugins: 'selected', pluginList: [] },
      { ...on, plugins: 'selected', pluginList: ['$(reboot)'] },
    ]) {
      const res = await put(owner, bad)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBeTruthy()
    }
  })

  it('refuses a website that is not WordPress', async () => {
    const node = await makeProject(owner.id, { deploymentMethod: 'nodejs', framework: 'nextjs' })
    expect((await get(owner, node.id)).status).toBe(409)
    expect((await put(owner, on, node.id)).status).toBe(409)
  })

  it('runs now in the background and shows the run', async () => {
    expect((await post(owner, { action: 'nope' })).status).toBe(400)
    const res = await post(owner, { action: 'run_now' })
    expect(res.status).toBe(202)
    expect((await post(owner, { action: 'run_now' })).status).toBe(409) // already running
    const outcome = await manualRunPromise(site)!
    expect(outcome.status).toBe('updated')
    const body = await (await get(owner)).json()
    expect(body.runs[0]).toMatchObject({ trigger: 'manual', status: 'updated' })
    expect(body.runs[0].changes[0]).toMatchObject({ name: 'akismet', from: '5.3.3', to: '5.3.5' })
    // A manual run is audited as the person who started it.
    expect(await db.auditLog.findFirst({ where: { resourceId: site, action: 'project.wordpress.auto_update' } })).toMatchObject({ userId: owner.id, status: 'success' })
    expect(await db.websiteBackup.count({ where: { projectId: site, type: 'manual', note: 'Before WordPress updates' } })).toBe(1)
  })

  it('refuses run now while updates are off, and saving with updates on lifts a pause', async () => {
    await put(owner, { ...on, enabled: false })
    expect((await post(owner, { action: 'run_now' })).status).toBe(409)
    await db.wpAutoUpdateSetting.update({ where: { projectId: site }, data: { pausedAt: new Date(), pausedReason: 'Updates were undone.' } })
    expect((await (await get(owner)).json()).paused).toMatchObject({ reason: 'Updates were undone.' })
    const res = await put(owner, on)
    expect((await res.json()).paused).toBeNull()
  })
})
