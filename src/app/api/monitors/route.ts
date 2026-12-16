import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import {
  createMonitor,
  findSameMonitor,
  isValidMonitorInterval,
  MAX_MONITORS_PER_ACCOUNT,
  MIN_MONITOR_INTERVAL_SEC,
  MAX_MONITOR_INTERVAL_SEC,
} from '@/lib/monitor'
import { accessibleProjectsWhere, requireProjectAccess } from '@/lib/project-access'
import { publicUrlOrNull, isPlatformHostname } from '@/lib/site-address'

/**
 * GET /api/monitors
 * List all uptime monitors owned by the authenticated user (via their
 * projects). Includes the parent project's name + domain so the UI can
 * show "Project → URL" rows.
 */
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

    const monitors = await db.uptimeMonitor.findMany({
      where: {
        // Own projects plus those of every team the caller belongs to.
        project: accessibleProjectsWhere(decoded.userId),
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            customDomain: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({
      // Monitors on a retired platform address are not shown (or checked).
      monitors: monitors.filter((m) => publicUrlOrNull(m.url) !== null).map((m) => ({
        id: m.id,
        projectId: m.projectId,
        url: m.url,
        intervalSec: m.intervalSec,
        enabled: m.enabled,
        lastStatus: m.lastStatus,
        lastCheckedAt: m.lastCheckedAt,
        uptimePct: m.uptimePct,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        project: m.project,
      })),
    })
  } catch (error) {
    console.error('List monitors error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/monitors
 * Create a new uptime monitor for a project the user owns.
 * Body: { projectId: string, url: string, intervalSec?: number }
 */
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
        { error: 'Invalid request body' },
        { status: 400 }
      )
    }

    const { projectId, url, intervalSec } = body as {
      projectId?: string
      url?: string
      intervalSec?: number
    }

    if (typeof projectId !== 'string' || typeof url !== 'string' || !projectId || !url || url.length > 2048) {
      return NextResponse.json(
        { error: 'projectId and url are required' },
        { status: 400 }
      )
    }

    // Normalize + validate the URL.
    let parsedUrl: URL
    try {
      parsedUrl = new URL(url)
    } catch {
      return NextResponse.json(
        { error: 'Invalid URL. Include the scheme (https://...).' },
        { status: 400 }
      )
    }
    if (!/^https?:$/.test(parsedUrl.protocol)) {
      return NextResponse.json(
        { error: 'Only http(s) URLs can be monitored' },
        { status: 400 }
      )
    }
    if (isPlatformHostname(parsedUrl.hostname)) {
      return NextResponse.json(
        { error: 'Monitor the website on its own domain. Connect a domain in Domains & SSL first.' },
        { status: 400 }
      )
    }

    // Verify the user may configure the project (owner, team developer+, admin).
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response

    // The runner never checks more often than every 30s, so a shorter
    // interval would be a setting nothing obeys.
    if (intervalSec !== undefined && !isValidMonitorInterval(intervalSec)) {
      return NextResponse.json(
        { error: `Check interval must be a whole number of seconds between ${MIN_MONITOR_INTERVAL_SEC} and ${MAX_MONITOR_INTERVAL_SEC}.` },
        { status: 400 }
      )
    }
    const interval = intervalSec ?? 60

    // Per-account cap, counted on the website owner's account.
    const owner = await db.project.findUnique({ where: { id: projectId }, select: { userId: true } })
    const existingCount = owner
      ? await db.uptimeMonitor.count({ where: { project: { userId: owner.userId } } })
      : 0
    if (existingCount >= MAX_MONITORS_PER_ACCOUNT) {
      return NextResponse.json(
        { error: `An account can have up to ${MAX_MONITORS_PER_ACCOUNT} monitors. Delete one to add another.` },
        { status: 409 }
      )
    }

    // Prevent duplicate monitors for the same project + URL.
    // "https://site.com" and "https://site.com/" are the same address.
    const existing = await findSameMonitor(projectId, parsedUrl.toString())
    if (existing) {
      return NextResponse.json(
        { error: 'This website already has a monitor for that address.', id: existing.id },
        { status: 409 }
      )
    }

    const created = await createMonitor(projectId, parsedUrl.toString(), interval)

    const monitor = await db.uptimeMonitor.findUnique({
      where: { id: created.id },
      include: {
        project: {
          select: { id: true, name: true, customDomain: true },
        },
      },
    })

    return NextResponse.json({ monitor }, { status: 201 })
  } catch (error) {
    console.error('Create monitor error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
