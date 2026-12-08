import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit'
import { pendingInvitationsFor, acceptInvitation, afterAccept, InvitationError } from '@/lib/team-invitations'

/**
 * GET  /api/teams/invitations            my pending invitations
 * POST /api/teams/invitations  { token }  accept through the emailed link
 *
 * The invitation must have been sent to the signed-in account's address.
 */
async function auth(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const decoded = token ? await verifyTokenFresh(token) : null
  if (!decoded) return null
  return db.user.findUnique({ where: { id: decoded.userId }, select: { id: true, email: true, name: true } })
}

export async function GET(request: Request) {
  const user = await auth(request)
  if (!user) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  return NextResponse.json({ invitations: await pendingInvitationsFor(user.email) }, { headers: { 'Cache-Control': 'no-store' } })
}

async function postHandler(request: Request) {
  try {
    const user = await auth(request)
    if (!user) return NextResponse.json({ error: 'Sign in to accept the invitation', code: 'sign_in' }, { status: 401 })
    const body = (await request.json().catch(() => null)) as { token?: unknown } | null
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!/^[a-f0-9]{64}$/.test(token)) {
      return NextResponse.json({ error: 'This invitation link is invalid.' }, { status: 400 })
    }
    const result = await acceptInvitation({ token }, user)
    await afterAccept(request, user, result)
    return NextResponse.json({ success: true, team: result.team, role: result.role })
  } catch (error) {
    if (error instanceof InvitationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    }
    console.error('Accept invitation error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export const POST = withRateLimit(postHandler, { limit: 20, windowMs: 60_000 })
