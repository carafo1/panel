import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { runDomainAction, DOMAIN_ACTIONS, type DomainAction } from '@/lib/operator-domain-actions'

/**
 * POST /api/admin/domains/[id]/actions — { action, reason, enabled? }
 *
 *   action  recheck_verification | mark_verified (super admin) |
 *           resend_reminder | set_auto_renew (with enabled) | sync_registrar
 *   reason  required (3–500 characters); kept in the audit log
 *
 * Admin or super admin with a login session; API keys are refused. See
 * lib/operator-domain-actions for each action's rules.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  const { id } = await params
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; reason?: unknown; enabled?: unknown }
  const action = typeof body.action === 'string' ? (body.action as DomainAction) : null
  if (!action || !DOMAIN_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${DOMAIN_ACTIONS.join(', ')}` }, { status: 400 })
  }

  const limited = rateLimit({ key: `admin-domain-action:${admin.userId}`, limit: 30, windowMs: 60_000 })
  if (!limited.success) {
    return NextResponse.json({ error: 'Too many actions in a short time. Wait a minute and try again.' }, { status: 429 })
  }

  const outcome = await runDomainAction({
    domainId: id,
    action,
    reason: typeof body.reason === 'string' ? body.reason : '',
    enabled: body.enabled,
    actor: { userId: admin.userId, email: admin.email, role: admin.role },
    req: request,
  })
  return NextResponse.json(outcome.body, { status: outcome.status })
}
