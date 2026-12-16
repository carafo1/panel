/**
 * Advanced → PHP through the real route handlers (demo mode: no server, so
 * files go to the in-memory demo tree the file manager also shows):
 *
 *   - PHP settings: read, save, plan-bound refusals, version change with the
 *     way back, audit, permissions, other installSettings keys kept
 *   - password-protected folders: add / list / change password / remove, the
 *     WordPress confirmations, files written and cleaned up, isolation
 *   - PHP error log: read, search, download, isolation
 *   - sign-in answers carry the developer-section counts
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import * as php from '@/app/api/hosting/[id]/php/route'
import * as folders from '@/app/api/hosting/[id]/php/protected-folders/route'
import * as folderOne from '@/app/api/hosting/[id]/php/protected-folders/[protectionId]/route'
import * as errorLog from '@/app/api/hosting/[id]/php/error-log/route'
import * as login from '@/app/api/auth/login/route'
import { demoRead, demoStat } from '@/lib/vps/demo-files'
import { BLOCK_BEGIN } from '@/lib/folder-protection'
import { htpasswdVerify } from '@/lib/htpasswd'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
const WP = { deploymentMethod: 'wordpress', stack: 'wordpress', framework: 'wordpress', runtimeVersion: '8.2', resourceRamMB: 1024 }
const VALID = { version: '8.2', uploadMaxMB: 64, memoryLimitMB: 384, maxExecutionTime: 120, maxInputVars: 6000 }

let owner: U
let viewer: U
let developer: U
let stranger: U
let site: string
let otherSite: string
let staticSite: string
let laravelSite: string

const put = (u: U | null, id: string, body: unknown) =>
  php.PUT(authed(u?.token ?? null, `/api/hosting/${id}/php`, { method: 'PUT', body: JSON.stringify(body) }), params({ id }))
const getPhp = (u: U | null, id: string) => php.GET(authed(u?.token ?? null, `/api/hosting/${id}/php`), params({ id }))
const protect = (u: U | null, id: string, body: unknown) =>
  folders.POST(
    authed(u?.token ?? null, `/api/hosting/${id}/php/protected-folders`, { method: 'POST', body: JSON.stringify(body) }),
    params({ id })
  )
const listFolders = (u: U | null, id: string) =>
  folders.GET(authed(u?.token ?? null, `/api/hosting/${id}/php/protected-folders`), params({ id }))
const unprotect = (u: U | null, id: string, protectionId: string) =>
  folderOne.DELETE(
    authed(u?.token ?? null, `/api/hosting/${id}/php/protected-folders/${protectionId}`, { method: 'DELETE' }),
    params({ id, protectionId })
  )
const readLog = (u: U | null, id: string, qs = '') =>
  errorLog.GET(authed(u?.token ?? null, `/api/hosting/${id}/php/error-log${qs}`), params({ id }))
const text = (projectId: string, rel: string) => demoRead(projectId, rel)?.toString('utf8') ?? ''

beforeAll(async () => {
  owner = await makeUser('php-owner')
  viewer = await makeUser('php-viewer')
  developer = await makeUser('php-dev')
  stranger = await makeUser('php-stranger')
  const team = await db.team.create({ data: { name: 'PHP team', slug: uid('phpteam'), ownerId: owner.id } })
  await db.teamMember.createMany({
    data: [
      { teamId: team.id, userId: owner.id, role: 'owner' },
      { teamId: team.id, userId: viewer.id, role: 'viewer' },
      { teamId: team.id, userId: developer.id, role: 'developer' },
    ],
  })
  site = (
    await makeProject(owner.id, {
      ...WP,
      teamId: team.id,
      installSettings: JSON.stringify({ gitTokenEnc: 'keep-me' }),
    })
  ).id
  otherSite = (await makeProject(stranger.id, WP)).id
  staticSite = (await makeProject(owner.id, { deploymentMethod: 'static', stack: 'static', framework: 'static' })).id
  laravelSite = (await makeProject(owner.id, { deploymentMethod: 'laravel', stack: 'php', framework: 'laravel', runtimeVersion: '8.2' })).id
})

describe('PHP settings', () => {
  it('needs a session, and is invisible to other customers', async () => {
    expect((await getPhp(null, site)).status).toBe(401)
    expect((await getPhp(stranger, site)).status).toBe(404)
    expect((await put(stranger, site, VALID)).status).toBe(404)
  })

  it('shows the running version, the defaults and the plan limits', async () => {
    const res = await getPhp(owner, site)
    expect(res.status).toBe(200)
    const { settings, canEdit, canApply } = await res.json()
    expect(settings.kind).toBe('wordpress')
    expect(settings.version).toEqual({ current: '8.2', previous: null, available: ['8.4', '8.3', '8.2'] })
    expect(settings.values).toEqual({ uploadMaxMB: 256, memoryLimitMB: 256, maxExecutionTime: 300, maxInputVars: 5000 })
    expect(settings.limits.memoryLimitMB.max).toBe(512)
    expect(settings.pending).toBe(false)
    expect(settings.appliesWith).toBe('apply-settings')
    expect(canEdit).toBe(true)
    expect(canApply).toBe(true)
  })

  it('a team viewer may read but not change them', async () => {
    const res = await getPhp(viewer, site)
    expect(res.status).toBe(200)
    expect((await res.json()).canEdit).toBe(false)
    const denied = await put(viewer, site, VALID)
    expect(denied.status).toBe(403)
  })

  it('refuses values outside the plan and versions the site cannot run, field by field', async () => {
    const res = await put(owner, site, { ...VALID, memoryLimitMB: 900, uploadMaxMB: 2048 })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.errors.map((e: { field: string }) => e.field).sort()).toEqual(['memoryLimitMB', 'uploadMaxMB'])
    const v = await put(owner, site, { ...VALID, version: '7.4' })
    expect(v.status).toBe(400)
    expect((await v.json()).errors[0].field).toBe('version')
    expect((await put(owner, site, 'nonsense')).status).toBe(400)
    // Nothing was stored.
    const row = await db.project.findUniqueOrThrow({ where: { id: site } })
    expect(row.runtimeVersion).toBe('8.2')
    expect(JSON.parse(row.installSettings!)).toEqual({ gitTokenEnc: 'keep-me' })
  })

  it('saves (developer role), keeps the old version as the way back, audits, and waits for Apply settings', async () => {
    const res = await put(developer, site, { ...VALID, version: '8.3' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.changed).toBe(true)
    expect(body.versionChanged).toBe(true)
    expect(body.message).toContain('apply settings')
    expect(body.settings.version).toEqual({ current: '8.3', previous: '8.2', available: ['8.4', '8.3', '8.2'] })
    expect(body.settings.values).toEqual({ uploadMaxMB: 64, memoryLimitMB: 384, maxExecutionTime: 120, maxInputVars: 6000 })
    expect(body.settings.postMaxMB).toBe(80)
    expect(body.settings.pending).toBe(true)

    const row = await db.project.findUniqueOrThrow({ where: { id: site } })
    expect(row.runtimeVersion).toBe('8.3')
    const stored = JSON.parse(row.installSettings!)
    expect(stored.gitTokenEnc).toBe('keep-me')
    expect(stored.php).toMatchObject({ uploadMaxMB: 64, memoryLimitMB: 384, previousVersion: '8.2' })

    const audit = await db.auditLog.findFirst({
      where: { resourceId: site, action: 'project.php.version_change' },
      orderBy: { createdAt: 'desc' },
    })
    expect(audit?.userId).toBe(developer.id)
    expect(audit?.metadata).toContain('"version":"8.3"')
  })

  it('an unchanged save changes nothing and writes no audit entry', async () => {
    const before = await db.auditLog.count({ where: { resourceId: site, action: { startsWith: 'project.php.' } } })
    const res = await put(owner, site, { ...VALID, version: '8.3' })
    expect(res.status).toBe(200)
    expect((await res.json()).changed).toBe(false)
    expect(await db.auditLog.count({ where: { resourceId: site, action: { startsWith: 'project.php.' } } })).toBe(before)
  })

  it('switching back is offered and works; after a run the settings are no longer pending', async () => {
    const back = await put(owner, site, { ...VALID, version: '8.2' })
    expect((await back.json()).settings.version).toMatchObject({ current: '8.2', previous: '8.3' })
    await db.project.update({ where: { id: site }, data: { lastDeployedAt: new Date(Date.now() + 1000) } })
    expect((await (await getPhp(owner, site)).json()).settings.pending).toBe(false)
  })

  it('a static site has none; a Laravel site applies them with a redeploy', async () => {
    expect((await getPhp(owner, staticSite)).status).toBe(409)
    const lv = await (await getPhp(owner, laravelSite)).json()
    expect(lv.settings.appliesWith).toBe('redeploy')
    expect(lv.settings.version.available).toEqual(['8.3', '8.2', '8.1', '8.0'])
    const saved = await put(owner, laravelSite, { version: '8.3', uploadMaxMB: 32, memoryLimitMB: 256, maxExecutionTime: 60, maxInputVars: 3000 })
    expect(saved.status).toBe(200)
    expect((await saved.json()).message).toContain('next deploy')
  })
})

describe('password-protected folders', () => {
  it('refuses bad input, missing folders and other customers', async () => {
    expect((await protect(null, site, { path: 'private', username: 'a', password: 'longenough' })).status).toBe(401)
    expect((await protect(stranger, site, { path: 'wp-content', username: 'a', password: 'longenough' })).status).toBe(404)
    expect((await protect(viewer, site, { path: 'wp-content/uploads/2026', username: 'a', password: 'longenough' })).status).toBe(403)
    const trav = await protect(owner, site, { path: '../other', username: 'alice', password: 'longenough' })
    expect(trav.status).toBe(400)
    expect((await trav.json()).code).toBe('INVALID_PATH')
    expect((await protect(owner, site, { path: 'private', username: 'a:b', password: 'longenough' })).status).toBe(400)
    expect((await protect(owner, site, { path: 'private', username: 'alice', password: 'short' })).status).toBe(400)
    const missing = await protect(owner, site, { path: 'does-not-exist', username: 'alice', password: 'longenough' })
    expect(missing.status).toBe(404)
    expect((await missing.json()).code).toBe('FOLDER_MISSING')
    expect(await db.folderProtection.count({ where: { projectId: site } })).toBe(0)
  })

  it('protects a folder: bcrypt password file outside public reach, .htaccess block, audit without the password', async () => {
    const res = await protect(developer, site, { path: '/wp-content/uploads/2026/', username: 'client', password: 'river-stone-77' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toMatchObject({ path: 'wp-content/uploads/2026', username: 'client', updated: false, live: true })
    expect(body.message).toContain('right away')

    const ht = text(site, 'site/wp-content/uploads/2026/.htaccess')
    expect(ht).toContain(BLOCK_BEGIN)
    expect(ht).toContain('AuthUserFile "/var/www/html/.apsamo-auth/.htpasswd-wp-content~uploads~2026"')
    expect(ht).not.toContain('admin-ajax')
    expect(text(site, 'site/.apsamo-auth/.htaccess')).toContain('Require all denied')
    const pw = text(site, 'site/.apsamo-auth/.htpasswd-wp-content~uploads~2026').trim()
    const [user, hash] = pw.split(':')
    expect(user).toBe('client')
    expect(hash.startsWith('$2y$')).toBe(true)
    expect(await htpasswdVerify('river-stone-77', hash)).toBe(true)

    const audit = await db.auditLog.findFirst({ where: { resourceId: site, action: 'project.folder_protection.add' } })
    expect(audit?.metadata).toContain('client')
    expect(audit?.metadata).not.toContain('river-stone-77')
  })

  it('lists folders and usernames, never a hash', async () => {
    const res = await listFolders(viewer, site)
    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(raw).not.toContain('$2y$')
    expect(raw).not.toContain('passwordHash')
    const body = JSON.parse(raw)
    expect(body.support).toEqual({ supported: true, live: true })
    expect(body.canEdit).toBe(false)
    expect(body.folders).toHaveLength(1)
    expect(body.folders[0].users.map((u: { username: string }) => u.username)).toEqual(['client'])
  })

  it('the same user again changes the password', async () => {
    const res = await protect(owner, site, { path: 'wp-content/uploads/2026', username: 'client', password: 'new-river-stone' })
    expect(res.status).toBe(200)
    expect((await res.json()).updated).toBe(true)
    const hash = text(site, 'site/.apsamo-auth/.htpasswd-wp-content~uploads~2026').trim().split(':')[1]
    expect(await htpasswdVerify('new-river-stone', hash)).toBe(true)
    expect(await db.folderProtection.count({ where: { projectId: site } })).toBe(1)
  })

  it('wp-admin and the whole site need a confirmed warning; admin-ajax.php stays open; WordPress rules are kept', async () => {
    const first = await protect(owner, site, { path: 'wp-admin', username: 'boss', password: 'river-stone-77' })
    expect(first.status).toBe(409)
    const why = await first.json()
    expect(why.code).toBe('CONFIRM_REQUIRED')
    expect(why.warning).toContain('admin-ajax.php')
    expect(demoStat(site, 'site/wp-admin/.htaccess')).toBeNull()

    const ok = await protect(owner, site, { path: 'wp-admin', username: 'boss', password: 'river-stone-77', acknowledgeWarning: true })
    expect(ok.status).toBe(201)
    expect(text(site, 'site/wp-admin/.htaccess')).toContain('<Files "admin-ajax.php">')

    const wpRules = text(site, 'site/.htaccess')
    expect(wpRules).toContain('# BEGIN WordPress')
    const root = await protect(owner, site, { path: '/', username: 'boss', password: 'river-stone-77', acknowledgeWarning: true })
    expect(root.status).toBe(201)
    const merged = text(site, 'site/.htaccess')
    expect(merged.startsWith(BLOCK_BEGIN)).toBe(true)
    expect(merged).toContain(wpRules)

    const list = await (await listFolders(owner, site)).json()
    const rootFolder = list.folders.find((f: { path: string }) => f.path === '')
    const rootRes = await unprotect(owner, site, rootFolder.users[0].id)
    expect(rootRes.status).toBe(200)
    expect(text(site, 'site/.htaccess')).toBe(wpRules)
    expect(demoStat(site, 'site/.apsamo-auth/.htpasswd~')).toBeNull()
  })

  it('removal is scoped to the website and cleans up after the last user', async () => {
    const list = await (await listFolders(owner, site)).json()
    const admin = list.folders.find((f: { path: string }) => f.path === 'wp-admin')
    const id = admin.users[0].id
    // Another customer, or this id under another website: not found, nothing removed.
    expect((await unprotect(stranger, site, id)).status).toBe(404)
    expect((await unprotect(stranger, otherSite, id)).status).toBe(404)
    expect((await unprotect(viewer, site, id)).status).toBe(403)
    expect(await db.folderProtection.count({ where: { id } })).toBe(1)

    const res = await unprotect(owner, site, id)
    expect(res.status).toBe(200)
    expect((await res.json()).message).toContain('no longer password-protected')
    expect(demoStat(site, 'site/wp-admin/.htaccess')).toBeNull()
    expect(demoStat(site, 'site/.apsamo-auth/.htpasswd-wp-admin')).toBeNull()
    expect(await db.auditLog.count({ where: { resourceId: site, action: 'project.folder_protection.remove' } })).toBe(2)
  })

  it('is not offered where Apache does not read .htaccess (Laravel), nor on non-PHP sites', async () => {
    const lv = await (await listFolders(owner, laravelSite)).json()
    expect(lv.support.supported).toBe(false)
    const res = await protect(owner, laravelSite, { path: 'public', username: 'alice', password: 'longenough' })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('UNSUPPORTED')
    expect((await protect(owner, staticSite, { path: 'x', username: 'alice', password: 'longenough' })).status).toBe(409)
  })
})

describe('PHP error log', () => {
  it('reads this website’s log (demo sample), searches it and downloads it', async () => {
    expect((await readLog(null, site)).status).toBe(401)
    expect((await readLog(stranger, site)).status).toBe(404)
    expect((await readLog(owner, staticSite)).status).toBe(409)

    const res = await readLog(viewer, site, '?lines=3')
    expect(res.status).toBe(200)
    const log = await res.json()
    expect(log.source).toBe('demo')
    expect(log.lines).toHaveLength(3)
    expect(log.matched).toBeGreaterThan(3)

    const fatal = await (await readLog(owner, site, '?q=fatal%20error')).json()
    expect(fatal.lines.length).toBeGreaterThan(0)
    for (const l of fatal.lines) expect(l.toLowerCase()).toContain('fatal error')

    const dl = await readLog(owner, site, '?download=1')
    expect(dl.status).toBe(200)
    expect(dl.headers.get('Content-Type')).toContain('text/plain')
    expect(dl.headers.get('Content-Disposition')).toMatch(/^attachment; filename="php-errors-site-[\w.-]+\.log"$/)
    expect(await dl.text()).toContain('PHP Fatal error')
  })
})

describe('sign-in answers carry the developer-section counts', () => {
  it('so a WordPress-only customer’s menu is right from the first render', async () => {
    const u = await makeUser('php-signin')
    await db.user.update({ where: { id: u.id }, data: { password: await hashPassword('river-stone-7') } })
    await makeProject(u.id, WP)
    const res = await login.POST(
      authed(null, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email: u.email, password: 'river-stone-7' }) })
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.user.developerTools).toEqual({ pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 0, analyticsEvents: 0 })
  })

  it('staff get null (everything shows), as /api/auth/me answers', async () => {
    const admin = await makeUser('php-signin-admin', 'super_admin')
    await db.user.update({ where: { id: admin.id }, data: { password: await hashPassword('river-stone-7') } })
    const res = await login.POST(
      authed(null, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email: admin.email, password: 'river-stone-7' }) })
    )
    expect(res.status).toBe(200)
    expect((await res.json()).user.developerTools).toBeNull()
  })
})
