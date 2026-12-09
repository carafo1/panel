/**
 * GET    /api/admin/domains/:id   — admin view of a single domain
 *        ?view=console            — the operator console's domain page: verification
 *                                   state and challenge, DNS records, orders and
 *                                   invoices, logs, linked website / email, audit.
 *                                   Never includes the auth code or contacts.
 * POST   /api/admin/domains/:id/suspend  — suspend a domain
 * DELETE /api/admin/domains/:id   — remove the domain from the PANEL (soft: status=deleted).
 *                                    Never touches the registration or DNS; refused for
 *                                    a domain registered through our registrar account.
 * PATCH  /api/admin/domains/:id   — { status } from ADMIN_DOMAIN_STATUSES, audited
 */
import { requireAdminRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { ok, apiError } from '@/lib/api-response'
import { dynadotService } from '@/lib/dynadot-service'
import { logAudit } from '@/lib/audit'
import { NextResponse } from 'next/server'
import { domainDetail } from '@/lib/operator-domains'

/**
 * Statuses an operator may set by hand. `deleted` goes through DELETE (with
 * its own rules); anything else used to be accepted verbatim, so a typo left
 * a domain in a state no screen or sweep understands.
 */
const ADMIN_DOMAIN_STATUSES = [
  'pending',
  'pending_verification',
  'active',
  'expired',
  'transferring',
  'suspended',
] as const

/** True when the domain is registered in OUR registrar account. */
function registrarManaged(d: { registrar?: string | null; provider?: string | null }): boolean {
  return d.registrar === 'dynadot' || d.provider === 'dynadot'
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireAdminRole(request)
  if (!user) return apiError.forbidden('Admin access required')

  const { id } = await params
  if (new URL(request.url).searchParams.get('view') === 'console') {
    try {
      const data = await domainDetail(id)
      if (!data) return NextResponse.json({ error: 'Domain not found' }, { status: 404 })
      return NextResponse.json({ ...data, viewer: { id: user.userId, role: user.role } })
    } catch (error) {
      console.error('[admin/domains/:id] console view failed:', error)
      return NextResponse.json({ error: 'Could not load the domain' }, { status: 500 })
    }
  }
  const domain = await db.domain.findUnique({
    where: { id },
    include: {
      user: { select: { id: true, name: true, email: true } },
      dnsRecords: true,
      logs: { orderBy: { createdAt: 'desc' }, take: 20 },
      orders: { orderBy: { createdAt: 'desc' }, take: 10 },
      invoices: { orderBy: { createdAt: 'desc' }, take: 10 },
    },
  })
  if (!domain) return apiError.notFound('Domain not found')

  return ok(
    {
      ...domain,
      registeredAt: domain.registeredAt?.toISOString(),
      expiresAt: domain.expiresAt?.toISOString(),
      createdAt: domain.createdAt.toISOString(),
      updatedAt: domain.updatedAt.toISOString(),
      logs: domain.logs.map((l) => ({
        ...l,
        createdAt: l.createdAt.toISOString(),
      })),
    },
    'Domain details'
  )
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireAdminRole(request)
  if (!user) return apiError.forbidden('Admin access required')

  const { id } = await params
  const domain = await db.domain.findUnique({ where: { id } })
  if (!domain) return apiError.notFound('Domain not found')

  // This only ever removed the PANEL record, while the button read as
  // "delete the domain": the registration kept running (and renewing) in our
  // registrar account with nobody watching it. A registrar-managed domain
  // that is still live must be expired or transferred out first.
  if (registrarManaged(domain) && !['expired', 'deleted'].includes(domain.status)) {
    return apiError.conflict(
      'This domain is registered through our registrar account. Removing it here would only hide it from the panel while the registration (and its renewals) continue. Let it expire or transfer it out first.'
    )
  }

  await db.domain.update({ where: { id }, data: { status: 'deleted' } })
  await db.domainLog.create({
    data: {
      domainId: id,
      userId: user.userId,
      action: 'delete',
      status: 'success',
      message: `Domain removed from the panel by admin ${user.email} (registration and DNS unchanged)`,
    },
  })
  await logAudit({
    userId: user.userId,
    action: 'admin.domain.remove_record',
    resource: 'domain',
    resourceId: id,
    req: request,
    metadata: { name: domain.name, from: domain.status, registrar: domain.registrar, owner: domain.userId },
  })

  return ok(
    { id, status: 'deleted', panelRecordOnly: true },
    'Removed from the panel only. The registration at its registrar and the DNS records were NOT changed.'
  )
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await requireAdminRole(request)
  if (!user) return apiError.forbidden('Admin access required')

  const { id } = await params
  const body = (await request.json().catch(() => ({}))) as { status?: unknown; reason?: unknown }
  const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : ''
  if (!(ADMIN_DOMAIN_STATUSES as readonly string[]).includes(status)) {
    return apiError.badRequest(`status must be one of: ${ADMIN_DOMAIN_STATUSES.join(', ')}`)
  }

  const domain = await db.domain.findUnique({ where: { id } })
  if (!domain) return apiError.notFound('Domain not found')

  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : null
  await db.domain.update({ where: { id }, data: { status } })
  await db.domainLog.create({
    data: {
      domainId: id,
      userId: user.userId,
      action: 'status_change',
      status: 'success',
      message: `Status changed from ${domain.status} to ${status} by admin ${user.email}${reason ? `: ${reason}` : ''}`,
    },
  })
  await logAudit({
    userId: user.userId,
    action: 'admin.domain.set_status',
    resource: 'domain',
    resourceId: id,
    req: request,
    metadata: { name: domain.name, from: domain.status, to: status, reason, owner: domain.userId },
  })

  return ok({ id, status }, `Domain status updated to ${status}`)
}

// Suppress unused import warning for dynadotService (used by suspend route)
void dynadotService
