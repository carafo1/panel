import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { runBulkWebsiteAction, BULK_ACTIONS, BULK_MAX_SITES, type BulkAction } from '@/lib/operator-website-actions'

/**
 * POST /api/admin/websites/bulk — { ids: string[], action, reason }
 *
 *   action  redeploy | restart | backup | suspend | unsuspend
 *   ids     1–50 website ids
 *   reason  required (3–500 characters), shared by every site
 *
 * Each site runs through the single-site action (its own rules and its own
 * audit entry); the answer lists the result per site. Admin or super admin
 * with a login session (API keys are refused); 5 bulk requests per 10 minutes
 * per operator.
 */
export async function POST(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  const body = (await request.json().catch(() => null)) as { ids?: unknown; action?: unknown; reason?: unknown } | null
  if (!body || !Array.isArray(body.ids) || !body.ids.every((x) => typeof x === 'string')) {
    return NextResponse.json({ error: 'ids must be a list of website ids' }, { status: 400 })
  }
  if (body.ids.length > BULK_MAX_SITES) {
    return NextResponse.json({ error: `At most ${BULK_MAX_SITES} websites per bulk action.` }, { status: 400 })
  }
  const action = typeof body.action === 'string' ? (body.action as BulkAction) : null
  if (!action || !BULK_ACTIONS.includes(action)) {
    return NextResponse.json({ error: `action must be one of: ${BULK_ACTIONS.join(', ')}` }, { status: 400 })
  }
  if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
    return NextResponse.json({ error: 'A reason is required for bulk actions.' }, { status: 400 })
  }

  const limited = rateLimit({ key: `admin-website-bulk:${admin.userId}`, limit: 5, windowMs: 10 * 60_000 })
  if (!limited.success) {
    const retry = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))
    return NextResponse.json(
      { error: 'Too many bulk actions in a short time. Wait a few minutes and try again.' },
      { status: 429, headers: { 'Retry-After': String(retry) } }
    )
  }

  const out = await runBulkWebsiteAction({
    ids: body.ids as string[],
    action,
    reason: body.reason,
    actor: { userId: admin.userId, email: admin.email, role: admin.role },
    req: request,
  })
  return NextResponse.json(out.body, { status: out.status })
}
