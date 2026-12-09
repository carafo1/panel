/**
 * Operator sessions.
 *
 * GET  /api/admin/security/sessions — live sessions of every admin and super
 *      admin (IP, browser, started, last active). Operators, read-only.
 * POST /api/admin/security/sessions — SUPER ADMIN: { userId, sessionId?, reason }
 *      ends one session (sessionId) or every session of another operator.
 *      Never the caller's own account (Settings → Security is for that).
 *      Audited with the reason; the operator is notified.
 */
import { NextResponse } from 'next/server'
import { extractTokenFromHeader, requireAdminRole, requireSuperAdminRole, sessionIdOf } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { operatorSessions, revokeOperatorSessions, SecurityActionError } from '@/lib/operator-security'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    const current = sessionIdOf(extractTokenFromHeader(request.headers.get('Authorization')))
    const sessions = (await operatorSessions()).map((s) => ({ ...s, current: s.id === current }))
    return NextResponse.json({ sessions, canRevoke: admin.role === 'super_admin', viewerId: admin.userId })
  } catch (error) {
    console.error('[admin/security/sessions] list failed:', error)
    return NextResponse.json({ error: 'Could not load operator sessions' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  const admin = await requireSuperAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Super admin access required' }, { status: 403 })
  const body = (await request.json().catch(() => ({}))) as { userId?: unknown; sessionId?: unknown; reason?: unknown }
  if (typeof body.userId !== 'string' || !body.userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 })
  const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null
  try {
    const r = await revokeOperatorSessions({ actorId: admin.userId, userId: body.userId, sessionId, reason: body.reason })
    await logAudit({
      userId: admin.userId,
      action: r.all ? 'admin.operator_sessions_revoked' : 'admin.operator_session_revoked',
      resource: 'user',
      resourceId: r.target.id,
      req: request,
      metadata: { targetEmail: r.target.email, reason: r.reason, all: r.all, ...(sessionId ? { session: sessionId.slice(-6) } : {}) },
    })
    await createNotification({
      userId: r.target.id,
      title: r.all ? 'You were signed out everywhere' : 'One of your sessions was ended',
      message: `A super admin (${admin.email}) ended ${r.all ? 'all your sessions' : 'one of your sessions'}. Reason: ${r.reason}`,
      type: 'warning',
      category: 'security',
    }).catch(() => {})
    return NextResponse.json({ success: true, message: r.message })
  } catch (error) {
    if (error instanceof SecurityActionError) return NextResponse.json({ error: error.message }, { status: error.status })
    console.error('[admin/security/sessions] revoke failed:', error)
    return NextResponse.json({ error: 'Could not end the session' }, { status: 500 })
  }
}
