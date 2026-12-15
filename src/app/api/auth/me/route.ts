import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { developerToolsSummary } from '@/lib/developer-tools'

export async function GET(request: Request) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      include: {
        subscriptions: {
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
        },
        preference: { select: { onboardingCompletedAt: true } },
        emailChangeRequest: { select: { newEmail: true, expiresAt: true } },
        _count: { select: { projects: true } },
      },
    })

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      )
    }

    // Account standing is re-checked here, not just at login. Tokens live for
    // 7 days, so without this a user suspended mid-session would keep full
    // access until their token happened to expire. Every page load calls this
    // endpoint, so a 401 here ends the session promptly.
    const accountStatus = (user as { status?: string }).status || 'active'
    if (accountStatus !== 'active') {
      return NextResponse.json(
        {
          error:
            accountStatus === 'closed'
              ? 'This account has been closed.'
              : 'Your account is not active. Please contact support.',
          accountStatus,
        },
        { status: 401 }
      )
    }

    // Support access: a super admin is viewing as this customer. The UI shows
    // a banner with "Return to admin" for as long as this is set.
    let supportSession: { adminEmail: string | null } | null = null
    if (decoded.impersonatedBy) {
      const admin = await db.user.findUnique({
        where: { id: decoded.impersonatedBy },
        select: { email: true },
      })
      supportSession = { adminEmail: admin?.email ?? null }
    }

    // What decides whether the menu shows Deployments, GitHub, Pipelines and
    // Webhooks (lib/developer-sections). Customers only; null when it could
    // not be counted, which the client reads as "show everything".
    const isStaff = (user.role === 'admin' || user.role === 'super_admin') && !decoded.impersonatedBy
    const developerTools = isStaff ? null : await developerToolsSummary(user.id).catch(() => null)

    return NextResponse.json({
      user: {
        supportSession,
        id: user.id,
        name: user.name,
        email: user.email,
        // Deliberately the DB role, not the role baked into the token: a
        // promotion or demotion must take effect on the next page load
        // rather than whenever the 7-day token expires.
        role: decoded.role,
        // An admin without 2FA keeps the admin title but not the powers.
        adminTwoFactorRequired: decoded.role !== user.role && (user.role === 'admin' || user.role === 'super_admin'),
        accountStatus,
        avatar: user.avatar,
        emailVerified: user.emailVerified,
        twoFactorEnabled: user.twoFactorEnabled,
        // First-run wizard: only for customers who never finished/skipped it
        // AND have no website yet (never for staff or support access).
        onboardingPending:
          !decoded.impersonatedBy &&
          user.role !== 'admin' &&
          user.role !== 'super_admin' &&
          !user.preference?.onboardingCompletedAt &&
          user._count.projects === 0,
        // An email change waiting for confirmation from the new address.
        pendingEmail:
          user.emailChangeRequest && user.emailChangeRequest.expiresAt > new Date()
            ? user.emailChangeRequest.newEmail
            : null,
        createdAt: user.createdAt,
        developerTools,
        subscriptions: user.subscriptions.map((sub) => ({
          id: sub.id,
          status: sub.status,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          // Newest first; the wizard picks the website plan by this (lib/website-plan).
          createdAt: sub.createdAt,
          plan: sub.plan,
        })),
      },
    })
  } catch (error) {
    console.error('Get current user error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
