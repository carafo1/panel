import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { inviteToTeam, INVITABLE_ROLES, type InvitableRole } from '@/lib/team-invitations'
import { isValidEmail, normalizeEmail } from '@/lib/password-policy'
import { limitSensitiveAction } from '@/lib/account-security'
import { logAudit } from '@/lib/audit'

/**
 * POST /api/teams/:teamId/members   { email, role }
 *
 * Sends an INVITATION (lib/team-invitations). The person becomes a member
 * only after accepting. The answer is the same whether or not the address is
 * registered. Owner or admin only; non-members get 404.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ teamId: string }> }
) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    if (!token) {
      return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
    }
    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }

    const { teamId } = await params
    const team = await db.team.findUnique({ where: { id: teamId }, select: { id: true, name: true } })
    const membership = team
      ? await db.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: decoded.userId } } })
      : null
    // A team the caller is not in does not exist for them.
    if (!team || !membership) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 })
    }
    if (membership.role !== 'owner' && membership.role !== 'admin') {
      return NextResponse.json({ error: 'Only owner or admin can invite members' }, { status: 403 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
    }
    const { email: rawEmail, role } = body as { email?: unknown; role?: unknown }

    if (typeof rawEmail !== 'string' || !rawEmail.trim()) {
      return NextResponse.json({ error: 'Email is required' }, { status: 400 })
    }
    const email = normalizeEmail(rawEmail)
    if (!isValidEmail(email)) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 })
    }
    if (role !== undefined && !INVITABLE_ROLES.includes(role as InvitableRole)) {
      return NextResponse.json({ error: 'Role must be admin, developer or viewer' }, { status: 400 })
    }
    // Only the owner may hand out admin.
    const memberRole: InvitableRole = (role as InvitableRole | undefined) ?? 'developer'
    if (memberRole === 'admin' && membership.role !== 'owner') {
      return NextResponse.json({ error: 'Only the team owner can invite admins' }, { status: 403 })
    }

    // Invitations send email: bounded per inviter and per IP.
    const limited = limitSensitiveAction('team-invite', decoded.userId, request, { perUser: 20, perIp: 40, windowMs: 60 * 60_000 })
    if (limited) return limited

    await inviteToTeam({ team, inviterId: decoded.userId, email, role: memberRole })

    await logAudit({
      userId: decoded.userId,
      action: 'team.member_invite',
      resource: 'team',
      resourceId: team.id,
      req: request,
      metadata: { email, role: memberRole },
    })

    return NextResponse.json(
      {
        message: 'Invitation sent. The person joins the team once they accept it.',
      },
      { status: 202 }
    )
  } catch (error) {
    console.error('Invite member error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
