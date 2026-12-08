import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader, invalidateUserAuthCache } from '@/lib/auth'
import { limitSensitiveAction, verifyTotpOnce, spendBackupCode } from '@/lib/account-security'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'

/**
 * POST /api/auth/2fa/disable
 *
 * Turns two-factor authentication off. Needs proof of the second factor, so a
 * stolen session alone cannot remove it: either a current authenticator code
 * (single use) or one of the backup codes (for a lost phone).
 *
 * Body: { token: string } or { backupCode: string }
 * Rate limited per account and per IP. Not available during support access.
 */
export async function POST(request: Request) {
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

    const limited = limitSensitiveAction('2fa-disable', decoded.userId, request, { perUser: 5, perIp: 20, windowMs: 15 * 60_000 })
    if (limited) return limited

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
    }
    const { token: totpToken, backupCode } = body as { token?: unknown; backupCode?: unknown }
    const hasCode = typeof totpToken === 'string' && totpToken.trim() !== ''
    const hasBackup = typeof backupCode === 'string' && backupCode.trim() !== ''
    if (!hasCode && !hasBackup) {
      return NextResponse.json({ error: 'Enter a code from your authenticator app or a backup code' }, { status: 400 })
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, name: true, twoFactorEnabled: true, twoFactorSecret: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      return NextResponse.json({ error: 'Two-factor authentication is not enabled' }, { status: 400 })
    }

    const ok = hasCode ? await verifyTotpOnce(user.id, totpToken) : await spendBackupCode(user.id, backupCode)
    if (!ok) {
      await logAudit({
        userId: user.id,
        action: 'user.2fa_disable_failed',
        resource: 'user',
        resourceId: user.id,
        req: request,
        status: 'failure',
        metadata: { method: hasCode ? 'totp' : 'backup_code' },
      })
      return NextResponse.json({ error: hasCode ? 'Invalid verification code' : 'Invalid backup code' }, { status: 400 })
    }

    await db.user.update({
      where: { id: user.id },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorBackupCodes: null,
        twoFactorLastStep: null,
      },
    })
    // Without 2FA an admin is treated as a regular user — apply it now.
    invalidateUserAuthCache(user.id)

    await logAudit({
      userId: user.id,
      action: 'user.2fa_disabled',
      resource: 'user',
      resourceId: user.id,
      req: request,
      metadata: { method: hasCode ? 'totp' : 'backup_code' },
    })
    await createNotification({
      userId: user.id,
      title: 'Two-factor authentication turned off',
      message: 'Two-factor authentication was turned off for your account. If this was not you, change your password and turn it back on.',
      type: 'warning',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})
    void sendSecurityNoticeEmail(user.email, user.name, 'Two-factor authentication was turned off', 'Two-factor authentication was just turned off for your Apsamo account.')

    return NextResponse.json({ success: true, twoFactorEnabled: false })
  } catch (error) {
    console.error('2FA disable error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
