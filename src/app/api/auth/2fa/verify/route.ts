import { NextResponse } from 'next/server'
import { withRateLimit } from '@/lib/rate-limit'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader, invalidateUserAuthCache } from '@/lib/auth'
import {
  matchTotpStep,
  generateBackupCodes,
  hashBackupCodes,
} from '@/lib/totp'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { activateOperatorInvitation } from '@/lib/operator-team'

/**
 * POST /api/auth/2fa/verify
 *
 * Completes the 2FA enrollment flow. The authenticated user submits the
 * secret returned from /api/auth/2fa/setup along with the 6-digit token
 * shown by their authenticator app. If the token is valid we persist the
 * secret, enable 2FA, and generate 10 single-use backup codes (hashed
 * with bcrypt).
 *
 * Body:
 *   { secret: string, token: string }
 *
 * Response:
 *   { success: true, backupCodes: string[] }
 *
 * Backup codes are returned in plaintext ONLY here — they are stored
 * hashed and can never be retrieved again. The UI must prompt the user
 * to save them immediately.
 */
async function postHandler(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)
    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }
    // Support access must not enrol 2FA or mint API keys: either would give the
    // operator a credential that outlives the 1-hour support session.
    if (decoded.impersonatedBy) {
      return NextResponse.json({ error: 'Not available during support access', code: 'SUPPORT_ACCESS' }, { status: 403 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { secret, token: totpToken } = body as { secret?: unknown; token?: unknown }

    // A base32 TOTP secret; bounded so junk cannot be stored.
    if (typeof secret !== 'string' || typeof totpToken !== 'string' || !/^[A-Z2-7]{16,128}=*$/.test(secret)) {
      return NextResponse.json(
        { error: 'Secret and token are required' },
        { status: 400 }
      )
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, twoFactorEnabled: true },
    })

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      )
    }

    if (user.twoFactorEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is already enabled' },
        { status: 400 }
      )
    }

    // Confirm the user can actually generate a valid token for this
    // secret before we persist anything.
    const step = matchTotpStep(totpToken, secret)
    if (step === null) {
      return NextResponse.json(
        { error: 'Invalid verification code. Make sure your device time is correct and try again.' },
        { status: 400 }
      )
    }

    // Generate, hash, and store backup codes. The plaintext versions are
    // returned to the caller exactly once.
    const backupCodes = generateBackupCodes(10)
    const hashedBackupCodes = await hashBackupCodes(backupCodes)

    await db.user.update({
      where: { id: user.id },
      data: {
        twoFactorSecret: secret,
        twoFactorEnabled: true,
        twoFactorBackupCodes: hashedBackupCodes,
        // The code used to enrol cannot be replayed to sign in.
        twoFactorLastStep: step,
      },
    })
    await logAudit({ userId: user.id, action: 'user.2fa_enabled', resource: 'user', resourceId: user.id, req: request })
    await createNotification({
      userId: user.id,
      title: 'Two-factor authentication turned on',
      message: 'Your account now asks for a code from your authenticator app when you sign in.',
      type: 'success',
      link: '/?tab=settings',
      category: 'security',
    }).catch(() => {})
    // Admin powers wait for 2FA (lib/auth effectiveRole) — grant them now.
    invalidateUserAuthCache(user.id)

    // An accepted operator invitation waits for exactly this: grant the role.
    const operator = await activateOperatorInvitation(user.id).catch((err) => {
      console.error('[2fa/verify] operator activation failed:', err)
      return null
    })
    if (operator) {
      await logAudit({
        userId: user.id,
        action: 'user.operator_role_activated',
        resource: 'user',
        resourceId: user.id,
        req: request,
        metadata: { role: operator.role, invitedBy: operator.invitedById },
      })
    }

    return NextResponse.json({
      success: true,
      twoFactorEnabled: true,
      backupCodes,
      ...(operator ? { operatorRole: operator.role } : {}),
    })
  } catch (error) {
    console.error('2FA verify error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// Rate limited: see lib/rate-limit. 10 requests per 60s per IP.
export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60000 })
