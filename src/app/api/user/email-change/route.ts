import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit'
import { confirmEmailChange } from '@/lib/email-change'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'

/**
 * POST   /api/user/email-change   { token }   confirm (from the link sent to the new address)
 * DELETE /api/user/email-change               cancel the pending change (signed in)
 *
 * Confirming needs no session: the token proves control of the new mailbox,
 * and the request itself already required the password (and 2FA code).
 */
async function postHandler(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as { token?: unknown } | null
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!token) return NextResponse.json({ error: 'Confirmation token is required' }, { status: 400 })

    const result = await confirmEmailChange(token)
    if (!result.ok) {
      const error =
        result.reason === 'expired'
          ? 'This confirmation link has expired. Ask for the change again in Settings.'
          : result.reason === 'taken'
            ? 'That email address is no longer available. Choose another one in Settings.'
            : 'This confirmation link is invalid or was already used.'
      return NextResponse.json({ error, code: result.reason }, { status: 400 })
    }

    await logAudit({
      userId: result.userId,
      action: 'user.email_change',
      resource: 'user',
      resourceId: result.userId,
      req: request,
      metadata: { from: result.oldEmail, to: result.newEmail },
    })
    await createNotification({
      userId: result.userId,
      title: 'Email address changed',
      message: `Your account email is now ${result.newEmail}.`,
      type: 'success',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})

    return NextResponse.json({ success: true, email: result.newEmail })
  } catch (error) {
    console.error('Confirm email change error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60_000 })

export async function DELETE(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const decoded = token ? await verifyTokenFresh(token) : null
  if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  const { count } = await db.emailChangeRequest.deleteMany({ where: { userId: decoded.userId } })
  if (count) {
    await logAudit({
      userId: decoded.userId,
      action: 'user.email_change_cancelled',
      resource: 'user',
      resourceId: decoded.userId,
      req: request,
    })
  }
  return NextResponse.json({ success: true })
}
