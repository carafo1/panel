import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { maskSecret } from '@/lib/security'
import { checkPublicUrlSyntax } from '@/lib/ssrf'
import { generateWebhookSecret, parseWebhookEvents } from '@/lib/webhook-delivery'

export async function GET(request: Request) {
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

    const webhooks = await db.webhook.findMany({
      where: { userId: decoded.userId },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
        _count: {
          select: { deliveries: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({
      webhooks: webhooks.map((w) => ({
        id: w.id,
        name: w.name,
        url: w.url,
        // SECURITY: mask the signing secret in list view — full secret is
        // returned only once at creation time (POST /webhooks).
        secret: w.secret ? maskSecret(w.secret) : null,
        events: JSON.parse(w.events),
        active: w.active,
        projectId: w.projectId,
        project: w.project
          ? {
              id: w.project.id,
              name: w.project.name,
              slug: w.project.slug,
            }
          : null,
        deliveryCount: w._count.deliveries,
        lastTriggeredAt: w.lastTriggeredAt?.toISOString() ?? null,
        createdAt: w.createdAt.toISOString(),
        updatedAt: w.updatedAt.toISOString(),
      })),
    })
  } catch (error) {
    console.error('List webhooks error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

export async function POST(request: Request) {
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

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { name, url, projectId, events, active } = body

    if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 100) {
      return NextResponse.json(
        { error: 'Webhook name is required (up to 100 characters)' },
        { status: 400 }
      )
    }

    if (typeof url !== 'string' || url.trim().length === 0 || url.length > 2048) {
      return NextResponse.json(
        { error: 'Webhook URL is required' },
        { status: 400 }
      )
    }

    // Validate URL format (http/https, public host). Delivery re-checks DNS.
    const urlError = typeof url === 'string' ? checkPublicUrlSyntax(url.trim()) : 'Invalid URL'
    if (urlError) {
      return NextResponse.json(
        { error: `Invalid webhook URL: ${urlError}` },
        { status: 400 }
      )
    }

    const parsedEvents = parseWebhookEvents(events)
    if (!parsedEvents.ok) {
      return NextResponse.json({ error: parsedEvents.error }, { status: 400 })
    }

    // If projectId is provided, verify it belongs to the user
    if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') {
      return NextResponse.json({ error: 'Invalid project' }, { status: 400 })
    }
    if (projectId) {
      const project = await db.project.findFirst({
        where: { id: projectId, userId: decoded.userId },
      })
      if (!project) {
        return NextResponse.json(
          { error: 'Project not found' },
          { status: 404 }
        )
      }
    }

    // Generate a random secret for webhook signature verification
    const secret = generateWebhookSecret()

    const webhook = await db.webhook.create({
      data: {
        userId: decoded.userId,
        projectId: projectId || null,
        name: name.trim(),
        url: url.trim(),
        secret,
        events: JSON.stringify(parsedEvents.events),
        active: typeof active === 'boolean' ? active : true,
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
    })

    return NextResponse.json(
      {
        webhook: {
          id: webhook.id,
          name: webhook.name,
          url: webhook.url,
          // The only time the full secret is returned (rotate is the other).
          secret: webhook.secret,
          secretShownOnce: true,
          events: JSON.parse(webhook.events),
          active: webhook.active,
          projectId: webhook.projectId,
          project: webhook.project
            ? {
                id: webhook.project.id,
                name: webhook.project.name,
                slug: webhook.project.slug,
              }
            : null,
          deliveryCount: 0,
          lastTriggeredAt: null,
          createdAt: webhook.createdAt.toISOString(),
          updatedAt: webhook.updatedAt.toISOString(),
        },
      },
      { status: 201 }
    )
  } catch (error) {
    console.error('Create webhook error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
