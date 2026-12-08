import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { generateWebhookSecret } from '@/lib/webhook-delivery'

/**
 * POST /api/webhooks/[id]/rotate-secret
 *
 * Replace the signing secret and return the new one. This response is the
 * only place the new secret is ever shown; every other endpoint masks it.
 * The old secret stops working immediately.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    if (!token) {
      return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
    }
    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }

    const limit = rateLimit({ key: `webhook-rotate:${decoded.userId}`, limit: 10, windowMs: 60 * 60 * 1000 })
    if (!limit.success) {
      return NextResponse.json(
        { error: 'Too many secret rotations. Try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil((limit.resetAt - Date.now()) / 1000)) } }
      )
    }

    const { id } = await params
    const webhook = await db.webhook.findFirst({
      where: { id, userId: decoded.userId },
      select: { id: true },
    })
    if (!webhook) {
      return NextResponse.json({ error: 'Webhook not found' }, { status: 404 })
    }

    const secret = generateWebhookSecret()
    await db.webhook.update({ where: { id: webhook.id }, data: { secret } })

    return NextResponse.json({ id: webhook.id, secret, secretShownOnce: true })
  } catch (error) {
    console.error('Rotate webhook secret error:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
