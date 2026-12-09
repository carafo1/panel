import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import {
  verifyTokenFresh,
  extractTokenFromHeader,
  invalidateUserAuthCache,
  revokeAllSessions,
} from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { notifyAccountStatusChanged } from '@/lib/billing-notifications'
import {
  isSuspendingStatus,
  suspendAccountServices,
  restoreAccountServices,
  type CascadeResult,
} from '@/lib/account-suspension'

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

    // Check admin role (super_admin OR admin - backward compatible)
    if (decoded.role !== 'admin' && decoded.role !== 'super_admin') {
      return NextResponse.json(
        { error: 'Admin access required' },
        { status: 403 }
      )
    }

    // Server-side pagination and search: the list used to load every account
    // (with relations) on each visit.
    const { searchParams } = new URL(request.url)
    const pageSize = Math.min(Math.max(Number(searchParams.get('pageSize')) || 50, 1), 200)
    const page = Math.max(Number(searchParams.get('page')) || 1, 1)
    const q = (searchParams.get('q') || '').trim().slice(0, 100)
    const roleFilter = (searchParams.get('role') || '').trim()
    const statusFilter = (searchParams.get('status') || '').trim()
    const where = {
      ...(q ? { OR: [{ email: { contains: q } }, { name: { contains: q } }] } : {}),
      ...(roleFilter && roleFilter !== 'all' ? { role: roleFilter } : {}),
      ...(statusFilter && statusFilter !== 'all' ? { status: statusFilter } : {}),
    }
    const total = await db.user.count({ where })

    const users = await db.user.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        emailVerified: true,
        status: true,
        statusReason: true,
        createdAt: true,
        subscriptions: {
          include: { plan: true },
          where: { status: 'active' },
        },
        _count: {
          select: {
            projects: true,
            domains: true,
            payments: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({
      total,
      page,
      pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      users: users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        emailVerified: u.emailVerified,
        status: u.status || 'active',
        statusReason: u.statusReason || null,
        createdAt: u.createdAt,
        activeSubscription: u.subscriptions[0] ? {
          id: u.subscriptions[0].id,
          planName: u.subscriptions[0].plan.name,
          status: u.subscriptions[0].status,
        } : null,
        stats: {
          projects: u._count.projects,
          domains: u._count.domains,
          payments: u._count.payments,
        },
      })),
    })
  } catch (error) {
    console.error('Admin users error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

const ACCOUNT_STATUSES = ['active', 'suspended', 'fraud', 'closed'] as const

/**
 * PATCH /api/admin/users
 * Body: { userId, action: "set_status", status, reason? }
 *
 * Account standing is what actually stops a fraudulent or non-paying user:
 * login checks it, and /api/auth/me re-checks it so an in-flight session ends
 * on the next page load instead of surviving until the token expires.
 *
 * NOTE: this endpoint deliberately does NOT change roles or passwords.
 */
export async function PATCH(request: Request) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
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
    if (decoded.role !== 'admin' && decoded.role !== 'super_admin') {
      return NextResponse.json(
        { error: 'Admin access required' },
        { status: 403 }
      )
    }

    const body = (await request.json().catch(() => ({}))) as {
      userId?: string
      action?: string
      status?: string
      reason?: string
    }

    if ((body.action || 'set_status') !== 'set_status') {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    if (!body.userId || !body.status) {
      return NextResponse.json(
        { error: 'userId and status are required' },
        { status: 400 }
      )
    }
    const status = body.status.toLowerCase()
    if (!ACCOUNT_STATUSES.includes(status as (typeof ACCOUNT_STATUSES)[number])) {
      return NextResponse.json(
        { error: `status must be one of: ${ACCOUNT_STATUSES.join(', ')}` },
        { status: 400 }
      )
    }

    const target = await db.user.findUnique({
      where: { id: body.userId },
      select: { id: true, email: true, role: true, status: true },
    })
    if (!target) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    // Suspending, closing or flagging an OPERATOR account is a privilege
    // decision: a plain admin could otherwise lock out the other admins (or
    // a super admin) and be the only one left.
    if (isOperatorRole(target.role) && decoded.role !== 'super_admin') {
      return NextResponse.json(
        { error: 'Only a super admin can change the status of an admin account.' },
        { status: 403 }
      )
    }
    // Locking yourself out is never the intent, and locking out the last
    // super admin would leave nobody able to undo it.
    if (target.id === decoded.userId && status !== 'active') {
      return NextResponse.json(
        { error: 'You cannot suspend or close your own account.' },
        { status: 400 }
      )
    }
    if (target.role === 'super_admin' && status !== 'active') {
      const otherActiveSupers = await db.user.count({
        where: {
          role: 'super_admin',
          status: 'active',
          id: { not: target.id },
        },
      })
      if (otherActiveSupers === 0) {
        return NextResponse.json(
          {
            error:
              'This is the only active super admin — suspending it would lock everyone out.',
          },
          { status: 400 }
        )
      }
    }

    await db.user.update({
      where: { id: target.id },
      data: {
        status,
        statusReason: body.reason?.trim() || null,
        statusChangedAt: new Date(),
      },
    })

    // After the write, so a concurrent request can't re-cache the old status.
    // This is what makes a suspension take effect on the next request rather
    // than whenever the token happens to expire.
    invalidateUserAuthCache(target.id)

    // Suspension already blocks every request, but if the account is later
    // reactivated its old logins must not come back to life with it.
    if (status !== 'active') {
      await revokeAllSessions(target.id, 'admin')
    }

    // Cascade to the customer's actual services.
    //
    // Until now this endpoint only blocked the panel login: a suspended — or
    // outright fraudulent — account kept its websites serving and its mail
    // flowing. The panel is the least valuable thing to take away, and the
    // running services are the expensive part being given away.
    //
    // Nothing here is destructive: containers stop, mail deactivates, and a
    // reinstatement brings both back, because most suspensions end with the
    // customer paying.
    const wasSuspending = isSuspendingStatus(target.status || 'active')
    const nowSuspending = isSuspendingStatus(status)
    let cascade: CascadeResult | null = null

    if (!wasSuspending && nowSuspending) {
      cascade = await suspendAccountServices(target.id, body.reason).catch(
        (err) => {
          console.error('[admin/users] suspend cascade failed:', err)
          return null
        }
      )
    } else if (wasSuspending && !nowSuspending) {
      // includeStopped: suspensions made before sites were marked
      // 'suspended' left them 'stopped'; still bring those back.
      cascade = await restoreAccountServices(target.id, { includeStopped: true }).catch((err) => {
        console.error('[admin/users] restore cascade failed:', err)
        return null
      })
    }

    await logAudit({
      userId: decoded.userId,
      action: 'user.set_status',
      resource: 'user',
      resourceId: target.id,
      req: request,
      metadata: {
        email: target.email,
        from: target.status || 'active',
        to: status,
        reason: body.reason || null,
        // What the cascade actually managed to do, so a partial failure is
        // visible in the audit trail rather than only in a server log.
        projectsStopped: cascade?.projectsStopped.length ?? 0,
        projectsRestored: cascade?.projectsRestored.length ?? 0,
        emailSuspended: cascade?.emailSuspended.length ?? 0,
        emailRestored: cascade?.emailRestored.length ?? 0,
        cascadeFailures: cascade?.failures ?? [],
      },
    }).catch(() => {})

    await notifyAccountStatusChanged({
      userId: target.id,
      status,
      reason: body.reason || null,
    }).catch(() => {})

    const acted = cascade
      ? [
          cascade.projectsStopped.length &&
            `${cascade.projectsStopped.length} website(s) stopped`,
          cascade.projectsRestored.length &&
            `${cascade.projectsRestored.length} website(s) rebuilding`,
          cascade.emailSuspended.length &&
            `${cascade.emailSuspended.length} mail domain(s) suspended`,
          cascade.emailRestored.length &&
            `${cascade.emailRestored.length} mail domain(s) restored`,
        ].filter(Boolean)
      : []

    return NextResponse.json({
      success: true,
      status,
      services: cascade,
      message:
        (status === 'active'
          ? `${target.email} restored — they can sign in again.`
          : `${target.email} marked ${status}. Sign-in is blocked and any active session ends on their next page load.`) +
        (acted.length ? ` ${acted.join(', ')}.` : '') +
        (cascade?.failures.length
          ? ` ${cascade.failures.length} service(s) could not be changed — see the audit log.`
          : ''),
    })
  } catch (error) {
    console.error('Admin users PATCH error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

function isOperatorRole(role: string | null | undefined): boolean {
  return role === 'admin' || role === 'super_admin'
}
