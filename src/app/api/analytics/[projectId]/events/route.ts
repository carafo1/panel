import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    const authHeader = req.headers.get('authorization')
    const token = extractTokenFromHeader(authHeader)
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const payload = await verifyTokenFresh(token)
    if (!payload) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }

    const { projectId } = await params

    // Recording events was owner-only; it is now a 'configure' write
    // (owner, team developer+, admin).
    const access = await requireProjectAccess(payload, projectId, 'configure')
    if (!access.ok) return access.response

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const events = Array.isArray(body) ? body : [body]
    if (events.length > 500) {
      return NextResponse.json({ error: 'At most 500 events per request' }, { status: 400 })
    }
    const str = (v: unknown, max: number) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
    const int = (v: unknown, min: number, max: number) =>
      typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null

    const created: Awaited<ReturnType<typeof db.analyticsEvent.create>>[] = []
    for (const event of events) {
      if (!event || typeof event !== 'object') continue
      const { type, path, method, status, duration, country, city, userAgent, ip } = event as Record<string, unknown>

      const safeType = str(type, 40)
      if (!safeType) continue

      const analyticsEvent = await db.analyticsEvent.create({
        data: {
          projectId,
          type: safeType,
          path: str(path, 512),
          method: str(method, 10),
          status: int(status, 100, 599),
          duration: int(duration, 0, 3_600_000),
          country: str(country, 64),
          city: str(city, 100),
          userAgent: str(userAgent, 512),
          ip: str(ip, 64),
        },
      })
      created.push(analyticsEvent)
    }

    return NextResponse.json({ created: created.length }, { status: 201 })
  } catch (error) {
    console.error('Analytics events error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
