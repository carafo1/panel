import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { getOperatorDashboardCached } from '@/lib/operator-dashboard'

/**
 * GET /api/admin/dashboard — the operator home: alerts, KPIs, recent activity.
 *
 * Admin or super admin with a login session (requireAdminRole refuses API
 * keys for operator roles). Cached for up to 60 s (see
 * getOperatorDashboardCached); `?refresh=1` rebuilds a copy older than 5 s.
 */
const BACKUP_DIR = process.env.BACKUP_DIR || '/opt/apsamo/backups'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  try {
    const refresh = new URL(request.url).searchParams.get('refresh') === '1'
    const data = await getOperatorDashboardCached({ backupDir: BACKUP_DIR, refresh })
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[admin/dashboard] GET failed:', error)
    return NextResponse.json({ error: 'Could not build the dashboard' }, { status: 500 })
  }
}
