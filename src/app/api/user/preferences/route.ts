import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { getNotificationPreferences, PREFERENCE_KEYS, type NotificationPreferences } from '@/lib/notifications'

/**
 * GET /api/user/preferences            notification preferences (defaults when never saved)
 * PUT /api/user/preferences  { notifications: { deploymentInApp: true, ... } }
 *
 * Only the known boolean keys are accepted; anything else is a 400. Security
 * alerts, billing emails and account notices are mandatory and have no key.
 */
async function auth(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  return token ? verifyTokenFresh(token) : null
}

export async function GET(request: Request) {
  const decoded = await auth(request)
  if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  return NextResponse.json(
    { notifications: await getNotificationPreferences(decoded.userId) },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}

export async function PUT(request: Request) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })

    const body = (await request.json().catch(() => null)) as { notifications?: unknown } | null
    const input = body?.notifications
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ error: 'notifications object is required' }, { status: 400 })
    }
    const data: Partial<NotificationPreferences> = {}
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (!(PREFERENCE_KEYS as string[]).includes(k)) {
        return NextResponse.json({ error: `Unknown preference: ${k.slice(0, 40)}` }, { status: 400 })
      }
      if (typeof v !== 'boolean') {
        return NextResponse.json({ error: `${k} must be true or false` }, { status: 400 })
      }
      data[k as keyof NotificationPreferences] = v
    }

    await db.userPreference.upsert({
      where: { userId: decoded.userId },
      create: { userId: decoded.userId, ...data },
      update: data,
    })
    return NextResponse.json({ notifications: await getNotificationPreferences(decoded.userId) })
  } catch (error) {
    console.error('Save preferences error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
