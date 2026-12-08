/**
 * Team invitations.
 *
 * Inviting someone no longer adds them to the team. It creates a
 * TeamInvitation (hashed single-use token, 7-day expiry, status) and emails a
 * link. Membership is created only when the invitee — signed in with the
 * invited address — accepts, either from the pending list in the panel
 * (Teams) or through the emailed link (?team_invite=…).
 *
 * The inviter always gets the same answer and an email is always sent, so the
 * invite form cannot be used to find out whether an address is registered.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { panelBaseUrl } from '@/lib/brand-config'
import { sendTeamInvitationEmail } from '@/lib/email'
import { createNotification } from '@/lib/notifications'
import { logAudit } from '@/lib/audit'

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const INVITABLE_ROLES = ['admin', 'developer', 'viewer'] as const
export type InvitableRole = (typeof INVITABLE_ROLES)[number]

export const hashInviteToken = (token: string) => crypto.createHash('sha256').update(token, 'utf8').digest('hex')

export class InvitationError extends Error {
  constructor(message: string, public status = 400, public code = 'invalid') {
    super(message)
  }
}

/** Create (or re-send) an invitation. Never reveals whether the address has an account. */
export async function inviteToTeam(opts: {
  team: { id: string; name: string }
  inviterId: string
  email: string
  role: InvitableRole
}): Promise<{ sent: boolean }> {
  const email = opts.email
  const existingUser = await db.user.findUnique({ where: { email }, select: { id: true } })
  if (existingUser) {
    const member = await db.teamMember.findUnique({
      where: { teamId_userId: { teamId: opts.team.id, userId: existingUser.id } },
      select: { id: true },
    })
    // Already in the team: nothing to send (the inviter can see the member list).
    if (member) return { sent: false }
  }

  const token = crypto.randomBytes(32).toString('hex')
  await db.$transaction([
    // One live invitation per address per team: a re-invite replaces the old link.
    db.teamInvitation.updateMany({
      where: { teamId: opts.team.id, email, status: 'pending' },
      data: { status: 'revoked', respondedAt: new Date() },
    }),
    db.teamInvitation.create({
      data: {
        teamId: opts.team.id,
        email,
        role: opts.role,
        tokenHash: hashInviteToken(token),
        invitedById: opts.inviterId,
        expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      },
    }),
  ])

  if (existingUser) {
    await createNotification({
      userId: existingUser.id,
      title: 'Team invitation',
      message: `You've been invited to join the team ${opts.team.name}. Open Teams to accept or decline.`,
      type: 'info',
      link: '/?tab=teams',
      category: 'team',
    }).catch(() => {})
  }

  const inviteUrl = `${panelBaseUrl()}?team_invite=${token}`
  // Not awaited: response time must not depend on the mail (or on whether the
  // address is registered).
  void sendTeamInvitationEmail(email, opts.team.name, inviteUrl).catch((err) =>
    console.error('[teams] invitation email failed:', err instanceof Error ? err.message : err)
  )
  return { sent: true }
}

/** Pending, unexpired invitations addressed to this email. */
export async function pendingInvitationsFor(email: string) {
  const rows = await db.teamInvitation.findMany({
    where: { email: email.toLowerCase(), status: 'pending', expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      team: { select: { id: true, name: true } },
      invitedBy: { select: { name: true } },
    },
  })
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    team: r.team,
    invitedBy: r.invitedBy?.name ?? null,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
  }))
}

type Invitee = { id: string; email: string }

async function loadForInvitee(where: { id: string } | { tokenHash: string }, user: Invitee) {
  const inv = await db.teamInvitation.findFirst({ where, include: { team: { select: { id: true, name: true } } } })
  // Someone else's invitation looks exactly like a missing one.
  if (!inv || inv.email !== user.email.toLowerCase()) {
    if (inv && 'tokenHash' in where) {
      throw new InvitationError(
        `This invitation was sent to a different email address. Sign in with that address to accept it.`,
        403,
        'wrong_account'
      )
    }
    throw new InvitationError('Invitation not found', 404, 'not_found')
  }
  if (inv.status !== 'pending') throw new InvitationError('This invitation is no longer valid.', 410, inv.status)
  if (inv.expiresAt <= new Date()) {
    await db.teamInvitation.updateMany({ where: { id: inv.id, status: 'pending' }, data: { status: 'expired' } })
    throw new InvitationError('This invitation has expired. Ask the team owner to invite you again.', 410, 'expired')
  }
  return inv
}

/** Accept: becomes a member with the invited role. Single use. */
export async function acceptInvitation(where: { id: string } | { token: string }, user: Invitee) {
  const inv = await loadForInvitee('token' in where ? { tokenHash: hashInviteToken(where.token) } : { id: where.id }, user)
  await db.$transaction(async (tx) => {
    const { count } = await tx.teamInvitation.updateMany({
      where: { id: inv.id, status: 'pending' },
      data: { status: 'accepted', respondedAt: new Date() },
    })
    if (count !== 1) throw new InvitationError('This invitation is no longer valid.', 410, 'used')
    const existing = await tx.teamMember.findUnique({ where: { teamId_userId: { teamId: inv.teamId, userId: user.id } } })
    if (!existing) {
      await tx.teamMember.create({ data: { teamId: inv.teamId, userId: user.id, role: inv.role } })
    }
  })
  return { team: inv.team, role: inv.role, invitationId: inv.id, invitedById: inv.invitedById }
}

export async function declineInvitation(id: string, user: Invitee) {
  const inv = await loadForInvitee({ id }, user)
  await db.teamInvitation.updateMany({
    where: { id: inv.id, status: 'pending' },
    data: { status: 'declined', respondedAt: new Date() },
  })
  return { team: inv.team, invitationId: inv.id, invitedById: inv.invitedById }
}

/** Audit + tell the inviter. */
export async function afterAccept(
  request: Request,
  user: { id: string; name: string },
  result: { team: { id: string; name: string }; role: string; invitationId: string; invitedById: string | null }
) {
  await logAudit({
    userId: user.id,
    action: 'team.member_accept',
    resource: 'team',
    resourceId: result.team.id,
    req: request,
    metadata: { invitationId: result.invitationId, role: result.role },
  })
  if (result.invitedById) {
    await createNotification({
      userId: result.invitedById,
      title: 'Invitation accepted',
      message: `${user.name} joined the team ${result.team.name}.`,
      type: 'success',
      link: '/?tab=teams',
      category: 'team',
    }).catch(() => {})
  }
}
