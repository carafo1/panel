import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { acceptInvitation, declineInvitation, afterAccept, InvitationError } from '@/lib/team-invitations'
import { logAudit } from '@/lib/audit'

/**
 * POST /api/teams/invitations/:id   { action: "accept" | "decline" }
 *
 * From the pending list in the panel. An invitation addressed to someone
 * else answers 404, like one that does not exist.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    const decoded = token ? await verifyTokenFresh(token) : null
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const user = await db.user.findUnique({ where: { id: decoded.userId }, select: { id: true, email: true, name: true } })
    if (!user) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })

    const { id } = await params
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null
    const action = body?.action
    if (action !== 'accept' && action !== 'decline') {
      return NextResponse.json({ error: 'action must be "accept" or "decline"' }, { status: 400 })
    }

    if (action === 'accept') {
      const result = await acceptInvitation({ id }, user)
      await afterAccept(request, user, result)
      return NextResponse.json({ success: true, team: result.team, role: result.role })
    }

    const result = await declineInvitation(id, user)
    await logAudit({
      userId: user.id,
      action: 'team.member_decline',
      resource: 'team',
      resourceId: result.team.id,
      req: request,
      metadata: { invitationId: result.invitationId },
    })
    return NextResponse.json({ success: true })
  } catch (error) {
    if (error instanceof InvitationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    }
    console.error('Respond to invitation error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
