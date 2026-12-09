/**
 * GET /api/admin/audit — the platform audit log explorer (operators, login
 * session only). Filters: actor, target, action (prefix, e.g. "admin."),
 * status (success | failure), from / to (ISO or YYYY-MM-DD), impersonated=1,
 * q (full text over action, resource id, IP and metadata), page, pageSize
 * (max 100). Metadata is redacted (lib/operator-security redactMeta).
 */
import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { listAuditLog } from '@/lib/operator-security'
import { auditQueryFrom } from '@/lib/operator-audit-query'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    return NextResponse.json(await listAuditLog(auditQueryFrom(new URL(request.url).searchParams)))
  } catch (error) {
    console.error('[admin/audit] list failed:', error)
    return NextResponse.json({ error: 'Could not load the audit log' }, { status: 500 })
  }
}
