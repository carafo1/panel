import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'

/**
 * GET    /api/teams/:teamId/invitations           pending invitations (owner/admin)
 * DELETE /api/teams/:teamId/invitations?id=…      revoke one (owner/admin)
 *
 * Non-members get 404 for the team; members without rights get 403.
 */
async function load(request: Request, teamId: string) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const decoded = token ? await verifyTokenFresh(token) : null
  if (!decoded) return { res: NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 }) }
  const membership = await db.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: decoded.userId } } })
  if (!membership) return { res: NextResponse.json({ error: 'Team not found' }, { status: 404 }) }
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    return { res: NextResponse.json({ error: 'Only owner or admin can manage invitations' }, { status: 403 }) }
  }
  return { decoded }
}

export async function GET(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const { teamId } = await params
  const r = await load(request, teamId)
  if (r.res) return r.res
  const rows = await db.teamInvitation.findMany({
    where: { teamId, status: 'pending', expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { id: true, email: true, role: true, expiresAt: true, createdAt: true },
  })
  return NextResponse.json({
    invitations: rows.map((i) => ({ ...i, expiresAt: i.expiresAt.toISOString(), createdAt: i.createdAt.toISOString() })),
  })
}

export async function DELETE(request: Request, { params }: { params: Promise<{ teamId: string }> }) {
  const { teamId } = await params
  const r = await load(request, teamId)
  if (r.res) return r.res
  const id = new URL(request.url).searchParams.get('id') || ''
  const { count } = await db.teamInvitation.updateMany({
    where: { id, teamId, status: 'pending' },
    data: { status: 'revoked', respondedAt: new Date() },
  })
  if (count === 0) return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
  await logAudit({
    userId: r.decoded.userId,
    action: 'team.invite_revoked',
    resource: 'team',
    resourceId: teamId,
    req: request,
    metadata: { invitationId: id },
  })
  return NextResponse.json({ success: true })
}
