import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { listWebsites, websiteFacets, WEBSITE_SORTS, type WebsiteSort } from '@/lib/operator-websites'

/**
 * GET /api/admin/websites — every customer's websites, for the operator console.
 *
 *   q          site name, address or domain, or the owner's email
 *   status     running | stopped | error | suspended | deploying | creating
 *   framework  e.g. wordpress, nextjs
 *   serverId   a server id, or "none" for sites not placed on a server
 *   ownerId    one customer's sites
 *   sort       created_desc (default) | created_asc | name_asc | deployed_desc | owner_asc
 *   page, pageSize (max 100)
 *   facets=1   also return the framework and server filter choices
 *
 * Admin or super admin with a login session; API keys are refused.
 */
export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  try {
    const sp = new URL(request.url).searchParams
    const sort = sp.get('sort') as WebsiteSort | null
    const result = await listWebsites({
      q: sp.get('q') || undefined,
      status: sp.get('status') || undefined,
      framework: sp.get('framework') || undefined,
      serverId: sp.get('serverId') || undefined,
      ownerId: sp.get('ownerId') || undefined,
      sort: sort && WEBSITE_SORTS.includes(sort) ? sort : 'created_desc',
      page: Number(sp.get('page')) || 1,
      pageSize: Number(sp.get('pageSize')) || 25,
    })
    const facets = sp.get('facets') === '1' ? await websiteFacets() : undefined
    return NextResponse.json({ ...result, ...(facets ? { facets } : {}) })
  } catch (error) {
    console.error('[admin/websites] GET failed:', error)
    return NextResponse.json({ error: 'Could not load websites' }, { status: 500 })
  }
}
