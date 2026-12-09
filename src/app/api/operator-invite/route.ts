/**
 * Accepting an operator invitation (public: the invitee has no account yet).
 *
 * GET  /api/operator-invite?token=…  what the invitation is for (address,
 *      role, who invited), or 404 / 410 when it is invalid, used or expired.
 * POST /api/operator-invite  { token, name, password }  creates the account
 *      (role "user", email verified by the link), consumes the token and
 *      signs the invitee in. The invited role is granted only after they turn
 *      on two-factor (lib/operator-team activateOperatorInvitation), which the
 *      invite page walks them through next.
 *
 * Never blocked by maintenance mode: it creates operators.
 */
import { NextResponse } from 'next/server'
import { issueSession } from '@/lib/auth'
import { attachSession } from '@/lib/session'
import { logAudit } from '@/lib/audit'
import { withRateLimit } from '@/lib/rate-limit'
import { acceptOperatorInvitation, previewOperatorInvitation, TeamError } from '@/lib/operator-team'

async function getHandler(request: Request) {
  try {
    const token = new URL(request.url).searchParams.get('token')
    return NextResponse.json({ invitation: await previewOperatorInvitation(token) })
  } catch (error) {
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    console.error('[operator-invite] preview failed:', error)
    return NextResponse.json({ error: 'Could not open the invitation' }, { status: 500 })
  }
}

async function postHandler(request: Request) {
  const body = (await request.json().catch(() => null)) as { token?: unknown; name?: unknown; password?: unknown } | null
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
  try {
    const { user, invitation } = await acceptOperatorInvitation({ token: body.token, name: body.name, password: body.password })
    await logAudit({
      userId: user.id,
      action: 'user.operator_invite_accepted',
      resource: 'operator_invitation',
      resourceId: invitation.id,
      req: request,
      metadata: { email: user.email, invitedRole: invitation.role, invitedBy: invitation.invitedById },
    })
    const token = await issueSession({ userId: user.id, email: user.email, role: user.role }, request)
    return attachSession(
      NextResponse.json({
        success: true,
        user: { ...user, createdAt: user.createdAt.toISOString() },
        pendingRole: invitation.role,
        token,
        message: 'Account created. Turn on two-factor authentication to receive your operator role.',
      }),
      token,
      request
    )
  } catch (error) {
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    console.error('[operator-invite] accept failed:', error)
    return NextResponse.json({ error: 'Could not accept the invitation' }, { status: 500 })
  }
}

export const GET = withRateLimit(getHandler, { limit: 30, windowMs: 60_000 })
export const POST = withRateLimit(postHandler, { limit: 5, windowMs: 60_000 })
