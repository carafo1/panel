import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireAdminRole, invalidateUserAuthCache, revokeSession } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'
import { sendPasswordResetEmail } from '@/lib/email'
import { issuePasswordResetToken } from '@/lib/password-reset'
import { panelBaseUrl } from '@/lib/brand-config'
import { isOperator } from '@/lib/roles'

/**
 * POST /api/admin/customers/[id]/actions — account actions from Customer 360
 * that had no endpoint yet. Body: { action, reason?, sessionId? }
 *
 *   verify_email          mark the address verified (support confirmed it)
 *   send_password_reset   email the customer a normal 1-hour reset link
 *   revoke_session        end one active session (sessionId)
 *   reset_2fa             SUPER ADMIN ONLY, reason required: turn off the
 *                         customer's two-factor (lost phone, no backup codes).
 *                         The customer is notified in-app and by email.
 *
 * Rules shared by all: the caller is an operator with a login session (no API
 * keys); nobody acts on their own account here; an operator account can only
 * be acted on by a super admin. Every action is audited.
 *
 * Account standing (suspend / restore / fraud), sign-out-everywhere, credit
 * and support access stay on their existing endpoints.
 */
const ACTIONS = ['verify_email', 'send_password_reset', 'revoke_session', 'reset_2fa'] as const
type Action = (typeof ACTIONS)[number]

function fail(error: string, status = 400) {
  return NextResponse.json({ error }, { status })
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return fail('Admin access required', 403)

  const { id } = await params
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; reason?: unknown; sessionId?: unknown }
  const action = typeof body.action === 'string' ? (body.action as Action) : null
  if (!action || !ACTIONS.includes(action)) return fail(`action must be one of: ${ACTIONS.join(', ')}`)
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : ''

  const target = await db.user.findUnique({
    where: { id },
    select: { id: true, email: true, name: true, role: true, emailVerified: true, twoFactorEnabled: true },
  })
  if (!target) return fail('Customer not found', 404)
  if (target.id === admin.userId) return fail('Use your own Settings page for your own account.')
  if (isOperator(target.role) && admin.role !== 'super_admin') {
    return fail('Only a super admin can act on an admin account.', 403)
  }

  const audit = (metadata: Record<string, unknown>) =>
    logAudit({
      userId: admin.userId,
      action: `admin.customer_${action}`,
      resource: 'user',
      resourceId: target.id,
      req: request,
      metadata: { targetEmail: target.email, ...metadata },
    }).catch(() => {})

  try {
    if (action === 'verify_email') {
      if (target.emailVerified) return fail('This email address is already verified.', 409)
      await db.user.update({
        where: { id: target.id },
        data: { emailVerified: true, emailVerificationToken: null, emailVerificationExpiresAt: null },
      })
      await audit({ reason: reason || null })
      return NextResponse.json({ success: true, message: `${target.email} marked as verified.` })
    }

    if (action === 'send_password_reset') {
      const token = await issuePasswordResetToken(target.id)
      const sent = await sendPasswordResetEmail(target.email, `${panelBaseUrl()}?reset_token=${token}`)
      const ok = (sent as { success?: boolean } | undefined)?.success !== false
      await audit({ delivered: ok })
      if (!ok) return fail('The reset link was created but the email could not be sent. Check the mail settings.', 502)
      return NextResponse.json({ success: true, message: `Password reset link sent to ${target.email}. It expires in 1 hour.` })
    }

    if (action === 'revoke_session') {
      const sid = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sid) return fail('sessionId is required')
      const ended = await revokeSession(sid, target.id, 'admin')
      if (!ended) return fail('That session has already ended.', 404)
      await audit({ sessionId: sid })
      return NextResponse.json({ success: true, message: 'Session ended. That device is signed out.' })
    }

    // ── reset_2fa ──────────────────────────────────────────────────────
    if (admin.role !== 'super_admin') return fail('Only a super admin can reset two-factor authentication.', 403)
    if (reason.length < 3) return fail('A reason is required to reset two-factor authentication.')
    if (!target.twoFactorEnabled) return fail('Two-factor authentication is not turned on for this account.', 409)

    await db.user.update({
      where: { id: target.id },
      data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorBackupCodes: null, twoFactorLastStep: null },
    })
    // An admin target loses admin powers until 2FA is back on — apply it now.
    invalidateUserAuthCache(target.id)
    await audit({ reason })
    await createNotification({
      userId: target.id,
      title: 'Two-factor authentication was reset',
      message: `Our support team turned off two-factor authentication on your account. Reason: ${reason}. Turn it back on in Settings → Security.`,
      type: 'warning',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})
    void sendSecurityNoticeEmail(
      target.email,
      target.name,
      'Two-factor authentication was reset',
      `Our support team turned off two-factor authentication on your Apsamo account. Reason given: ${reason}. If you did not ask for this, contact support and change your password.`
    )
    return NextResponse.json({ success: true, message: `Two-factor authentication turned off for ${target.email}. They have been notified.` })
  } catch (error) {
    console.error(`[admin/customers/actions] ${action} failed:`, error)
    return fail('Internal server error', 500)
  }
}
