/**
 * GET /api/admin/audit/export — the filtered audit log as CSV. Super admin
 * only, at most AUDIT_EXPORT_MAX rows (newest first), redacted exactly like
 * the screen, and the export itself is audited with its filters.
 */
import { NextResponse } from 'next/server'
import { requireSuperAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { AUDIT_EXPORT_MAX, exportAuditCsv } from '@/lib/operator-security'
import { auditQueryFrom } from '@/lib/operator-audit-query'

export async function GET(request: Request) {
  const admin = await requireSuperAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Super admin access required' }, { status: 403 })
  try {
    const sp = new URL(request.url).searchParams
    const query = auditQueryFrom(sp)
    const { csv, rows, truncated } = await exportAuditCsv(query)
    await logAudit({
      userId: admin.userId,
      action: 'admin.audit.export',
      resource: 'audit_log',
      req: request,
      metadata: {
        rows,
        truncated,
        limit: AUDIT_EXPORT_MAX,
        filters: Object.fromEntries([...sp.entries()].filter(([k]) => k !== 'page' && k !== 'pageSize')),
      },
    })
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-log-${stamp}.csv"`,
        'Cache-Control': 'private, no-store',
        'X-Export-Rows': String(rows),
        'X-Export-Truncated': truncated ? '1' : '0',
      },
    })
  } catch (error) {
    console.error('[admin/audit/export] failed:', error)
    return NextResponse.json({ error: 'Could not export the audit log' }, { status: 500 })
  }
}
