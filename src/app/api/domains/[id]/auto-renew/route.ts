/**
 * PUT /api/domains/:id/auto-renew
 * Body: { enabled: boolean }
 *
 * Turns BILLED auto-renewal on or off. With it on, the domain expiry sweep
 * (lib/domain-renewals) raises a paid renewal order before expiry and the
 * registrar is only called once that order is paid (wallet credit or the
 * customer paying the invoice).
 *
 * The registrar's own auto-renew stays OFF: it renews at our expense whether
 * or not the customer ever pays. Every toggle re-asserts that (best effort).
 */
import { authenticateRequest } from '@/lib/auth'
import { db } from '@/lib/db'
import { dynadotService } from '@/lib/dynadot-service'
import { ok, apiError } from '@/lib/api-response'
import { assertRegistrarManaged } from '@/lib/domain-ownership'

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await authenticateRequest(request)
  if (!user) return apiError.unauthorized()

  const { id } = await params
  try {
    const domain = await db.domain.findUnique({ where: { id } })
    // Another tenant's domain id answers exactly like a missing one.
    if (!domain || (domain.userId !== user.userId && user.role !== 'admin' && user.role !== 'super_admin')) {
      return apiError.notFound('Domain not found')
    }

    // Only a domain we hold at the registrar can be renewed (and billed) here.
    const notOurs = assertRegistrarManaged(domain)
    if (notOurs) return notOurs

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return apiError.badRequest('A JSON body is required')
    }
    const { enabled } = body
    if (typeof enabled !== 'boolean') {
      return apiError.badRequest('enabled (boolean) is required')
    }

    // Keep the registrar's unbilled auto-renew off. A failure here does not
    // block the customer's choice; it is logged for an operator.
    try {
      const off = await dynadotService.disableAutoRenew(domain.name)
      if (!off.success) console.error(`[domains/auto-renew] registrar auto-renew not confirmed off for ${domain.name}`)
    } catch (err) {
      console.error('[domains/auto-renew] could not turn registrar auto-renew off:', err instanceof Error ? err.message : err)
    }

    await db.domain.update({ where: { id }, data: { autoRenew: enabled } })

    await db.domainLog.create({
      data: {
        domainId: id,
        userId: user.userId,
        action: 'auto_renew',
        status: 'success',
        message: enabled
          ? 'Auto-renew enabled: a renewal invoice is raised before expiry'
          : 'Auto-renew disabled',
      },
    })

    return ok(
      { autoRenew: enabled },
      enabled
        ? 'Auto-renew is on. We will invoice the renewal before the domain expires and renew it once paid.'
        : 'Auto-renew is off. Renew the domain yourself before it expires.'
    )
  } catch (error) {
    console.error('[domains/auto-renew] error:', error)
    return apiError.serverError()
  }
}
