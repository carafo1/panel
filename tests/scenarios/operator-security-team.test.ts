/**
 * Operator console (B3): Security & audit, Admin team, Settings → Platform,
 * and the two B2 loose ends (operator-suspended sites survive account
 * restore; the registrar can be forced offline).
 *
 * Every new endpoint: anonymous, customers and API keys get 403; admin vs
 * super admin rules; reasons required and audited; secrets never returned.
 */
import { setDefaultTimeout, describe, it, expect, beforeAll, afterAll } from 'bun:test'
setDefaultTimeout(30_000) // CI is slow; the 5 s default is too tight
import { db } from '@/lib/db'
import { hashApiKey, issueSession } from '@/lib/auth'
import { generateToken as totpNow, generateSecret } from '@/lib/totp'
import * as audit from '@/app/api/admin/audit/route'
import * as auditExport from '@/app/api/admin/audit/export/route'
import * as signIns from '@/app/api/admin/security/sign-ins/route'
import * as sessions from '@/app/api/admin/security/sessions/route'
import * as supportSessions from '@/app/api/admin/security/support-sessions/route'
import * as apiKeys from '@/app/api/admin/security/api-keys/route'
import * as team from '@/app/api/admin/team/route'
import * as teamActions from '@/app/api/admin/team/actions/route'
import * as invite from '@/app/api/operator-invite/route'
import * as inviteStatus from '@/app/api/operator-invite/status/route'
import * as twoFactorVerify from '@/app/api/auth/2fa/verify/route'
import * as platform from '@/app/api/admin/platform/route'
import * as notice from '@/app/api/platform/notice/route'
import * as roleRoute from '@/app/api/admin/users/[userId]/role/route'
import * as register from '@/app/api/auth/register/route'
import * as checkout from '@/app/api/billing/checkout/route'
import * as websiteActions from '@/app/api/admin/websites/[id]/actions/route'
import { assertSuperAdminRemains, removeOperatorAccess, TeamError, INVITE_TTL_MS } from '@/lib/operator-team'
import { redactMeta } from '@/lib/operator-security'
import { restoreUserWebsites, stopUserWebsites } from '@/lib/account-suspension'
import { clearPlatformSettingsCache } from '@/lib/platform-settings'
import { dynadotApiKey } from '@/lib/dynadot'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let superAdmin: U
let admin: U
let customer: U
let apiKey: string
let tag: string
let ipSeq = 0
/** A distinct client IP per call, so per-IP rate limits never trip in tests. */
const ip = () => ({ 'x-forwarded-for': `203.0.113.${(ipSeq++ % 250) + 1}` })

const get = (token: string | null, url: string, headers?: Record<string, string>) => authed(token, url, { headers })
const post = (token: string | null, url: string, body: unknown, headers?: Record<string, string>, method = 'POST') =>
  authed(token, url, { method, body: JSON.stringify(body), headers })
const json = async (res: Response) => (await res.json()) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  tag = uid('b3').replace(/[^a-z0-9]/g, '')
  superAdmin = await makeUser('b3-super', 'super_admin')
  admin = await makeUser('b3-admin', 'admin')
  customer = await makeUser('b3-cust')
  apiKey = `dh_${uid('b3key').replace(/-/g, '')}${'e'.repeat(20)}`
  await db.apiKey.create({ data: { userId: superAdmin.id, name: `ci-${tag}`, key: hashApiKey(apiKey), prefix: apiKey.slice(0, 8) } })
})

afterAll(async () => {
  // Leave maintenance off for every other scenario file.
  await db.appSetting.deleteMany({ where: { key: { in: ['platform.maintenance', 'platform.identity'] } } })
  clearPlatformSettingsCache()
})

// ── Access rules ─────────────────────────────────────────────────────────────
describe('access', () => {
  const reads: Array<[string, (t: string | null, h?: Record<string, string>) => Promise<Response>]> = [
    ['GET audit', (t, h) => audit.GET(get(t, '/api/admin/audit', h))],
    ['GET sign-ins', (t, h) => signIns.GET(get(t, '/api/admin/security/sign-ins', h))],
    ['GET sessions', (t, h) => sessions.GET(get(t, '/api/admin/security/sessions', h))],
    ['GET support sessions', (t, h) => supportSessions.GET(get(t, '/api/admin/security/support-sessions', h))],
    ['GET api keys', (t, h) => apiKeys.GET(get(t, '/api/admin/security/api-keys', h))],
    ['GET team', (t, h) => team.GET(get(t, '/api/admin/team', h))],
    ['GET platform', (t, h) => platform.GET(get(t, '/api/admin/platform', h))],
  ]
  for (const [name, call] of reads) {
    it(`${name}: anonymous, customer and API key 403; admin and super admin 200`, async () => {
      expect((await call(null)).status).toBe(403)
      expect((await call(customer.token)).status).toBe(403)
      expect((await call(null, { 'x-api-key': apiKey })).status).toBe(403)
      expect((await call(admin.token)).status).toBe(200)
      expect((await call(superAdmin.token)).status).toBe(200)
    })
  }

  const superOnly: Array<[string, (t: string | null, h?: Record<string, string>) => Promise<Response>]> = [
    ['GET audit export', (t, h) => auditExport.GET(get(t, '/api/admin/audit/export', h))],
    ['POST sessions', (t, h) => sessions.POST(post(t, '/api/admin/security/sessions', { userId: admin.id, reason: 'test' }, h))],
    ['POST api keys', (t, h) => apiKeys.POST(post(t, '/api/admin/security/api-keys', { keyId: 'nope', reason: 'test' }, h))],
    ['POST team actions', (t, h) => teamActions.POST(post(t, '/api/admin/team/actions', { action: 'invite', email: 'x@example.test', role: 'admin' }, h))],
    ['PATCH platform', (t, h) => platform.PATCH(post(t, '/api/admin/platform', { section: 'maintenance', values: {}, reason: 'test' }, h, 'PATCH'))],
  ]
  for (const [name, call] of superOnly) {
    it(`${name}: only a super admin (anonymous, customer, API key and plain admin 403)`, async () => {
      expect((await call(null)).status).toBe(403)
      expect((await call(customer.token)).status).toBe(403)
      expect((await call(null, { 'x-api-key': apiKey })).status).toBe(403)
      expect((await call(admin.token)).status).toBe(403)
    })
  }
})

// ── Audit log explorer ───────────────────────────────────────────────────────
describe('audit log', () => {
  let target: U
  beforeAll(async () => {
    target = await makeUser('b3-target')
    const base = { resource: 'user', resourceId: target.id, ip: '198.51.100.7', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130' }
    await db.auditLog.createMany({
      data: [
        { ...base, userId: admin.id, action: `admin.b3test.${tag}`, status: 'success', metadata: JSON.stringify({ reason: `note ${tag}`, password: 'hunter2', nested: { apiKey: 'sk_live_abc', ok: 1 } }) },
        { ...base, userId: target.id, action: `user.b3test.${tag}`, status: 'failure', metadata: JSON.stringify({ tag }) },
        { ...base, userId: target.id, action: `user.b3support.${tag}`, status: 'success', metadata: JSON.stringify({ tag, impersonatedBy: superAdmin.id, actorId: superAdmin.id, supportAccess: true }) },
        { ...base, userId: admin.id, action: `admin.b3csv.${tag}`, status: 'success', metadata: JSON.stringify({ note: '=HYPERLINK("http://evil")' }) },
      ],
    })
  })

  const list = async (qs: string) => json(await audit.GET(get(admin.token, `/api/admin/audit?${qs}`)))

  it('filters by action prefix, status, actor, target, support access and text, with paging', async () => {
    const byPrefix = await list(`action=admin.b3test.${tag}`)
    expect(byPrefix.total).toBe(1)
    expect(byPrefix.entries[0].actor.email).toBe(admin.email)
    expect(byPrefix.entries[0].target).toEqual({ section: 'customers', customerId: target.id })
    expect(byPrefix.entries[0].resourceLabel).toBe(target.email)

    const failures = await list(`target=${target.id}&status=failure`)
    expect(failures.entries.map((e: { action: string }) => e.action)).toEqual([`user.b3test.${tag}`])

    // The impersonating super admin counts as the actor too.
    const support = await list(`impersonated=1&q=${tag}`)
    expect(support.total).toBe(1)
    expect(support.entries[0].impersonatedBy.email).toBe(superAdmin.email)
    expect((await list(`actor=${encodeURIComponent(superAdmin.email)}&q=${tag}`)).total).toBe(1)

    // Target by the customer's email.
    expect((await list(`target=${encodeURIComponent(target.email)}&q=${tag}`)).total).toBeGreaterThanOrEqual(3)

    const paged = await list(`q=${tag}&pageSize=2&page=2`)
    expect(paged.page).toBe(2)
    expect(paged.entries.length).toBe(2)
    expect(paged.pages).toBe(2)

    // Dates: nothing in the far past.
    expect((await list(`q=${tag}&to=2000-01-01`)).total).toBe(0)
  })

  it('never returns secrets in metadata', async () => {
    const e = (await list(`action=admin.b3test.${tag}`)).entries[0]
    expect(e.metadata.password).toBe('[redacted]')
    expect(e.metadata.nested).toEqual({ apiKey: '[redacted]', ok: 1 })
    expect(e.metadata.reason).toBe(`note ${tag}`)
    expect(JSON.stringify(e)).not.toContain('hunter2')
    expect(redactMeta({ token: 'x', jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc', count: 2 })).toEqual({ token: '[redacted]', jwt: '[redacted]', count: 2 })
  })

  it('super admin exports CSV (bounded, formula-safe, redacted) and the export is audited', async () => {
    const res = await auditExport.GET(get(superAdmin.token, `/api/admin/audit/export?q=${tag}`))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(res.headers.get('x-export-rows')).toBe('4')
    const csv = await res.text()
    expect(csv.split('\r\n')[0]).toBe('time_utc,action,status,actor_email,actor_role,impersonated_by,resource,resource_id,ip,user_agent,metadata')
    expect(csv).not.toContain('hunter2')
    expect(csv).not.toMatch(/,=HYPERLINK/)
    const row = await db.auditLog.findFirst({ where: { userId: superAdmin.id, action: 'admin.audit.export' }, orderBy: { createdAt: 'desc' } })
    expect(row).not.toBeNull()
    expect(JSON.parse(row!.metadata).rows).toBe(4)
  })
})

// ── Sign-in security ─────────────────────────────────────────────────────────
describe('sign-in security', () => {
  it('counts failures, groups IPs and lists accounts with repeated failures and 2FA changes', async () => {
    const victim = await makeUser('b3-victim')
    const ipAddr = `192.0.2.${(Date.now() % 200) + 20}`
    for (let i = 0; i < 4; i++) {
      await db.auditLog.create({ data: { userId: victim.id, action: 'user.login_failed', resource: 'user', resourceId: victim.id, ip: ipAddr, status: 'failure', metadata: JSON.stringify({ reason: 'invalid_password' }) } })
    }
    await db.auditLog.create({ data: { userId: victim.id, action: 'user.2fa_enabled', resource: 'user', resourceId: victim.id, status: 'success', metadata: '{}' } })
    const data = await json(await signIns.GET(get(admin.token, '/api/admin/security/sign-ins?days=1')))
    expect(data.days).toBe(1)
    expect(data.totals.failed).toBeGreaterThanOrEqual(4)
    expect(data.topIps.find((r: { ip: string }) => r.ip === ipAddr)?.failures).toBe(4)
    expect(data.repeatedFailures.find((r: { user: { id: string } }) => r.user.id === victim.id)?.failures).toBe(4)
    expect(data.twoFactorChanges.some((e: { actor: { id: string } }) => e.actor?.id === victim.id)).toBe(true)
  })
})

// ── Operator sessions ────────────────────────────────────────────────────────
describe('operator sessions', () => {
  it('lists live operator sessions; a super admin ends one, then all, with a reason (audited)', async () => {
    const op = await makeUser('b3-sessop', 'admin')
    const req = new Request('http://localhost/x', { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605', 'x-forwarded-for': '198.51.100.20' } })
    await issueSession({ userId: op.id, email: op.email, role: 'admin' }, req)
    await issueSession({ userId: op.id, email: op.email, role: 'admin' }, req)
    await issueSession({ userId: customer.id, email: customer.email, role: 'user' }, req) // a customer: never listed

    const listed = await json(await sessions.GET(get(admin.token, '/api/admin/security/sessions')))
    const mine = listed.sessions.filter((s: { user: { id: string } }) => s.user.id === op.id)
    expect(mine.length).toBe(2)
    expect(mine[0].ip).toBe('198.51.100.20')
    expect(listed.sessions.some((s: { user: { id: string } }) => s.user.id === customer.id)).toBe(false)
    expect(listed.canRevoke).toBe(false)

    const revoke = (body: Record<string, unknown>, token = superAdmin.token) => sessions.POST(post(token, '/api/admin/security/sessions', body))
    expect((await revoke({ userId: op.id, sessionId: mine[0].id })).status).toBe(400) // no reason
    expect((await revoke({ userId: superAdmin.id, reason: 'mine' })).status).toBe(400) // own account
    expect((await revoke({ userId: customer.id, reason: 'not an operator' })).status).toBe(409)

    expect((await revoke({ userId: op.id, sessionId: mine[0].id, reason: 'Unrecognised location' })).status).toBe(200)
    expect((await db.session.findUnique({ where: { id: mine[0].id } }))?.revokedAt).not.toBeNull()
    expect((await db.session.findUnique({ where: { id: mine[1].id } }))?.revokedAt).toBeNull()
    expect((await revoke({ userId: op.id, sessionId: mine[0].id, reason: 'again' })).status).toBe(409)

    expect((await revoke({ userId: op.id, reason: 'Laptop lost' })).status).toBe(200)
    expect(await db.session.count({ where: { userId: op.id, revokedAt: null } })).toBe(0)

    const rows = await db.auditLog.findMany({ where: { userId: superAdmin.id, resourceId: op.id }, select: { action: true, metadata: true } })
    expect(rows.map((r) => r.action).sort()).toEqual(['admin.operator_session_revoked', 'admin.operator_sessions_revoked'])
    expect(rows.every((r) => JSON.parse(r.metadata).reason)).toBe(true)
  })
})

// ── Support access log ───────────────────────────────────────────────────────
describe('support access log', () => {
  it('lists support sessions with admin, customer, reason, state and duration', async () => {
    const cust = await makeUser('b3-supported')
    const start = new Date(Date.now() - 50 * 60_000)
    await db.session.create({
      data: { userId: cust.id, impersonatedBy: superAdmin.id, impersonationReason: `Ticket ${tag}`, createdAt: start, expiresAt: new Date(start.getTime() + 3600_000), revokedAt: new Date(start.getTime() + 20 * 60_000), revokedReason: 'support_ended' },
    })
    const data = await json(await supportSessions.GET(get(admin.token, '/api/admin/security/support-sessions?pageSize=100')))
    const row = data.sessions.find((s: { reason: string }) => s.reason === `Ticket ${tag}`)
    expect(row.admin.email).toBe(superAdmin.email)
    expect(row.customer.email).toBe(cust.email)
    expect(row.state).toBe('ended')
    expect(row.durationMinutes).toBe(20)
  })
})

// ── API keys ─────────────────────────────────────────────────────────────────
describe('API keys overview', () => {
  it('lists keys without the key, and a super admin revokes one with a reason (audited, owner notified)', async () => {
    const owner = await makeUser('b3-keyowner')
    const raw = `dh_${uid('ownkey').replace(/-/g, '')}${'f'.repeat(20)}`
    const k = await db.apiKey.create({ data: { userId: owner.id, name: `deploy-${tag}`, key: hashApiKey(raw), prefix: raw.slice(0, 8) } })

    const res = await apiKeys.GET(get(admin.token, `/api/admin/security/api-keys?q=${encodeURIComponent(owner.email)}`))
    const body = await res.text()
    expect(body).not.toContain(hashApiKey(raw))
    expect(body).not.toContain(raw)
    const data = JSON.parse(body)
    expect(data.keys).toHaveLength(1)
    expect(data.keys[0]).toMatchObject({ name: `deploy-${tag}`, prefix: raw.slice(0, 8), owner: { email: owner.email } })

    expect((await apiKeys.POST(post(superAdmin.token, '/api/admin/security/api-keys', { keyId: k.id }))).status).toBe(400)
    expect((await apiKeys.POST(post(superAdmin.token, '/api/admin/security/api-keys', { keyId: k.id, reason: 'Leaked in a public repo' }))).status).toBe(200)
    expect(await db.apiKey.count({ where: { id: k.id } })).toBe(0)
    const row = await db.auditLog.findFirst({ where: { userId: superAdmin.id, action: 'admin.api_key_revoked', resourceId: owner.id } })
    expect(JSON.parse(row!.metadata)).toMatchObject({ keyName: `deploy-${tag}`, reason: 'Leaked in a public repo' })
    expect(await db.notification.count({ where: { userId: owner.id, title: 'An API key was revoked' } })).toBe(1)
  })
})

// ── Admin team: invitations ──────────────────────────────────────────────────
describe('operator invitations', () => {
  const act = (body: Record<string, unknown>, token = superAdmin.token) => teamActions.POST(post(token, '/api/admin/team/actions', body))
  const accept = (body: Record<string, unknown>) => invite.POST(post(null, '/api/operator-invite', body, ip()))
  const tokenOf = (url: string) => new URL(url).searchParams.get('token')!

  it('invite → single-use token → account without the role → role only after 2FA', async () => {
    const email = `${uid('newop')}@example.test`
    const res = await act({ action: 'invite', email, role: 'admin' })
    expect(res.status).toBe(200)
    const sent = await json(res)
    // No mail transport in tests: the link is returned once for the super admin.
    expect(sent.emailSent).toBe(false)
    const token = tokenOf(sent.inviteUrl)
    const inv = await db.operatorInvitation.findFirst({ where: { email } })
    expect(inv?.tokenHash).not.toBe(token) // only the hash is stored
    expect(inv?.status).toBe('pending')

    const preview = await json(await invite.GET(get(null, `/api/operator-invite?token=${token}`, ip())))
    expect(preview.invitation).toMatchObject({ email, role: 'admin' })

    expect((await accept({ token, name: 'New Op', password: 'short' })).status).toBe(400)
    const ok = await accept({ token, name: 'New Op', password: 'Correct-horse-42' })
    expect(ok.status).toBe(200)
    const body = await json(ok)
    expect(body.pendingRole).toBe('admin')
    const user = await db.user.findUnique({ where: { email } })
    expect(user?.role).toBe('user') // not yet
    expect(user?.emailVerified).toBe(true)
    expect((await db.operatorInvitation.findUnique({ where: { id: inv!.id } }))?.status).toBe('awaiting_2fa')

    // Single use.
    expect((await accept({ token, name: 'Again', password: 'Correct-horse-42' })).status).toBe(410)
    expect((await invite.GET(get(null, `/api/operator-invite?token=${token}`, ip()))).status).toBe(410)

    // The account knows it is waiting for 2FA.
    expect((await json(await inviteStatus.GET(get(body.token, '/api/operator-invite/status')))).pendingRole).toBe('admin')

    // Wrong code: nothing granted.
    const secret = generateSecret()
    expect((await twoFactorVerify.POST(post(body.token, '/api/auth/2fa/verify', { secret, token: '000000' }, ip()))).status).toBe(400)
    expect((await db.user.findUnique({ where: { email } }))?.role).toBe('user')

    // Turning 2FA on grants the role.
    const done = await twoFactorVerify.POST(post(body.token, '/api/auth/2fa/verify', { secret, token: totpNow(secret) }, ip()))
    expect(done.status).toBe(200)
    expect((await json(done)).operatorRole).toBe('admin')
    expect((await db.user.findUnique({ where: { email } }))?.role).toBe('admin')
    expect((await db.operatorInvitation.findUnique({ where: { id: inv!.id } }))?.status).toBe('active')
    expect(await db.auditLog.count({ where: { userId: user!.id, action: 'user.operator_role_activated' } })).toBe(1)
    expect(await db.auditLog.count({ where: { userId: superAdmin.id, action: 'admin.operator_invited', resourceId: inv!.id } })).toBe(1)
  })

  it('refuses expired links, existing accounts, bad roles; re-inviting replaces the old link; withdrawing needs a reason', async () => {
    const email = `${uid('expop')}@example.test`
    const first = await json(await act({ action: 'invite', email, role: 'super_admin' }))
    const second = await json(await act({ action: 'invite', email, role: 'super_admin' }))
    expect((await accept({ token: tokenOf(first.inviteUrl), name: 'X', password: 'Correct-horse-42' })).status).toBe(410) // replaced

    await db.operatorInvitation.updateMany({ where: { email, status: 'pending' }, data: { expiresAt: new Date(Date.now() - 1000) } })
    const expired = await accept({ token: tokenOf(second.inviteUrl), name: 'X', password: 'Correct-horse-42' })
    expect(expired.status).toBe(410)
    expect((await json(expired)).code).toBe('expired')
    expect(await db.user.count({ where: { email } })).toBe(0)

    expect((await act({ action: 'invite', email: customer.email, role: 'admin' })).status).toBe(409)
    expect((await act({ action: 'invite', email: `${uid('x')}@example.test`, role: 'owner' })).status).toBe(400)
    expect((await act({ action: 'invite', email: 'not-an-email', role: 'admin' })).status).toBe(400)
    expect((await accept({ token: 'x'.repeat(43), name: 'X', password: 'Correct-horse-42' })).status).toBe(404)

    const third = await json(await act({ action: 'invite', email, role: 'admin' }))
    expect((await act({ action: 'revoke_invitation', invitationId: third.invitation.id })).status).toBe(400)
    expect((await act({ action: 'revoke_invitation', invitationId: third.invitation.id, reason: 'Wrong address' })).status).toBe(200)
    expect((await accept({ token: tokenOf(third.inviteUrl), name: 'X', password: 'Correct-horse-42' })).status).toBe(410)
    expect(INVITE_TTL_MS).toBe(72 * 3600_000)
  })

  it('team list shows operators with 2FA state and open invitations', async () => {
    const data = await json(await team.GET(get(admin.token, '/api/admin/team')))
    const me = data.operators.find((o: { id: string }) => o.id === admin.id)
    expect(me).toMatchObject({ role: 'admin', twoFactorEnabled: false, status: 'active' })
    expect(data.operators.some((o: { id: string }) => o.id === customer.id)).toBe(false)
    expect(data.viewer.role).toBe('admin')
    expect(Array.isArray(data.invitations)).toBe(true)
  })
})

// ── Roles, removal, last super admin ─────────────────────────────────────────
describe('roles and removing access', () => {
  const setRole = (userId: string, body: Record<string, unknown>, token = superAdmin.token) =>
    roleRoute.PATCH(post(token, `/api/admin/users/${userId}/role`, body, undefined, 'PATCH'), params({ userId }))

  it('operator role changes need a reason; plain admins cannot change roles; nobody changes their own', async () => {
    const op = await makeUser('b3-promote', 'admin')
    expect((await setRole(op.id, { role: 'super_admin' })).status).toBe(400)
    expect((await setRole(op.id, { role: 'super_admin', reason: 'x' }, admin.token)).status).toBe(403)
    expect((await setRole(superAdmin.id, { role: 'admin', reason: 'self' })).status).toBe(400)
    expect((await setRole(op.id, { role: 'super_admin', reason: 'Running platform ops' })).status).toBe(200)
    expect((await db.user.findUnique({ where: { id: op.id } }))?.role).toBe('super_admin')
    const row = await db.auditLog.findFirst({ where: { userId: superAdmin.id, action: 'admin.user.role.update', resourceId: op.id } })
    expect(JSON.parse(row!.metadata)).toMatchObject({ previousRole: 'admin', newRole: 'super_admin', reason: 'Running platform ops' })
  })

  it('remove access: role user, sessions ended, API keys deleted, audited; never yourself', async () => {
    const op = await makeUser('b3-remove', 'admin')
    await issueSession({ userId: op.id, email: op.email, role: 'admin' })
    const raw = `dh_${uid('rmkey').replace(/-/g, '')}${'a'.repeat(20)}`
    await db.apiKey.create({ data: { userId: op.id, name: 'k', key: hashApiKey(raw), prefix: raw.slice(0, 8) } })
    const act = (body: Record<string, unknown>) => teamActions.POST(post(superAdmin.token, '/api/admin/team/actions', body))

    expect((await act({ action: 'remove_access', userId: op.id })).status).toBe(400)
    expect((await act({ action: 'remove_access', userId: superAdmin.id, reason: 'me' })).status).toBe(400)
    expect((await act({ action: 'remove_access', userId: customer.id, reason: 'not op' })).status).toBe(409)
    expect((await act({ action: 'remove_access', userId: op.id, reason: 'Left the company' })).status).toBe(200)
    const after = await db.user.findUnique({ where: { id: op.id } })
    expect(after?.role).toBe('user')
    expect(after?.sessionsRevokedAt).not.toBeNull()
    expect(await db.session.count({ where: { userId: op.id, revokedAt: null } })).toBe(0)
    expect(await db.apiKey.count({ where: { userId: op.id } })).toBe(0)
    expect(await db.auditLog.count({ where: { userId: superAdmin.id, action: 'admin.operator_access_removed', resourceId: op.id } })).toBe(1)
  })

  it('the last super admin can never be demoted or removed', async () => {
    const last = await makeUser('b3-last', 'super_admin')
    // Make `last` the only active super admin for the duration of this test.
    const others = await db.user.findMany({ where: { role: 'super_admin', status: 'active', NOT: { id: last.id } }, select: { id: true } })
    await db.user.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: 'suspended' } })
    try {
      await expect(assertSuperAdminRemains(last.id)).rejects.toBeInstanceOf(TeamError)
      const err = await removeOperatorAccess({ actorId: 'someone-else', userId: last.id, reason: 'Testing the guard' }).catch((e) => e)
      expect(err).toBeInstanceOf(TeamError)
      expect((err as TeamError).code).toBe('last_super_admin')
      expect((await db.user.findUnique({ where: { id: last.id } }))?.role).toBe('super_admin')
    } finally {
      await db.user.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: 'active' } })
    }
    // With another super admin around, the guard lets it through.
    await expect(assertSuperAdminRemains(last.id)).resolves.toBeUndefined()
  })
})

// ── Settings → Platform ──────────────────────────────────────────────────────
describe('platform settings and maintenance mode', () => {
  const patch = (body: Record<string, unknown>, token = superAdmin.token) => platform.PATCH(post(token, '/api/admin/platform', body, undefined, 'PATCH'))

  it('shows integrations and flags without any secret', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_51SecretValueThatMustNeverAppear'
    try {
      const body = await (await platform.GET(get(admin.token, '/api/admin/platform'))).text()
      expect(body).not.toContain('sk_test_51SecretValueThatMustNeverAppear')
      const data = JSON.parse(body)
      expect(data.canEdit).toBe(false)
      expect(data.integrations.map((i: { key: string }) => i.key)).toEqual(expect.arrayContaining(['email', 'mailcow', 'powerdns', 'registrar', 'cloudflare', 'ai', 'offsite']))
      expect(data.integrations.find((i: { key: string }) => i.key === 'gateway.stripe')?.state).toBe('configured')
      expect(data.flags.map((f: { key: string }) => f.key)).toEqual(expect.arrayContaining(['arabic', 'cdn', 'assistant', 'admin_2fa']))
    } finally {
      process.env.STRIPE_SECRET_KEY = ''
    }
  })

  it('identity: validated, needs a reason, audited, used for invoices', async () => {
    expect((await patch({ section: 'identity', values: { supportEmail: 'help@example.test' } })).status).toBe(400) // no reason
    expect((await patch({ section: 'identity', values: { billingEmail: 'not-an-email' }, reason: 'Rebrand' })).status).toBe(400)
    expect((await patch({ section: 'identity', values: { legalName: 'Apsamo Ltd', legalAddress: '1 Main St\nCity', taxId: 'GB123', billingEmail: 'Billing@Example.test' }, reason: 'Rebrand' })).status).toBe(200)
    const { invoiceSeller } = await import('@/lib/platform-settings')
    const seller = await invoiceSeller()
    expect(seller).toMatchObject({ name: 'Apsamo Ltd', email: 'billing@example.test' })
    expect(seller.lines).toEqual(expect.arrayContaining(['1 Main St', 'City', 'Tax ID: GB123']))
    expect(await db.auditLog.count({ where: { userId: superAdmin.id, action: 'admin.platform.identity_updated' } })).toBeGreaterThanOrEqual(1)
  })

  it('maintenance blocks customer checkout and sign-up but never operators, and shows the banner', async () => {
    expect((await patch({ section: 'maintenance', values: { enabled: true, message: `Upgrade ${tag}`, blockOrders: true, blockSignups: true } })).status).toBe(400) // no reason
    expect((await patch({ section: 'maintenance', values: { enabled: true, message: `Upgrade ${tag}`, blockOrders: true, blockSignups: true }, reason: 'DB upgrade' })).status).toBe(200)

    const banner = await json(await notice.GET())
    expect(banner.maintenance).toMatchObject({ message: `Upgrade ${tag}`, ordersPaused: true, signupsPaused: true })

    const signup = await register.POST(post(null, '/api/auth/register', { name: 'New', email: `${uid('signup')}@example.test`, password: 'Correct-horse-42' }, ip()))
    expect(signup.status).toBe(503)
    expect((await json(signup)).code).toBe('MAINTENANCE')

    const custOrder = await checkout.POST(post(customer.token, '/api/billing/checkout', {}, ip()))
    expect(custOrder.status).toBe(503)
    expect((await json(custOrder)).error).toContain(`Upgrade ${tag}`)

    const opOrder = await checkout.POST(post(admin.token, '/api/billing/checkout', {}, ip()))
    expect(opOrder.status).not.toBe(503)

    expect(await db.auditLog.count({ where: { userId: superAdmin.id, action: 'admin.platform.maintenance_on' } })).toBeGreaterThanOrEqual(1)

    // Off again: sign-up goes through to normal validation.
    expect((await patch({ section: 'maintenance', values: { enabled: false }, reason: 'Done' })).status).toBe(200)
    expect((await json(await notice.GET())).maintenance).toBeNull()
    const again = await register.POST(post(null, '/api/auth/register', { name: 'New', email: 'bad', password: 'Correct-horse-42' }, ip()))
    expect(again.status).toBe(400)
  })
})

// ── B2 loose ends ────────────────────────────────────────────────────────────
describe('operator-suspended site survives account / billing restore', () => {
  it('restoreUserWebsites skips a site an operator suspended; the operator unsuspend clears the mark', async () => {
    const owner = await makeUser('b3-owner')
    const abusive = await makeProject(owner.id, { name: `${tag}-abuse`, status: 'running', deployPath: `/opt/deployhub/${tag}-abuse` })
    const fine = await makeProject(owner.id, { name: `${tag}-fine`, status: 'running', deployPath: `/opt/deployhub/${tag}-fine` })

    const res = await websiteActions.POST(post(admin.token, `/api/admin/websites/${abusive.id}/actions`, { action: 'suspend', reason: 'Phishing report' }), params({ id: abusive.id }))
    expect(res.status).toBe(200)
    expect(await db.project.findUnique({ where: { id: abusive.id }, select: { status: true, suspendedBy: true } })).toEqual({ status: 'suspended', suspendedBy: 'operator' })

    // Account suspension takes the other site down (marked as the account's).
    await stopUserWebsites(owner.id)
    expect(await db.project.findUnique({ where: { id: fine.id }, select: { status: true, suspendedBy: true } })).toEqual({ status: 'suspended', suspendedBy: 'account' })

    // Reinstatement (account restore and billing both use this) brings back only that one.
    const restored = await restoreUserWebsites(owner.id, undefined, { includeStopped: true })
    expect(restored.projectsRestored).toContain(fine.id)
    expect(restored.projectsRestored).not.toContain(abusive.id)
    expect((await db.project.findUnique({ where: { id: abusive.id } }))?.status).toBe('suspended')

    // Operator unsuspend clears the mark.
    const back = await websiteActions.POST(post(admin.token, `/api/admin/websites/${abusive.id}/actions`, { action: 'unsuspend', reason: 'Resolved' }), params({ id: abusive.id }))
    expect(back.status).toBe(200)
    expect((await db.project.findUnique({ where: { id: abusive.id } }))?.suspendedBy).toBeNull()
  })

  it('an operator can mark a site the account cascade suspended, so restore leaves it off', async () => {
    const owner = await makeUser('b3-owner2')
    const site = await makeProject(owner.id, { name: `${tag}-mark`, status: 'running', deployPath: `/opt/deployhub/${tag}-mark` })
    await stopUserWebsites(owner.id)
    const res = await websiteActions.POST(post(admin.token, `/api/admin/websites/${site.id}/actions`, { action: 'suspend', reason: 'Malware found' }), params({ id: site.id }))
    expect(res.status).toBe(200)
    expect((await db.project.findUnique({ where: { id: site.id } }))?.suspendedBy).toBe('operator')
    expect((await restoreUserWebsites(owner.id)).projectsRestored).not.toContain(site.id)
  })
})

describe('registrar offline switch', () => {
  it('REGISTRAR_OFFLINE=1 hides any configured key; an emptied key is restored as empty, not deleted', async () => {
    const before = process.env.DYNADOT_API_KEY
    try {
      process.env.DYNADOT_API_KEY = 'would-be-real'
      expect(dynadotApiKey()).toBe('would-be-real')
      process.env.REGISTRAR_OFFLINE = '1'
      expect(dynadotApiKey()).toBeNull()
    } finally {
      delete process.env.REGISTRAR_OFFLINE
      process.env.DYNADOT_API_KEY = before ?? ''
    }
    // applyDynadotSettings must keep a blanked variable present (Prisma refills deleted ones from .env).
    const { applyDynadotSettings } = await import('@/lib/dynadot-settings')
    await applyDynadotSettings()
    expect(Object.prototype.hasOwnProperty.call(process.env, 'DYNADOT_API_KEY')).toBe(true)
    expect(process.env.DYNADOT_API_KEY).toBe('')
  })
})
