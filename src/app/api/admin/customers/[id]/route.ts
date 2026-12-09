import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { customer360 } from '@/lib/operator-customers'

/**
 * GET /api/admin/customers/[id] — Customer 360: profile, subscriptions,
 * invoices and payments, credit, websites, domains, email, tickets, active
 * sessions, audit events for and by the customer, and internal notes.
 *
 * Read-only. Admin or super admin with a login session; API keys are refused.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })

  try {
    const { id } = await params
    const data = await customer360(id)
    if (!data) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })
    return NextResponse.json({ ...data, viewer: { id: admin.userId, role: admin.role } })
  } catch (error) {
    console.error('[admin/customers/:id] GET failed:', error)
    return NextResponse.json({ error: 'Could not load the customer' }, { status: 500 })
  }
}
