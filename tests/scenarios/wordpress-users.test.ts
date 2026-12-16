/**
 * WordPress users through the API route, in demo mode (the projects have no
 * server; development only). Under test: the API contract, permissions,
 * every server-side refusal, audit rows without secrets and the single-use,
 * short-lived sign-in link. The WP-CLI scripts themselves are covered by
 * tests/unit/wordpress-users.test.ts.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as users from '@/app/api/hosting/[id]/wordpress/users/route'
import * as wp from '@/app/api/hosting/[id]/wordpress/route'
import * as teamProjects from '@/app/api/teams/[teamId]/projects/route'
import { consumeDemoSignInToken } from '@/lib/vps/wordpress-users'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let owner: U
let teamAdmin: U
let dev: U
let viewer: U
let outsider: U
let site: string
let noDomainSite: string
let stoppedSite: string

interface Row {
  id: number
  login: string
  email: string
  displayName: string
  roles: string[]
}

const list = (u: U | null, qs = '', id = site) =>
  users.GET(authed(u?.token ?? null, `/api/hosting/${id}/wordpress/users${qs}`), params({ id }))
const act = (u: U | null, body: unknown, id = site) =>
  users.POST(authed(u?.token ?? null, `/api/hosting/${id}/wordpress/users`, { method: 'POST', body: JSON.stringify(body) }), params({ id }))
const rows = async (qs = '') => ((await (await list(owner, qs)).json()) as { users: Row[] }).users
const byLogin = async (login: string) => (await rows(`?search=${encodeURIComponent(login)}`)).find((r) => r.login === login)!

/** Every secret a test saw; none may appear in any audit row. */
const secrets: string[] = []

beforeAll(async () => {
  owner = await makeUser('wpu-owner')
  teamAdmin = await makeUser('wpu-admin')
  dev = await makeUser('wpu-dev')
  viewer = await makeUser('wpu-viewer')
  outsider = await makeUser('wpu-outsider')
  const wpFields = { deploymentMethod: 'wordpress', stack: 'wordpress', framework: 'wordpress', wpAdminUser: 'siteadmin', wpAdminEmail: 'owner@example.com' }
  site = (await makeProject(owner.id, { ...wpFields, customDomain: `${uid('shop')}.example.com` })).id
  noDomainSite = (await makeProject(owner.id, wpFields)).id
  stoppedSite = (await makeProject(owner.id, { ...wpFields, status: 'stopped', customDomain: `${uid('off')}.example.com` })).id

  const team = await db.team.create({ data: { name: 'WP crew', slug: uid('wpcrew'), ownerId: owner.id } })
  await db.teamMember.createMany({
    data: [
      { teamId: team.id, userId: owner.id, role: 'owner' },
      { teamId: team.id, userId: teamAdmin.id, role: 'admin' },
      { teamId: team.id, userId: dev.id, role: 'developer' },
      { teamId: team.id, userId: viewer.id, role: 'viewer' },
    ],
  })
  const r = await teamProjects.POST(
    authed(owner.token, `/api/teams/${team.id}/projects`, { method: 'POST', body: JSON.stringify({ projectId: site }) }),
    params({ teamId: team.id })
  )
  expect(r.status).toBeLessThan(300)
})

describe('listing', () => {
  it('lists users with login, display name, email, roles and registered date, and the site roles', async () => {
    const res = await list(owner)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.demo).toBe(true)
    expect(body.total).toBe(4)
    expect(body.adminCount).toBe(1)
    expect(body.signInAvailable).toBe(true)
    const admin = body.users.find((u: Row) => u.login === 'siteadmin')
    expect(admin).toMatchObject({ id: 1, email: 'owner@example.com', roles: ['administrator'] })
    expect(admin.registered).toMatch(/^\d{4}-\d\d-\d\d/)
    expect(body.roles.map((r: { role: string }) => r.role)).toEqual(['administrator', 'editor', 'author', 'contributor', 'subscriber'])
  })

  it('the WordPress overview stays light: users are not in it', async () => {
    const body = await (await wp.GET(authed(owner.token, `/api/hosting/${site}/wordpress`), params({ id: site }))).json()
    expect(body.users).toBeUndefined()
  })

  it('WooCommerce roles appear once WooCommerce is installed', async () => {
    const r = await wp.POST(authed(owner.token, `/api/hosting/${site}/wordpress`, { method: 'POST', body: JSON.stringify({ action: 'plugin_install', slug: 'woocommerce' }) }), params({ id: site }))
    expect(r.status).toBe(200)
    const roles = (await (await list(owner)).json()).roles.map((x: { role: string }) => x.role)
    expect(roles).toContain('shop_manager')
    expect(roles).toContain('customer')
  })

  it('filters by role and search, and pages', async () => {
    expect((await rows('?role=editor')).map((r) => r.login)).toEqual(['maria.editor'])
    expect((await rows('?search=LEE@example')).map((r) => r.login)).toEqual(['newsletter-fan'])
    for (let i = 0; i < 8; i++) {
      const r = await act(owner, { action: 'user_create', login: `cust${i}`, email: `cust${i}@example.com`, role: 'customer' })
      expect(r.status).toBe(200)
      secrets.push((await r.json()).password)
    }
    const p1 = await (await list(owner, '?perPage=10&page=1')).json()
    const p2 = await (await list(owner, '?perPage=10&page=2')).json()
    expect(p1.total).toBe(12)
    expect(p1.pages).toBe(2)
    expect(p1.users).toHaveLength(10)
    expect(p2.users).toHaveLength(2)
    expect((await (await list(owner, '?role=customer')).json()).total).toBe(8)
  })

  it('refuses malformed filters', async () => {
    expect((await list(owner, '?role=' + encodeURIComponent('x; id'))).status).toBe(400)
    expect((await list(owner, '?search=' + encodeURIComponent('a*'))).status).toBe(400)
  })
})

describe('adding users', () => {
  it('generates a password and returns it once', async () => {
    const res = await act(owner, { action: 'user_create', login: 'jane', email: 'jane@example.com', role: 'editor', displayName: 'Jane Doe' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.password).toMatch(/^[A-Za-z0-9_-]{24}$/)
    expect(body.user.login).toBe('jane')
    secrets.push(body.password)
    expect(await byLogin('jane')).toMatchObject({ displayName: 'Jane Doe', roles: ['editor'], email: 'jane@example.com' })
  })

  it('a typed password is never sent back', async () => {
    const typed = 'Typed-Secret-Password-42'
    secrets.push(typed)
    const res = await act(owner, { action: 'user_create', login: 'tom', email: 'tom@example.com', role: 'author', password: typed, sendEmail: true })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(typed)
    expect(JSON.parse(text).password).toBeUndefined()
  })

  it('refuses bad input before touching WordPress', async () => {
    const base = { action: 'user_create', login: 'ok-user', email: 'ok@example.com', role: 'editor' }
    for (const bad of [
      { login: '-rf' },
      { login: 'a b' },
      { login: '$(id)' },
      { email: 'not-an-email' },
      { email: '-x@example.com' },
      { role: 'superhero' }, // not in wp role list
      { role: 'Editor; id' },
      { password: 'short' },
      { password: 'has "quotes" in it 123' },
      { displayName: '<b>x</b>' },
    ]) {
      const res = await act(owner, { ...base, ...bad })
      expect(res.status).toBe(400)
    }
    expect((await act(owner, { action: 'user_nuke' })).status).toBe(400)
  })

  it('refuses a username that already exists', async () => {
    const res = await act(owner, { action: 'user_create', login: 'jane', email: 'other@example.com', role: 'editor' })
    expect(res.status).toBe(422)
    expect((await res.json()).error).toMatch(/already exists/)
  })
})

describe('roles', () => {
  it('changes a role', async () => {
    const jane = await byLogin('jane')
    const res = await act(owner, { action: 'user_set_role', userId: jane.id, role: 'shop_manager' })
    expect(res.status).toBe(200)
    expect((await byLogin('jane')).roles).toEqual(['shop_manager'])
  })

  it('the last administrator cannot be demoted', async () => {
    const res = await act(owner, { action: 'user_set_role', userId: 1, role: 'editor' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/only administrator/)
    expect((await byLogin('siteadmin')).roles).toEqual(['administrator'])
  })

  it('refuses unknown roles and non-numeric ids', async () => {
    expect((await act(owner, { action: 'user_set_role', userId: 2, role: 'overlord' })).status).toBe(400)
    expect((await act(owner, { action: 'user_set_role', userId: '2; rm -rf /', role: 'editor' })).status).toBe(400)
    expect((await act(owner, { action: 'user_set_role', userId: 9999, role: 'editor' })).status).toBe(404)
  })
})

describe('passwords', () => {
  it('generates one for a user, shown once', async () => {
    const res = await act(owner, { action: 'user_set_password', userId: 2 })
    expect(res.status).toBe(200)
    const { password } = await res.json()
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/)
    secrets.push(password)
  })

  it('sets a typed one without echoing it; the site admin password is kept encrypted', async () => {
    const typed = 'Another-Typed-Secret-99'
    secrets.push(typed)
    const res = await act(owner, { action: 'user_set_password', userId: 1, password: typed })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain(typed)
    const row = await db.project.findUnique({ where: { id: site }, select: { wpAdminPassword: true } })
    expect(row!.wpAdminPassword).toBeTruthy()
    expect(row!.wpAdminPassword).not.toContain(typed)
    expect((await act(owner, { action: 'user_set_password', userId: 1, password: 'tooshort' })).status).toBe(400)
  })
})

describe('name and email', () => {
  it('changes the only administrator\'s email and name, and keeps the panel\'s copy in step', async () => {
    const res = await act(owner, { action: 'user_update', userId: 1, email: 'owner-new@example.test', displayName: 'Site Owner' })
    expect(res.status).toBe(200)
    const users = await (await list(owner)).json()
    const admin = users.users.find((u: { id: number }) => u.id === 1)
    expect(admin).toMatchObject({ email: 'owner-new@example.test', displayName: 'Site Owner' })
    const row = await db.project.findUnique({ where: { id: site }, select: { wpAdminEmail: true, wpAdminUser: true } })
    if (row!.wpAdminUser === admin.login) expect(row!.wpAdminEmail).toBe('owner-new@example.test')
  })

  it('refuses a bad email, an empty change and an email another user has', async () => {
    expect((await act(owner, { action: 'user_update', userId: 1, email: 'not-an-email' })).status).toBe(400)
    expect((await act(owner, { action: 'user_update', userId: 1, email: '-x@example.test' })).status).toBe(400)
    expect((await act(owner, { action: 'user_update', userId: 1 })).status).toBe(400)
    const users = await (await list(owner)).json()
    const other = users.users.find((u: { id: number }) => u.id !== 1)
    if (other) expect((await act(owner, { action: 'user_update', userId: 1, email: other.email })).status).toBe(422)
  })
})

describe('removing users', () => {
  it('requires a different, existing user to receive the content', async () => {
    const tom = await byLogin('tom')
    expect((await act(owner, { action: 'user_delete', userId: tom.id })).status).toBe(400)
    expect((await act(owner, { action: 'user_delete', userId: tom.id, reassignTo: tom.id })).status).toBe(400)
    expect((await act(owner, { action: 'user_delete', userId: tom.id, reassignTo: 9999 })).status).toBe(400)
    expect((await act(owner, { action: 'user_delete', userId: tom.id, reassignTo: 'x' })).status).toBe(400)
  })

  it('removes a user and reassigns their content', async () => {
    const tom = await byLogin('tom')
    const res = await act(owner, { action: 'user_delete', userId: tom.id, reassignTo: 1 })
    expect(res.status).toBe(200)
    expect((await res.json()).message).toMatch(/siteadmin/)
    expect(await byLogin('tom')).toBeUndefined()
  })

  it('the last administrator cannot be removed, until there is another', async () => {
    expect((await act(owner, { action: 'user_delete', userId: 1, reassignTo: 2 })).status).toBe(409)
    // Promote Maria; now the original admin can go (to Maria).
    expect((await act(owner, { action: 'user_set_role', userId: 2, role: 'administrator' })).status).toBe(200)
    expect((await act(owner, { action: 'user_set_role', userId: 1, role: 'editor' })).status).toBe(200)
    expect((await act(owner, { action: 'user_set_role', userId: 2, role: 'editor' })).status).toBe(409) // Maria is now the only one
    expect((await act(owner, { action: 'user_set_role', userId: 1, role: 'administrator' })).status).toBe(200)
  })
})

describe('one-click sign-in', () => {
  it('returns a single-use HTTPS link for an administrator; the token is never stored or audited', async () => {
    const res = await act(owner, { action: 'user_sign_in', userId: 1 })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.expiresInSeconds).toBe(60)
    const url = new URL(body.signInUrl)
    expect(url.protocol).toBe('https:')
    expect(url.pathname).toBe('/wp-login.php')
    const token = url.searchParams.get('apsamo_sso')!
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    secrets.push(token)

    expect(consumeDemoSignInToken(site, token)?.login).toBe('siteadmin')
    expect(consumeDemoSignInToken(site, token)).toBeNull() // used once

    const audit = await db.auditLog.findFirst({ where: { resourceId: site, action: 'project.wordpress.user_sign_in' }, orderBy: { createdAt: 'desc' } })
    expect(audit?.userId).toBe(owner.id)
    expect(JSON.parse(audit!.metadata)).toMatchObject({ wpUserId: 1, login: 'siteadmin' })
  })

  it('a link expires after 60 seconds', async () => {
    const body = await (await act(owner, { action: 'user_sign_in', userId: 1 })).json()
    const token = new URL(body.signInUrl).searchParams.get('apsamo_sso')!
    secrets.push(token)
    expect(consumeDemoSignInToken(site, token, Date.now() + 61_000)).toBeNull()
    expect(consumeDemoSignInToken(site, token)).toBeNull() // and the expired record was consumed
    expect(consumeDemoSignInToken(site, 'A'.repeat(43))).toBeNull()
  })

  it('is only for administrators, and needs a domain with HTTPS', async () => {
    const res = await act(owner, { action: 'user_sign_in', userId: 4 }) // subscriber
    expect(res.status).toBe(409)
    expect((await act(owner, { action: 'user_sign_in', userId: 1 }, noDomainSite)).status).toBe(409)
    expect((await list(owner, '', noDomainSite)).status).toBe(200)
    expect((await (await list(owner, '', noDomainSite)).json()).signInAvailable).toBe(false)
  })

  it('is rate limited per person and site', async () => {
    let status = 200
    for (let i = 0; i < 12 && status === 200; i++) {
      const r = await act(teamAdmin, { action: 'user_sign_in', userId: 1 })
      status = r.status
      if (r.status === 200) secrets.push(new URL((await r.json()).signInUrl).searchParams.get('apsamo_sso')!)
      else expect(r.headers.get('retry-after')).toBeTruthy()
    }
    expect(status).toBe(429)
  })
})

describe('refusals and permissions', () => {
  it('refuses honestly when the site is not running', async () => {
    const res = await list(owner, '', stoppedSite)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/not running/)
    expect((await act(owner, { action: 'user_set_password', userId: 1 }, stoppedSite)).status).toBe(409)
  })

  it('needs a session; viewers may only look; developers cannot change users; team admins can', async () => {
    expect((await list(null)).status).toBe(401)
    expect((await act(null, { action: 'user_set_password', userId: 2 })).status).toBe(401)
    expect((await list(viewer)).status).toBe(200)
    expect((await act(viewer, { action: 'user_set_role', userId: 2, role: 'editor' })).status).toBe(403)
    expect((await act(viewer, { action: 'user_sign_in', userId: 1 })).status).toBe(403)
    expect((await act(dev, { action: 'user_create', login: 'devmade', email: 'devmade@example.com', role: 'administrator' })).status).toBe(403)
    expect((await act(dev, { action: 'user_delete', userId: 3, reassignTo: 1 })).status).toBe(403)
    const ok = await act(teamAdmin, { action: 'user_set_role', userId: 3, role: 'contributor' })
    expect(ok.status).toBe(200)
  })

  it('is invisible to other customers', async () => {
    expect([403, 404]).toContain((await list(outsider)).status)
    expect([403, 404]).toContain((await act(outsider, { action: 'user_sign_in', userId: 1 })).status)
  })

  it('every change is audited, without any password or sign-in token', async () => {
    const rowsAudit = await db.auditLog.findMany({ where: { resourceId: site, action: { startsWith: 'project.wordpress.user_' } } })
    const actions = new Set(rowsAudit.map((r) => r.action))
    for (const a of ['user_create', 'user_set_role', 'user_set_password', 'user_update', 'user_delete', 'user_sign_in']) expect(actions.has(`project.wordpress.${a}`)).toBe(true)
    expect(secrets.length).toBeGreaterThan(10)
    const all = JSON.stringify(rowsAudit)
    for (const s of secrets) expect(all).not.toContain(s)
    const create = rowsAudit.find((r) => r.action === 'project.wordpress.user_create' && r.metadata.includes('"tom"'))!
    expect(JSON.parse(create.metadata)).toMatchObject({ login: 'tom', role: 'author', sendEmail: true, passwordSource: 'typed' })
    const del = rowsAudit.find((r) => r.action === 'project.wordpress.user_delete')!
    expect(JSON.parse(del.metadata)).toMatchObject({ login: 'tom', reassignTo: 1, reassignLogin: 'siteadmin' })
  })
})
