import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { runWebsiteAction, WEBSITE_ACTIONS, type WebsiteAction } from '@/lib/operator-website-actions'

/**
 * POST /api/admin/websites/[id]/actions — { action, reason }
 *
 *   action  redeploy | restart | stop | start | backup | suspend | unsuspend
 *   reason  required (3–500 characters); kept in the audit log
 *
 * Admin or super admin with a login session; API keys are refused. The
 * operator acts as themselves (audited as the actor), never as the customer.
 * See lib/operator-website-actions for each action's rules.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  const { id } = await params
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; reason?: unknown }
  const action = typeof body.action === 'string' ? (body.action as WebsiteAction) : null
  if (!action || !WEBSITE_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${WEBSITE_ACTIONS.join(', ')}` }, { status: 400 })
  }

  const limited = rateLimit({ key: `admin-website-action:${admin.userId}`, limit: 30, windowMs: 60_000 })
  if (!limited.success) {
    return NextResponse.json({ error: 'Too many actions in a short time. Wait a minute and try again.' }, { status: 429 })
  }

  const outcome = await runWebsiteAction({
    projectId: id,
    action,
    reason: typeof body.reason === 'string' ? body.reason : '',
    actor: { userId: admin.userId, email: admin.email, role: admin.role },
    req: request,
  })
  return NextResponse.json(outcome.body, { status: outcome.status })
}
