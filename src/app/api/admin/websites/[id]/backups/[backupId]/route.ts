import { NextResponse } from 'next/server'
import { requireAdminRole, requireSuperAdminRole } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { restoreWebsiteBackup } from '@/lib/operator-website-actions'

/**
 * POST /api/admin/websites/[id]/backups/[backupId] — { action: 'restore', reason, confirm }
 *
 * Restores a customer's website from one of its backups. SUPER ADMIN only
 * (an admin gets 403), a login session (API keys refused), a written reason,
 * and `confirm` = the website's name typed by the operator. Uses the same
 * restore as the customer's button (the archive is fetched from off-site
 * storage when it is no longer on disk); audited as admin.website.restore and
 * the owner is notified.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; backupId: string }> }) {
  if (!(await requireAdminRole(request))) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  const sa = await requireSuperAdminRole(request)
  if (!sa) return NextResponse.json({ error: 'Only a super admin can restore a backup.' }, { status: 403 })

  const { id, backupId } = await params
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; reason?: unknown; confirm?: unknown }
  if (body.action !== 'restore') return NextResponse.json({ error: 'Unknown action (expected { action: "restore" })' }, { status: 400 })

  const limited = rateLimit({ key: `admin-website-restore:${sa.userId}`, limit: 5, windowMs: 10 * 60_000 })
  if (!limited.success) {
    return NextResponse.json({ error: 'Too many restores in a short time.' }, { status: 429, headers: { 'Retry-After': '600' } })
  }

  const outcome = await restoreWebsiteBackup({
    projectId: id,
    backupId,
    reason: typeof body.reason === 'string' ? body.reason : '',
    confirm: typeof body.confirm === 'string' ? body.confirm : '',
    actor: { userId: sa.userId, email: sa.email, role: sa.role },
    req: request,
  })
  return NextResponse.json(outcome.body, { status: outcome.status })
}
