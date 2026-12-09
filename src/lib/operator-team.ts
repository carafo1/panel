/**
 * Operator console → Admin team: who runs the platform, and how someone new
 * joins it.
 *
 * Joining is an invitation, never a direct grant:
 *   1. a super admin invites an address with a role (admin | super_admin);
 *      an OperatorInvitation holds only the SHA-256 of a single-use token
 *      that expires after INVITE_TTL_MS, and the link is emailed;
 *   2. the invitee opens /operator-invite, sets a name and password: the
 *      account is created with role "user" and the invitation moves to
 *      awaiting_2fa (the token can never be used again);
 *   3. only when they turn on two-factor authentication (POST
 *      /api/auth/2fa/verify → activateOperatorInvitation) is the invited role
 *      written to the account. The role therefore never exists without 2FA,
 *      whatever REQUIRE_ADMIN_2FA says.
 *
 * Removing someone's operator access sets them back to "user", ends every
 * session and deletes their API keys. The last super admin can never be
 * demoted, removed or suspended.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { OPERATOR_ROLES, isOperator, roleLabel } from '@/lib/roles'
import { adminTwoFactorRequired, hashPassword, invalidateUserAuthCache, revokeAllSessions, revokeApiKeys } from '@/lib/auth'
import { cleanName, isValidEmail, normalizeEmail, passwordProblem } from '@/lib/password-policy'
import { panelBaseUrl } from '@/lib/brand-config'
import { escapeHtml, sendEmail } from '@/lib/email'
import { createNotification } from '@/lib/notifications'

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000
export const INVITE_ROLES = ['admin', 'super_admin'] as const
export type InviteRole = (typeof INVITE_ROLES)[number]
const REASON_MIN = 3
const REASON_MAX = 500

export const hashOperatorToken = (token: string) => crypto.createHash('sha256').update(token, 'utf8').digest('hex')

export class TeamError extends Error {
  constructor(message: string, public status = 400, public code = 'invalid') {
    super(message)
  }
}

function needReason(reason: unknown): string {
  const r = typeof reason === 'string' ? reason.trim().slice(0, REASON_MAX) : ''
  if (r.length < REASON_MIN) throw new TeamError('A reason is required.')
  return r
}

// ── Last super admin ──────────────────────────────────────────────────────

/**
 * Super admins who can actually act: active, and with 2FA when the platform
 * requires it for operators (lib/auth effectiveRole).
 */
export async function effectiveSuperAdminIds(): Promise<string[]> {
  const rows = await db.user.findMany({
    where: { role: 'super_admin', status: 'active', ...(adminTwoFactorRequired() ? { twoFactorEnabled: true } : {}) },
    select: { id: true },
  })
  return rows.map((r) => r.id)
}

/** Throws when taking super admin away from `userId` would leave nobody able to act as one. */
export async function assertSuperAdminRemains(userId: string): Promise<void> {
  const target = await db.user.findUnique({ where: { id: userId }, select: { role: true } })
  if (target?.role !== 'super_admin') return
  const others = (await effectiveSuperAdminIds()).filter((id) => id !== userId)
  if (others.length === 0) {
    throw new TeamError('This is the last super admin. Make someone else a super admin first.', 409, 'last_super_admin')
  }
}

// ── Team list ─────────────────────────────────────────────────────────────

export async function listTeam(now = new Date()) {
  const operators = await db.user.findMany({
    where: { role: { in: [...OPERATOR_ROLES] } },
    orderBy: [{ role: 'desc' }, { name: 'asc' }],
    select: { id: true, name: true, email: true, role: true, status: true, statusReason: true, twoFactorEnabled: true, createdAt: true },
  })
  const ids = operators.map((o) => o.id)
  const [lastLogins, liveSessions, invitations] = await Promise.all([
    ids.length
      ? db.auditLog.groupBy({ by: ['userId'], where: { userId: { in: ids }, action: 'user.login', status: 'success' }, _max: { createdAt: true } })
      : Promise.resolve([] as Array<{ userId: string | null; _max: { createdAt: Date | null } }>),
    ids.length
      ? db.session.groupBy({ by: ['userId'], where: { userId: { in: ids }, revokedAt: null, expiresAt: { gt: now }, impersonatedBy: null }, _count: { _all: true }, _max: { lastSeenAt: true } })
      : Promise.resolve([] as Array<{ userId: string; _count: { _all: number }; _max: { lastSeenAt: Date | null } }>),
    db.operatorInvitation.findMany({
      where: { status: { in: ['pending', 'awaiting_2fa'] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
  ])
  const inviterIds = [...new Set(invitations.map((i) => i.invitedById).filter(Boolean) as string[])]
  const inviters = inviterIds.length ? await db.user.findMany({ where: { id: { in: inviterIds } }, select: { id: true, email: true, name: true } }) : []
  const twoFactorRequired = adminTwoFactorRequired()

  return {
    twoFactorRequired,
    operators: operators.map((o) => {
      const login = lastLogins.find((l) => l.userId === o.id)
      const sess = liveSessions.find((s) => s.userId === o.id)
      return {
        ...o,
        createdAt: o.createdAt.toISOString(),
        lastSignInAt: login?._max.createdAt?.toISOString() ?? null,
        lastActiveAt: sess?._max.lastSeenAt?.toISOString() ?? null,
        activeSessions: sess?._count._all ?? 0,
        /** Admin powers paused: the platform requires 2FA for operators and it is off. */
        powersPaused: twoFactorRequired && !o.twoFactorEnabled,
      }
    }),
    invitations: invitations.map((i) => {
      const expired = i.status === 'pending' && i.expiresAt <= now
      const by = inviters.find((u) => u.id === i.invitedById)
      return {
        id: i.id,
        email: i.email,
        role: i.role,
        status: expired ? 'expired' : i.status,
        invitedBy: by ? { id: by.id, email: by.email, name: by.name } : null,
        expiresAt: i.expiresAt.toISOString(),
        acceptedAt: i.acceptedAt?.toISOString() ?? null,
        createdAt: i.createdAt.toISOString(),
      }
    }),
  }
}

// ── Invitations ───────────────────────────────────────────────────────────

function inviteEmail(role: string, url: string, inviterName: string) {
  const r = escapeHtml(roleLabel(role))
  const u = escapeHtml(url)
  return {
    subject: `You're invited to the operator team (${roleLabel(role)})`,
    html: `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;font-size:15px;line-height:1.6;color:#1f2430">
<h1 style="font-size:20px">Operator invitation</h1>
<p>${escapeHtml(inviterName)} invited you to run the platform as <strong>${r}</strong>.</p>
<p>Set your password, then turn on two-factor authentication. The ${r} role is granted only after two-factor is on.</p>
<p style="margin:28px 0"><a href="${u}" style="background:#1f2430;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;display:inline-block">Accept invitation</a></p>
<p style="color:#6b7280;font-size:13px">Or open this link: <a href="${u}">${u}</a><br/>It works once and expires in 72 hours. If you did not expect this, ignore it.</p>
</div>`,
    text: `${inviterName} invited you to the operator team as ${roleLabel(role)}.\n\nAccept (works once, expires in 72 hours): ${url}\n\nYou will set a password and must turn on two-factor authentication before the role is granted.`,
  }
}

/**
 * Invite an operator. One live invitation per address: inviting again
 * replaces the previous link. An address that already has an account is
 * refused: change that account's role instead (Customer 360 / Admin team).
 *
 * Returns the raw token only to the caller (for the email); the database
 * keeps its hash.
 */
export async function createOperatorInvitation(input: { inviterId: string; email: unknown; role: unknown; now?: Date }) {
  const email = normalizeEmail(input.email)
  if (!email || !isValidEmail(email)) throw new TeamError('Enter a valid email address.')
  const role = input.role as InviteRole
  if (!INVITE_ROLES.includes(role)) throw new TeamError('Role must be admin or super_admin.')
  const existing = await db.user.findFirst({ where: { email }, select: { id: true, role: true } })
  if (existing) {
    throw new TeamError(
      isOperator(existing.role)
        ? 'This person is already on the operator team.'
        : 'This address already has an account. Change its role from Customer 360 instead; an admin without two-factor gets no admin powers until they turn it on.',
      409,
      'account_exists'
    )
  }

  const now = input.now ?? new Date()
  const token = crypto.randomBytes(32).toString('base64url')
  const [, invitation] = await db.$transaction([
    db.operatorInvitation.updateMany({ where: { email, status: 'pending' }, data: { status: 'revoked', revokedAt: now } }),
    db.operatorInvitation.create({
      data: { email, role, tokenHash: hashOperatorToken(token), invitedById: input.inviterId, expiresAt: new Date(now.getTime() + INVITE_TTL_MS) },
    }),
  ])

  const inviter = await db.user.findUnique({ where: { id: input.inviterId }, select: { name: true, email: true } })
  const url = `${panelBaseUrl()}/operator-invite?token=${encodeURIComponent(token)}`
  const mail = inviteEmail(role, url, inviter?.name || inviter?.email || 'A super admin')
  const sent = await sendEmail({ to: email, ...mail }).catch(() => ({ success: false, demo: false }))
  // Demo mode "succeeds" without delivering anything.
  const emailSent = !!sent.success && !('demo' in sent && sent.demo)
  return { invitation, token, url, emailSent }
}

type InvitationRow = Awaited<ReturnType<typeof db.operatorInvitation.findFirst>>

async function loadByToken(token: unknown, now: Date): Promise<NonNullable<InvitationRow>> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw new TeamError('This invitation link is not valid.', 404, 'not_found')
  const inv = await db.operatorInvitation.findFirst({ where: { tokenHash: hashOperatorToken(token) } })
  if (!inv) throw new TeamError('This invitation link is not valid.', 404, 'not_found')
  if (inv.status !== 'pending') {
    throw new TeamError(
      inv.status === 'revoked' ? 'This invitation was withdrawn. Ask a super admin for a new one.' : 'This invitation has already been used. Sign in instead.',
      410,
      inv.status
    )
  }
  if (inv.expiresAt <= now) {
    await db.operatorInvitation.updateMany({ where: { id: inv.id, status: 'pending' }, data: { status: 'expired' } })
    throw new TeamError('This invitation has expired. Ask a super admin to invite you again.', 410, 'expired')
  }
  return inv
}

/** What the invite page shows before the invitee commits (no account details). */
export async function previewOperatorInvitation(token: unknown, now = new Date()) {
  const inv = await loadByToken(token, now)
  const inviter = inv.invitedById ? await db.user.findUnique({ where: { id: inv.invitedById }, select: { name: true } }) : null
  return { email: inv.email, role: inv.role, invitedBy: inviter?.name ?? null, expiresAt: inv.expiresAt.toISOString() }
}

/**
 * Accept: create the account (role "user", email verified by the link) and
 * consume the token. The invited role waits for 2FA.
 */
export async function acceptOperatorInvitation(input: { token: unknown; name: unknown; password: unknown; now?: Date }) {
  const now = input.now ?? new Date()
  const inv = await loadByToken(input.token, now)
  const name = cleanName(input.name)
  if (!name.ok) throw new TeamError(name.error)
  const problem = passwordProblem(input.password)
  if (problem) throw new TeamError(problem)
  if (await db.user.findFirst({ where: { email: inv.email }, select: { id: true } })) {
    throw new TeamError('An account with this address already exists. Sign in, and ask a super admin to change its role.', 409, 'account_exists')
  }
  const password = await hashPassword(input.password as string)

  const user = await db.$transaction(async (tx) => {
    // Single use: only one request can move it out of "pending".
    const { count } = await tx.operatorInvitation.updateMany({
      where: { id: inv.id, status: 'pending', expiresAt: { gt: now } },
      data: { status: 'awaiting_2fa', acceptedAt: now },
    })
    if (count !== 1) throw new TeamError('This invitation has already been used. Sign in instead.', 410, 'used')
    const created = await tx.user.create({
      data: { email: inv.email, name: name.value, password, role: 'user', emailVerified: true },
      select: { id: true, email: true, name: true, role: true, emailVerified: true, twoFactorEnabled: true, avatar: true, createdAt: true },
    })
    await tx.operatorInvitation.update({ where: { id: inv.id }, data: { userId: created.id } })
    return created
  })
  return { user, invitation: { id: inv.id, role: inv.role, invitedById: inv.invitedById } }
}

/** The operator role this account is still waiting to receive (after turning on 2FA), if any. */
export async function pendingOperatorSetup(userId: string) {
  const inv = await db.operatorInvitation.findFirst({ where: { userId, status: 'awaiting_2fa' }, orderBy: { createdAt: 'desc' }, select: { id: true, role: true } })
  return inv ? { invitationId: inv.id, role: inv.role } : null
}

/**
 * Grant the invited role once the account has 2FA. Called right after 2FA is
 * turned on; a no-op for everyone without an invitation waiting.
 */
export async function activateOperatorInvitation(userId: string, now = new Date()): Promise<{ role: string; invitedById: string | null } | null> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, twoFactorEnabled: true, status: true } })
  if (!user || !user.twoFactorEnabled || user.status !== 'active') return null
  const inv = await db.operatorInvitation.findFirst({ where: { userId, status: 'awaiting_2fa' }, orderBy: { createdAt: 'desc' } })
  if (!inv) return null
  const { count } = await db.operatorInvitation.updateMany({ where: { id: inv.id, status: 'awaiting_2fa' }, data: { status: 'active', activatedAt: now } })
  if (count !== 1) return null
  await db.user.update({ where: { id: userId }, data: { role: inv.role } })
  invalidateUserAuthCache(userId)
  // Nothing minted before the role should carry into it.
  await revokeApiKeys(userId)
  if (inv.invitedById) {
    await createNotification({
      userId: inv.invitedById,
      title: 'Operator invitation accepted',
      message: `${user.name} (${user.email}) turned on two-factor and is now ${roleLabel(inv.role)}.`,
      type: 'success',
      link: '/?tab=team',
      category: 'security',
    }).catch(() => {})
  }
  return { role: inv.role, invitedById: inv.invitedById }
}

export async function revokeOperatorInvitation(input: { invitationId: unknown; reason: unknown; now?: Date }) {
  const reason = needReason(input.reason)
  if (typeof input.invitationId !== 'string') throw new TeamError('invitationId is required')
  const inv = await db.operatorInvitation.findUnique({ where: { id: input.invitationId } })
  if (!inv) throw new TeamError('Invitation not found', 404)
  if (inv.status !== 'pending' && inv.status !== 'awaiting_2fa') throw new TeamError('This invitation is no longer open.', 409)
  await db.operatorInvitation.update({ where: { id: inv.id }, data: { status: 'revoked', revokedAt: input.now ?? new Date() } })
  return { invitation: inv, reason, message: `Invitation for ${inv.email} withdrawn.` }
}

// ── Removing access ───────────────────────────────────────────────────────

/** Operator → customer: role "user", every session ended, API keys deleted. */
export async function removeOperatorAccess(input: { actorId: string; userId: unknown; reason: unknown }) {
  const reason = needReason(input.reason)
  if (typeof input.userId !== 'string') throw new TeamError('userId is required')
  if (input.userId === input.actorId) throw new TeamError('You cannot remove your own operator access.')
  const target = await db.user.findUnique({ where: { id: input.userId }, select: { id: true, email: true, name: true, role: true } })
  if (!target) throw new TeamError('Operator not found', 404)
  if (!isOperator(target.role)) throw new TeamError('This account has no operator access.', 409)
  await assertSuperAdminRemains(target.id)

  await db.user.update({ where: { id: target.id }, data: { role: 'user' } })
  invalidateUserAuthCache(target.id)
  await revokeAllSessions(target.id, 'admin')
  const apiKeysRevoked = await revokeApiKeys(target.id)
  await createNotification({
    userId: target.id,
    title: 'Operator access removed',
    message: `Your operator access was removed. Reason: ${reason}. Your account remains as a customer account.`,
    type: 'warning',
    category: 'security',
  }).catch(() => {})
  return { target, previousRole: target.role, reason, apiKeysRevoked, message: `${target.email} no longer has operator access.` }
}
