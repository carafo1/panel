/**
 * Account, security, teams and notification rules (real test database):
 * email change with confirmation, case-insensitive login, TOTP replay
 * protection, single-use backup codes, 2FA disable with a backup code,
 * rate limits, 404 for other people's records, consent-based team
 * invitations, notification preferences and input validation.
 */
import { setDefaultTimeout, describe, it, expect, spyOn, beforeAll } from 'bun:test'
setDefaultTimeout(30_000) // password hashing and rate-limit loops are slow on CI; 5 s default is too tight
import { db } from '@/lib/db'
import * as emailLib from '@/lib/email'
import { hashPassword, issueSession } from '@/lib/auth'
import { generateSecret, generateToken as totpNow, generateBackupCodes, hashBackupCodes } from '@/lib/totp'
import { verifyTotpOnce, spendBackupCode } from '@/lib/account-security'
import { createNotification } from '@/lib/notifications'
import * as profile from '@/app/api/user/profile/route'
import * as emailChange from '@/app/api/user/email-change/route'
import * as password from '@/app/api/user/password/route'
import * as login from '@/app/api/auth/login/route'
import * as disable2fa from '@/app/api/auth/2fa/disable/route'
import * as backupCodes from '@/app/api/auth/2fa/backup-codes/route'
import * as apiKey from '@/app/api/user/api-keys/[keyId]/route'
import * as notification from '@/app/api/notifications/[id]/route'
import * as team from '@/app/api/teams/[teamId]/route'
import * as teams from '@/app/api/teams/route'
import * as members from '@/app/api/teams/[teamId]/members/route'
import * as myInvites from '@/app/api/teams/invitations/route'
import * as prefs from '@/app/api/user/preferences/route'
import * as status from '@/app/api/status/route'
import { makeUser, authed, params, uid } from './helpers'

let ipSeq = 0
const req = (token: string | null, path: string, init: RequestInit = {}) =>
  authed(token, path, {
    ...init,
    headers: { 'x-forwarded-for': `10.77.${(++ipSeq >> 8) & 255}.${ipSeq & 255}`, ...(init.headers as Record<string, string>) },
  })
const json = (body: unknown, method = 'POST'): RequestInit => ({ method, body: JSON.stringify(body) })

async function userWithPassword(tag: string, pw = 'river-stone-7') {
  const u = await makeUser(tag)
  await db.user.update({ where: { id: u.id }, data: { password: await hashPassword(pw) } })
  return u
}

async function enable2fa(userId: string) {
  const secret = generateSecret()
  const codes = generateBackupCodes(3)
  await db.user.update({
    where: { id: userId },
    data: { twoFactorEnabled: true, twoFactorSecret: secret, twoFactorBackupCodes: await hashBackupCodes(codes), twoFactorLastStep: null },
  })
  return { secret, codes }
}

describe('profile input validation', () => {
  it('rejects name=["a"] with 400 (was a 500), and names over 100 characters', async () => {
    const u = await makeUser('val')
    expect((await profile.PATCH(req(u.token, '/api/user/profile', json({ name: ['a'] }, 'PATCH')))).status).toBe(400)
    expect((await profile.PATCH(req(u.token, '/api/user/profile', json({ name: 'x'.repeat(101) }, 'PATCH')))).status).toBe(400)
    const ok = await profile.PATCH(req(u.token, '/api/user/profile', json({ name: '  Ada  ' }, 'PATCH')))
    expect(ok.status).toBe(200)
    expect((await ok.json()).user.name).toBe('Ada')
  })
  it('rejects a non-string team name', async () => {
    const u = await makeUser('val-team')
    expect((await teams.POST(req(u.token, '/api/teams', json({ name: ['a'] })))).status).toBe(400)
    expect((await teams.POST(req(u.token, '/api/teams', json({ name: 'y'.repeat(101) })))).status).toBe(400)
  })
})

describe('email change needs the password and confirmation from the new inbox', () => {
  it('stores a pending change, emails both addresses, and applies it only from the link (once)', async () => {
    const u = await userWithPassword('chg')
    const sent: Array<{ to: string; html: string }> = []
    const spy = spyOn(emailLib, 'sendEmail').mockImplementation(async (o) => {
      sent.push({ to: o.to, html: o.html })
      return { success: true }
    })
    try {
      const newEmail = `${uid('new')}@Example.TEST`
      // No password → refused.
      expect((await profile.PATCH(req(u.token, '/api/user/profile', json({ email: newEmail }, 'PATCH')))).status).toBe(400)
      const res = await profile.PATCH(req(u.token, '/api/user/profile', json({ email: newEmail, currentPassword: 'river-stone-7' }, 'PATCH')))
      expect(res.status).toBe(200)
      // Not applied yet.
      expect((await db.user.findUnique({ where: { id: u.id } }))?.email).toBe(u.email)
      const pending = await db.emailChangeRequest.findUnique({ where: { userId: u.id } })
      expect(pending?.newEmail).toBe(newEmail.toLowerCase())
      expect(sent.map((s) => s.to).sort()).toEqual([newEmail.toLowerCase(), u.email].sort())

      const link = sent.find((s) => s.to === newEmail.toLowerCase())!.html.match(/email_change=([a-f0-9]{64})/)![1]
      const ok = await emailChange.POST(req(null, '/api/user/email-change', json({ token: link })))
      expect(ok.status).toBe(200)
      expect((await db.user.findUnique({ where: { id: u.id } }))?.email).toBe(newEmail.toLowerCase())
      expect(await db.auditLog.findFirst({ where: { userId: u.id, action: 'user.email_change' } })).not.toBeNull()
      // Single use.
      expect((await emailChange.POST(req(null, '/api/user/email-change', json({ token: link })))).status).toBe(400)
    } finally {
      spy.mockRestore()
    }
  })

  it('needs the 2FA code when 2FA is on, and is refused during support access', async () => {
    const u = await userWithPassword('chg2fa')
    const admin = await makeUser('chg-admin', 'super_admin')
    const { secret } = await enable2fa(u.id)
    const spy = spyOn(emailLib, 'sendEmail').mockResolvedValue({ success: true })
    try {
      const body = { email: `${uid('n2')}@example.test`, currentPassword: 'river-stone-7' }
      const noCode = await profile.PATCH(req(u.token, '/api/user/profile', json(body, 'PATCH')))
      expect(noCode.status).toBe(400)
      expect((await noCode.json()).code).toBe('two_factor_required')
      expect((await profile.PATCH(req(u.token, '/api/user/profile', json({ ...body, code: totpNow(secret) }, 'PATCH')))).status).toBe(200)

      const support = await issueSession({ userId: u.id, email: u.email, role: 'user' }, undefined, { impersonatedBy: admin.id })
      expect((await profile.PATCH(req(support, '/api/user/profile', json({ ...body, email: `${uid('n3')}@example.test` }, 'PATCH')))).status).toBe(403)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('sign-in', () => {
  it('is case-insensitive on the email and reports twoFactorEnabled', async () => {
    const u = await userWithPassword('case')
    const res = await login.POST(req(null, '/api/auth/login', json({ email: `  ${u.email.toUpperCase()} `, password: 'river-stone-7' })))
    expect(res.status).toBe(200)
    expect((await res.json()).user.twoFactorEnabled).toBe(false)
  })
})

describe('second factor', () => {
  it('a TOTP code cannot be replayed inside its window', async () => {
    const u = await makeUser('replay')
    const { secret } = await enable2fa(u.id)
    const code = totpNow(secret)
    expect(await verifyTotpOnce(u.id, code)).toBe(true)
    expect(await verifyTotpOnce(u.id, code)).toBe(false)
  })

  it('a backup code works once, even when two requests race', async () => {
    const u = await makeUser('backup')
    const { codes } = await enable2fa(u.id)
    const results = await Promise.all([spendBackupCode(u.id, codes[0]), spendBackupCode(u.id, codes[0])])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await spendBackupCode(u.id, codes[0])).toBe(false)
    expect(await spendBackupCode(u.id, codes[1])).toBe(true)
  })

  it('2FA can be disabled with a backup code, and is audited', async () => {
    const u = await makeUser('dis')
    const { codes } = await enable2fa(u.id)
    expect((await disable2fa.POST(req(u.token, '/api/auth/2fa/disable', json({ backupCode: 'WRONG-CODE' })))).status).toBe(400)
    const res = await disable2fa.POST(req(u.token, '/api/auth/2fa/disable', json({ backupCode: codes[2] })))
    expect(res.status).toBe(200)
    expect((await db.user.findUnique({ where: { id: u.id } }))?.twoFactorEnabled).toBe(false)
    expect(await db.auditLog.findFirst({ where: { userId: u.id, action: 'user.2fa_disabled' } })).not.toBeNull()
  })

  it('backup codes can be regenerated with a current code; the old ones stop working', async () => {
    const u = await makeUser('regen')
    const { secret, codes } = await enable2fa(u.id)
    const res = await backupCodes.POST(req(u.token, '/api/auth/2fa/backup-codes', json({ token: totpNow(secret) })))
    expect(res.status).toBe(200)
    const fresh = (await res.json()).backupCodes as string[]
    expect(fresh).toHaveLength(10)
    expect(await spendBackupCode(u.id, codes[0])).toBe(false)
    expect(await spendBackupCode(u.id, fresh[0])).toBe(true)
    expect(await db.auditLog.findFirst({ where: { userId: u.id, action: 'user.2fa_backup_codes_regenerated' } })).not.toBeNull()
  })

  it('2FA disable is rate limited per account', async () => {
    const u = await makeUser('dis-rl')
    await enable2fa(u.id)
    const codes: number[] = []
    for (let i = 0; i < 6; i++) {
      codes.push((await disable2fa.POST(req(u.token, '/api/auth/2fa/disable', json({ token: '000000' })))).status)
    }
    expect(codes.slice(0, 5).every((s) => s === 400)).toBe(true)
    expect(codes[5]).toBe(429)
  })
})

describe('password change', () => {
  it('applies the shared policy, is audited, and is rate limited per account', async () => {
    const u = await userWithPassword('pw')
    expect((await password.PATCH(req(u.token, '/api/user/password', json({ currentPassword: 'river-stone-7', newPassword: 'password123' }, 'PATCH')))).status).toBe(400)
    const ok = await password.PATCH(req(u.token, '/api/user/password', json({ currentPassword: 'river-stone-7', newPassword: 'quiet-harbor-58' }, 'PATCH')))
    expect(ok.status).toBe(200)
    expect(await db.auditLog.findFirst({ where: { userId: u.id, action: 'user.password_changed' } })).not.toBeNull()

    const v = await userWithPassword('pw-rl')
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push((await password.PATCH(req(v.token, '/api/user/password', json({ currentPassword: 'wrong-pass-1', newPassword: 'quiet-harbor-58' }, 'PATCH')))).status)
    }
    expect(statuses[5]).toBe(429)
  })
})

describe("other people's records answer 404, not 403", () => {
  let owner: Awaited<ReturnType<typeof makeUser>>, other: Awaited<ReturnType<typeof makeUser>>
  beforeAll(async () => {
    owner = await makeUser('own')
    other = await makeUser('oth')
  })
  it('API keys', async () => {
    const k = await db.apiKey.create({ data: { userId: owner.id, name: 'k', key: `sha256:${uid('k')}`, prefix: 'dh_x' } })
    expect((await apiKey.DELETE(req(other.token, `/api/user/api-keys/${k.id}`, { method: 'DELETE' }), params({ keyId: k.id }))).status).toBe(404)
    expect(await db.apiKey.findUnique({ where: { id: k.id } })).not.toBeNull()
  })
  it('notifications', async () => {
    const n = await db.notification.create({ data: { userId: owner.id, title: 't', message: 'm' } })
    expect((await notification.DELETE(req(other.token, `/api/notifications/${n.id}`, { method: 'DELETE' }) as never, params({ id: n.id }))).status).toBe(404)
    expect(await db.notification.findUnique({ where: { id: n.id } })).not.toBeNull()
  })
  it('teams', async () => {
    const t = await db.team.create({ data: { name: 'T', slug: uid('t'), ownerId: owner.id, members: { create: { userId: owner.id, role: 'owner' } } } })
    expect((await team.GET(req(other.token, `/api/teams/${t.id}`), params({ teamId: t.id }))).status).toBe(404)
    expect((await team.PATCH(req(other.token, `/api/teams/${t.id}`, json({ name: 'x' }, 'PATCH')), params({ teamId: t.id }))).status).toBe(404)
    expect((await team.DELETE(req(other.token, `/api/teams/${t.id}`, { method: 'DELETE' }), params({ teamId: t.id }))).status).toBe(404)
  })
})

describe('team invitations need consent', () => {
  it('pending → accepted through the emailed link by the invited account only, once', async () => {
    const owner = await makeUser('inv-owner')
    const invitee = await makeUser('inv-target')
    const stranger = await makeUser('inv-stranger')
    const t = await db.team.create({ data: { name: 'Inv', slug: uid('inv'), ownerId: owner.id, members: { create: { userId: owner.id, role: 'owner' } } } })
    const sent: string[] = []
    const spy = spyOn(emailLib, 'sendTeamInvitationEmail').mockImplementation(async (_to, _team, url) => {
      sent.push(url)
      return { success: true }
    })
    try {
      const res = await members.POST(req(owner.token, `/api/teams/${t.id}/members`, json({ email: invitee.email.toUpperCase(), role: 'developer' })), params({ teamId: t.id }))
      expect(res.status).toBe(202)
      await new Promise((r) => setTimeout(r, 20))
      expect(await db.teamMember.findFirst({ where: { teamId: t.id, userId: invitee.id } })).toBeNull()
      const list = await (await myInvites.GET(req(invitee.token, '/api/teams/invitations'))).json()
      expect(list.invitations.map((i: { team: { id: string } }) => i.team.id)).toContain(t.id)

      const token = sent[0].match(/team_invite=([a-f0-9]{64})/)![1]
      // Someone else signed in cannot use it.
      expect((await myInvites.POST(req(stranger.token, '/api/teams/invitations', json({ token })))).status).toBe(403)
      expect((await myInvites.POST(req(invitee.token, '/api/teams/invitations', json({ token })))).status).toBe(200)
      expect((await db.teamMember.findFirst({ where: { teamId: t.id, userId: invitee.id } }))?.role).toBe('developer')
      expect((await myInvites.POST(req(invitee.token, '/api/teams/invitations', json({ token })))).status).toBe(410)
      expect(await db.auditLog.findFirst({ where: { userId: invitee.id, action: 'team.member_accept' } })).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('notification preferences are stored per user and respected', () => {
  it('turning a category off stops in-app notifications of that category, not security ones', async () => {
    const u = await makeUser('prefs')
    expect((await prefs.PUT(req(u.token, '/api/user/preferences', json({ notifications: { bogus: true } }, 'PUT')))).status).toBe(400)
    expect((await prefs.PUT(req(u.token, '/api/user/preferences', json({ notifications: { deploymentInApp: 'no' } }, 'PUT')))).status).toBe(400)
    expect((await prefs.PUT(req(u.token, '/api/user/preferences', json({ notifications: { deploymentInApp: false } }, 'PUT')))).status).toBe(200)
    const got = await (await prefs.GET(req(u.token, '/api/user/preferences'))).json()
    expect(got.notifications.deploymentInApp).toBe(false)
    expect(got.notifications.billingInApp).toBe(true)

    expect(await createNotification({ userId: u.id, title: 'Deploy failed', message: 'x', link: '/?tab=hosting&project=p' })).toBeNull()
    expect(await createNotification({ userId: u.id, title: 'Password changed', message: 'x', link: '/?tab=hosting', category: 'security' })).not.toBeNull()
    expect(await createNotification({ userId: u.id, title: 'Invoice', message: 'x', link: '/?tab=billing' })).not.toBeNull()
  })
})

describe('status page honesty', () => {
  it('does not claim everything is verified while some components have no live check', async () => {
    const data = await (await status.GET()).json()
    expect(data.verified).toBe(false)
  })
})
