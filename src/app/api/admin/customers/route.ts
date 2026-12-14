import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { listCustomers, planOptions, CUSTOMER_SORTS, type CustomerSort } from '@/lib/operator-customers'

/**
 * GET /api/admin/customers — the operator console's customer list.
 *
 *   q         name, email, or a domain / site address they own
 *   status    active | suspended | fraud | closed
 *   planId    has a live subscription on this plan
 *   overdue   1 = has an invoice past its due date with money still owed
 *   scope     customers (default) | operators | all
 *   sort      joined_desc (default) | joined_asc | name_asc | name_desc | email_asc
 *             | mrr_desc | mrr_asc | signin_desc | signin_asc (ranked on the server)
 *   page, pageSize (max 100)
 *   plans=1   also return the plan list for the filter
 *
 * Admin or super admin with a login session; API keys are refused.
 */
export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  try {
    const sp = new URL(request.url).searchParams
    const sort = sp.get('sort') as CustomerSort | null
    const scope = sp.get('scope')
    const result = await listCustomers({
      q: sp.get('q') || undefined,
      status: sp.get('status') || undefined,
      planId: sp.get('planId') || undefined,
      overdue: sp.get('overdue') === '1',
      scope: scope === 'operators' || scope === 'all' ? scope : 'customers',
      sort: sort && CUSTOMER_SORTS.includes(sort) ? sort : 'joined_desc',
      page: Number(sp.get('page')) || 1,
      pageSize: Number(sp.get('pageSize')) || 25,
    })
    const plans = sp.get('plans') === '1' ? await planOptions() : undefined
    return NextResponse.json({ ...result, ...(plans ? { plans } : {}) })
  } catch (error) {
    console.error('[admin/customers] GET failed:', error)
    return NextResponse.json({ error: 'Could not load customers' }, { status: 500 })
  }
}
