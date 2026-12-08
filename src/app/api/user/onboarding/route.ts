import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'

/**
 * POST /api/user/onboarding — the customer finished or skipped the first-run
 * wizard. Stored per user (UserPreference.onboardingCompletedAt), so it is not
 * shown again on another browser or device. /api/auth/me reports
 * `onboardingPending`. Ignored during support access (an admin viewing as the
 * customer must not dismiss it for them).
 */
export async function POST(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const decoded = token ? await verifyTokenFresh(token) : null
  if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  if (decoded.impersonatedBy) return NextResponse.json({ success: true, skipped: 'support_access' })

  const now = new Date()
  await db.userPreference.upsert({
    where: { userId: decoded.userId },
    create: { userId: decoded.userId, onboardingCompletedAt: now },
    update: { onboardingCompletedAt: now },
  })
  return NextResponse.json({ success: true })
}
