import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { rateLimit } from '@/lib/rate-limit'
import { offsiteOverview, retryOffsite } from '@/lib/offsite-backups'

/**
 * Off-site copies in Bunny Storage, for Admin → Infrastructure → Backups.
 *
 *   GET  → configuration state (no secrets), totals, system / mail / website
 *          archives with their off-site state, failed uploads
 *   POST { kind: 'website' | 'object', id } → retry one failed upload now
 *
 * Admin or super admin with a login session; API keys are refused.
 */
export async function GET(request: Request) {
  if (!(await requireAdminRole(request))) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    return NextResponse.json(await offsiteOverview())
  } catch (error) {
    console.error('[admin/backups/bunny] GET failed:', error)
    return NextResponse.json({ error: 'Could not read the off-site backup state' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  const body = (await request.json().catch(() => ({}))) as { kind?: unknown; id?: unknown }
  const kind = body.kind === 'website' || body.kind === 'object' ? body.kind : null
  const id = typeof body.id === 'string' && body.id.length > 0 && body.id.length <= 64 ? body.id : null
  if (!kind || !id) return NextResponse.json({ error: "kind ('website' | 'object') and id are required" }, { status: 400 })

  const limited = rateLimit({ key: `admin-offsite-retry:${admin.userId}`, limit: 20, windowMs: 10 * 60_000 })
  if (!limited.success) {
    return NextResponse.json({ error: 'Too many retries in a short time.' }, { status: 429, headers: { 'Retry-After': '600' } })
  }

  const r = await retryOffsite(kind, id)
  await logAudit({
    userId: admin.userId,
    action: 'admin.backup.offsite_retry',
    resource: kind === 'website' ? 'backup' : 'offsite_object',
    resourceId: id,
    req: request,
    status: r.ok ? 'success' : 'failure',
    metadata: { result: r.message.slice(0, 300) },
  }).catch(() => {})
  return NextResponse.json({ success: r.ok, message: r.message, ...(r.ok ? {} : { error: r.message }) }, { status: r.ok ? 200 : 502 })
}
