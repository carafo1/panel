import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { generateBackupCodes, hashBackupCodes } from '@/lib/totp'
import { limitSensitiveAction, verifyTotpOnce, backupCodesLeft } from '@/lib/account-security'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'

async function auth(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  return token ? verifyTokenFresh(token) : null
}

/** GET /api/auth/2fa/backup-codes — how many unused backup codes are left. */
export async function GET(request: Request) {
  const decoded = await auth(request)
  if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  const user = await db.user.findUnique({
    where: { id: decoded.userId },
    select: { twoFactorEnabled: true, twoFactorBackupCodes: true },
  })
  if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 })
  return NextResponse.json(
    { twoFactorEnabled: user.twoFactorEnabled, remaining: user.twoFactorEnabled ? backupCodesLeft(user.twoFactorBackupCodes) : 0 },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}

/**
 * POST /api/auth/2fa/backup-codes   { token }
 *
 * Replaces every backup code with 10 new ones (the old ones stop working).
 * Needs a current authenticator code. The new codes are returned once.
 */
export async function POST(request: Request) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    if (decoded.impersonatedBy) {
      return NextResponse.json({ error: 'Not available during support access' }, { status: 403 })
    }
    const limited = limitSensitiveAction('2fa-backup-codes', decoded.userId, request, { perUser: 5, perIp: 20, windowMs: 15 * 60_000 })
    if (limited) return limited

    const body = (await request.json().catch(() => null)) as { token?: unknown } | null
    if (!body || typeof body.token !== 'string' || !body.token.trim()) {
      return NextResponse.json({ error: 'Enter the 6-digit code from your authenticator app' }, { status: 400 })
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, twoFactorEnabled: true },
    })
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 })
    if (!user.twoFactorEnabled) {
      return NextResponse.json({ error: 'Two-factor authentication is not enabled' }, { status: 400 })
    }
    if (!(await verifyTotpOnce(user.id, body.token))) {
      return NextResponse.json({ error: 'Invalid verification code' }, { status: 400 })
    }

    const backupCodes = generateBackupCodes(10)
    await db.user.update({
      where: { id: user.id },
      data: { twoFactorBackupCodes: await hashBackupCodes(backupCodes) },
    })

    await logAudit({
      userId: user.id,
      action: 'user.2fa_backup_codes_regenerated',
      resource: 'user',
      resourceId: user.id,
      req: request,
    })
    await createNotification({
      userId: user.id,
      title: 'New backup codes created',
      message: 'Your two-factor backup codes were replaced. The old codes no longer work.',
      type: 'info',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})

    return NextResponse.json({ backupCodes }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('2FA backup codes error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
