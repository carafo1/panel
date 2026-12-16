import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyPassword, issueSession, generateTwoFactorTempToken, effectiveRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { withRateLimit } from '@/lib/rate-limit'
import { attachSession } from '@/lib/session'
import { normalizeEmail } from '@/lib/password-policy'
import { findUserIdByEmail } from '@/lib/account-security'
import { signInDeveloperTools } from '@/lib/developer-tools'

// Brute-force protection: 10 login attempts per IP per minute.
export const POST = withRateLimit(loginHandler, { limit: 10, windowMs: 60_000 })

async function loginHandler(request: Request) {
  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { password } = body as { password?: unknown }
    // Lower-cased: addresses are case-insensitive (lib/password-policy).
    const email = normalizeEmail(body.email)

    if (!email || typeof password !== 'string' || !password) {
      return NextResponse.json(
        { error: 'Email and password are required' },
        { status: 400 }
      )
    }

    // Find user
    const userId = await findUserIdByEmail(body.email)
    const user = userId ? await db.user.findUnique({ where: { id: userId } }) : null
    if (!user) {
      // Audit failed login (unknown user - no userId)
      await logAudit({
        action: 'user.login_failed',
        resource: 'user',
        req: request,
        status: 'failure',
        metadata: { email, reason: 'user_not_found' },
      })
      return NextResponse.json(
        { error: 'Invalid email or password' },
        { status: 401 }
      )
    }

    // Verify password
    const isValid = await verifyPassword(password, user.password)
    if (!isValid) {
      // Audit failed login (bad password)
      await logAudit({
        userId: user.id,
        action: 'user.login_failed',
        resource: 'user',
        resourceId: user.id,
        req: request,
        status: 'failure',
        metadata: { email, reason: 'invalid_password' },
      })
      return NextResponse.json(
        { error: 'Invalid email or password' },
        { status: 401 }
      )
    }

    // ── Account standing gate ───────────────────────────────────────────
    // Checked AFTER the password so we never reveal an account's status to
    // someone who can't authenticate as them. A suspended/fraud/closed
    // account gets a clear message rather than a confusing "invalid password".
    const accountStatus = (user as { status?: string }).status || 'active'
    if (accountStatus !== 'active') {
      await logAudit({
        userId: user.id,
        action: 'user.login_blocked',
        resource: 'user',
        resourceId: user.id,
        req: request,
        status: 'failure',
        metadata: { email, reason: `account_${accountStatus}` },
      })
      const messages: Record<string, string> = {
        suspended:
          'Your account is suspended. Please contact support to restore access.',
        fraud:
          'Your account is under review and access is temporarily disabled. Please contact support.',
        closed: 'This account has been closed.',
      }
      return NextResponse.json(
        { error: messages[accountStatus] || 'This account is not active.' },
        { status: 403 }
      )
    }

    // ── 2FA gate ────────────────────────────────────────────────────────
    // If the user has 2FA enabled, we do NOT issue the full auth token
    // yet. Instead we return a short-lived tempToken (5m) that the client
    // uses to complete the second factor via /api/auth/2fa/login-verify
    // (or /api/auth/2fa/verify-backup for a backup code).
    if (user.twoFactorEnabled && user.twoFactorSecret) {
      const tempToken = generateTwoFactorTempToken(user.id)
      return NextResponse.json({
        requiresTwoFactor: true,
        tempToken,
      })
    }

    // A revocable session (listed in Settings → Security, ended by sign-out).
    const token = await issueSession(
      { userId: user.id, email: user.email, role: effectiveRole(user.role, false) },
      request
    )

    // Audit successful login
    await logAudit({
      userId: user.id,
      action: 'user.login',
      resource: 'user',
      resourceId: user.id,
      req: request,
      metadata: { email: user.email, role: user.role, twoFactor: false },
    })

    // Browsers get an httpOnly session cookie; `token` stays in the body for
    // scripts and API clients that send it as a bearer header themselves.
    return attachSession(
      NextResponse.json({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          // Admins without 2FA act as regular users until they enable it.
          role: effectiveRole(user.role, false),
          adminTwoFactorRequired: effectiveRole(user.role, false) !== user.role,
          avatar: user.avatar,
          emailVerified: user.emailVerified,
          twoFactorEnabled: user.twoFactorEnabled,
          createdAt: user.createdAt,
          // Which developer sections the menu shows (lib/developer-sections).
          developerTools: await signInDeveloperTools(user),
        },
        token,
      }),
      token,
      request
    )
  } catch (error) {
    console.error('Login error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
