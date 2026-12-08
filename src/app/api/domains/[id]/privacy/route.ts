/**
 * PUT /api/domains/:id/privacy
 * Body: { enabled: boolean }
 * Enable or disable WHOIS privacy via Dynadot.
 */
import { authenticateRequest } from '@/lib/auth'
import { db } from '@/lib/db'
import { dynadotService } from '@/lib/dynadot-service'
import { ok, apiError, fail } from '@/lib/api-response'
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

    // Registrar-only operation. Without this the call reaches Dynadot and comes
    // back "could not find domain in your account", which the customer sees as
    // an opaque server error on a domain the panel told them we manage.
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
    // Turning privacy off publishes the owner's name, address, email and
    // phone in public WHOIS: the client must send an explicit confirmation.
    if (!enabled && (body as { confirm?: unknown }).confirm !== true) {
      return fail('Turning WHOIS privacy off publishes your contact details. Confirm to continue.', {
        status: 400,
        errors: [{ code: 'confirmation_required', message: 'Confirm turning WHOIS privacy off' }],
      })
    }

    const result = enabled
      ? await dynadotService.enableWhoisPrivacy(domain.name)
      : await dynadotService.disableWhoisPrivacy(domain.name)

    if (!result.success) {
      return apiError.badRequest(
        `Failed to ${enabled ? 'enable' : 'disable'} WHOIS privacy at the registrar`
      )
    }

    await db.domain.update({ where: { id }, data: { whoisPrivacy: enabled } })

    await db.domainLog.create({
      data: {
        domainId: id,
        userId: user.userId,
        action: 'privacy',
        status: 'success',
        message: `WHOIS privacy ${enabled ? 'enabled' : 'disabled'}`,
      },
    })

    return ok(
      { whoisPrivacy: enabled },
      `WHOIS privacy ${enabled ? 'enabled' : 'disabled'} successfully`
    )
  } catch (error) {
    console.error('[domains/privacy] error:', error)
    return apiError.serverError()
  }
}
