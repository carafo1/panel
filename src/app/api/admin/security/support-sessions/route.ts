/**
 * GET /api/admin/security/support-sessions?page= — every support-access
 * session: who opened it, for which customer, why, when it started and
 * ended (operators, login session only).
 */
import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { supportSessions } from '@/lib/operator-security'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    const sp = new URL(request.url).searchParams
    return NextResponse.json(await supportSessions({ page: Number(sp.get('page')) || 1, pageSize: Number(sp.get('pageSize')) || 25 }))
  } catch (error) {
    console.error('[admin/security/support-sessions] failed:', error)
    return NextResponse.json({ error: 'Could not load support access' }, { status: 500 })
  }
}
