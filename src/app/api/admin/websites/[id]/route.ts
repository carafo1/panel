import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { websiteDetail } from '@/lib/operator-websites'
import { liveWebsiteState } from '@/lib/operator-website-actions'

/**
 * GET /api/admin/websites/[id] — one website for the operator console:
 * overview, owner and plan, recent deployments, backups, domains and SSL,
 * uptime monitors, and the project's audit trail.
 *
 *   live=1   also read the container's state and resource use from the
 *            server (bounded by a timeout; slower, so the page asks for it
 *            separately)
 *
 * Read-only. Admin or super admin with a login session; API keys are refused.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  try {
    const { id } = await params
    const live = new URL(request.url).searchParams.get('live') === '1'
    if (live) {
      return NextResponse.json(await liveWebsiteState(id))
    }
    const data = await websiteDetail(id)
    if (!data) return NextResponse.json({ error: 'Website not found' }, { status: 404 })
    return NextResponse.json({ ...data, viewer: { id: admin.userId, role: admin.role } })
  } catch (error) {
    console.error('[admin/websites/:id] GET failed:', error)
    return NextResponse.json({ error: 'Could not load the website' }, { status: 500 })
  }
}
