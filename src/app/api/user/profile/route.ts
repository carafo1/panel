import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader, verifyPassword } from '@/lib/auth'
import { cleanName, isValidEmail, normalizeEmail } from '@/lib/password-policy'
import { checkSecondFactor, limitSensitiveAction } from '@/lib/account-security'
import { requestEmailChange } from '@/lib/email-change'
import { logAudit } from '@/lib/audit'

/**
 * PATCH /api/user/profile   { name?, email?, currentPassword?, code? }
 *
 * - name: trimmed, 1–100 characters.
 * - email: NOT applied here. Needs the current password (and the 2FA code
 *   when 2FA is on); a confirmation link goes to the new address and a notice
 *   to the old one (lib/email-change). Refused during support access.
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

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
    }
    const input = body as { name?: unknown; email?: unknown; currentPassword?: unknown; code?: unknown }

    if (input.name === undefined && input.email === undefined) {
      return NextResponse.json({ error: 'At least one field (name or email) must be provided' }, { status: 400 })
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, name: true, email: true, password: true, twoFactorEnabled: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    let name: string | undefined
    if (input.name !== undefined) {
      const checked = cleanName(input.name)
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })
      name = checked.value
    }

    let newEmail: string | undefined
    if (input.email !== undefined) {
      if (typeof input.email !== 'string') {
        return NextResponse.json({ error: 'Invalid email format' }, { status: 400 })
      }
      const e = normalizeEmail(input.email)
      if (!isValidEmail(e)) {
        return NextResponse.json({ error: 'Invalid email format' }, { status: 400 })
      }
      if (e !== user.email.toLowerCase()) newEmail = e
    }

    if (newEmail) {
      if (decoded.impersonatedBy) {
        return NextResponse.json({ error: 'The email address cannot be changed during support access' }, { status: 403 })
      }
      const limited = limitSensitiveAction('email-change', user.id, request, { perUser: 5, perIp: 20, windowMs: 15 * 60_000 })
      if (limited) return limited
      if (typeof input.currentPassword !== 'string' || !(await verifyPassword(input.currentPassword, user.password))) {
        await logAudit({
          userId: user.id,
          action: 'user.email_change_failed',
          resource: 'user',
          resourceId: user.id,
          req: request,
          status: 'failure',
          metadata: { reason: 'bad_password' },
        })
        return NextResponse.json({ error: 'Enter your current password to change your email address', code: 'password_required' }, { status: 400 })
      }
      if (!(await checkSecondFactor(user, { code: input.code }))) {
        return NextResponse.json(
          { error: 'Enter the 6-digit code from your authenticator app', code: 'two_factor_required' },
          { status: 400 }
        )
      }
    }

    const updated = name && name !== user.name
      ? await db.user.update({ where: { id: user.id }, data: { name } })
      : await db.user.findUniqueOrThrow({ where: { id: user.id } })

    if (newEmail) {
      await requestEmailChange({ id: user.id, email: user.email, name: updated.name }, newEmail)
      await logAudit({
        userId: user.id,
        action: 'user.email_change_requested',
        resource: 'user',
        resourceId: user.id,
        req: request,
        metadata: { to: newEmail },
      })
    }

    return NextResponse.json({
      user: {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        role: decoded.role,
        avatar: updated.avatar,
        emailVerified: updated.emailVerified,
        twoFactorEnabled: updated.twoFactorEnabled,
        pendingEmail: newEmail ?? null,
      },
      ...(newEmail
        ? {
            message: `We sent a confirmation link to ${newEmail}. Your email address changes when you open it. Your current address keeps working until then.`,
          }
        : {}),
    })
  } catch (error) {
    console.error('Update profile error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
