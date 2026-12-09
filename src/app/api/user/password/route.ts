import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import {
  verifyTokenFresh,
  extractTokenFromHeader,
  hashPassword,
  verifyPassword,
  revokeAllSessions,
  revokeApiKeys,
  issueSession,
} from '@/lib/auth'
import { attachSession } from '@/lib/session'
import { passwordProblem } from '@/lib/password-policy'
import { limitSensitiveAction } from '@/lib/account-security'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'

/**
 * PATCH /api/user/password   { currentPassword, newPassword }
 *
 * Rate limited per account and per IP (guessing the current password from a
 * stolen session), checked against the shared password policy, audited, and
 * every other session is signed out.
 */
export async function PATCH(request: Request) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    if (!token) {
      return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
    }
    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    if (decoded.impersonatedBy) {
      return NextResponse.json({ error: 'Not available during support access' }, { status: 403 })
    }

    const limited = limitSensitiveAction('password-change', decoded.userId, request, { perUser: 5, perIp: 20, windowMs: 15 * 60_000 })
    if (limited) return limited

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
    }
    const { currentPassword, newPassword } = body as { currentPassword?: unknown; newPassword?: unknown }

    if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string' || !newPassword) {
      return NextResponse.json({ error: 'Current password and new password are required' }, { status: 400 })
    }
    const problem = passwordProblem(newPassword)
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 })
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, name: true, password: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    if (!(await verifyPassword(currentPassword, user.password))) {
      await logAudit({
        userId: user.id,
        action: 'user.password_change_failed',
        resource: 'user',
        resourceId: user.id,
        req: request,
        status: 'failure',
        metadata: { reason: 'bad_current_password' },
      })
      return NextResponse.json({ error: 'Current password is incorrect' }, { status: 400 })
    }
    if (await verifyPassword(newPassword, user.password)) {
      return NextResponse.json({ error: 'The new password must be different from the current one' }, { status: 400 })
    }

    await db.user.update({
      where: { id: user.id },
      data: { password: await hashPassword(newPassword) },
    })

    // A password change is often a response to suspected compromise: end
    // every other login (any device, any copied token) and keep only this one,
    // on a fresh session.
    await revokeAllSessions(user.id, 'password_change')
    // API keys too: a key created by whoever knew the old password must not
    // survive the change that was meant to lock them out.
    await revokeApiKeys(user.id)
    const fresh = await issueSession({ userId: user.id, email: decoded.email, role: decoded.role }, request)

    await logAudit({ userId: user.id, action: 'user.password_changed', resource: 'user', resourceId: user.id, req: request })
    await createNotification({
      userId: user.id,
      title: 'Password changed',
      message: 'Your password was changed and other devices were signed out.',
      type: 'info',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})
    void sendSecurityNoticeEmail(user.email, user.name, 'Your password was changed', 'The password for your Apsamo account was just changed. Other devices were signed out.')

    return attachSession(
      NextResponse.json({ message: 'Password updated. You have been signed out on all other devices.' }),
      fresh,
      request
    )
  } catch (error) {
    console.error('Change password error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
