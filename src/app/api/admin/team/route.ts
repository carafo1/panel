/**
 * GET /api/admin/team — admins and super admins (role, two-factor, last
 * sign-in, status) and the open operator invitations. Every operator can
 * read it; changes go through /api/admin/team/actions (super admin).
 */
import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { listTeam } from '@/lib/operator-team'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    return NextResponse.json({ ...(await listTeam()), viewer: { id: admin.userId, role: admin.role } })
  } catch (error) {
    console.error('[admin/team] list failed:', error)
    return NextResponse.json({ error: 'Could not load the team' }, { status: 500 })
  }
}
