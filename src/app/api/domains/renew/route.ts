/**
 * POST /api/domains/renew
 * Body: { domainId: string, duration: number, method?: string }
 *
 * Starts a PAID renewal: prices the renewal, raises an order + invoice, and
 * returns a payment redirect. The registrar is only called once the payment is
 * confirmed (provisionForPayment → fulfilDomainOrder → runRenewalPipeline).
 *
 * Renewing costs real registrar balance, so this endpoint no longer renews
 * first and invoices afterwards — that delivered the service whether or not the
 * customer ever paid.
 *
 * Admins can still force an immediate renewal (`force: true`) for support and
 * recovery work; those go through the pipeline directly and leave an unpaid
 * invoice for reconciliation.
 */
import { authenticateRequest } from '@/lib/auth'
import { db } from '@/lib/db'
import { ok, apiError } from '@/lib/api-response'
import { runRenewalPipeline } from '@/lib/domain-automation'
import { createDomainOrder } from '@/lib/domain-checkout'
import { withRateLimit } from '@/lib/rate-limit'
import { requireVerifiedEmail } from '@/lib/require-verified'

async function postHandler(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return apiError.unauthorized()

  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return apiError.badRequest('A JSON body is required')
    }
    const { domainId, duration: rawDuration, method, force } = body

    if (!domainId) return apiError.badRequest('domainId is required')
    const duration = Number(rawDuration) || 1
    if (duration < 1 || duration > 10) {
      return apiError.badRequest('duration must be between 1 and 10 years')
    }

    const isAdmin = user.role === 'admin' || user.role === 'super_admin'

    if (typeof domainId !== 'string') return apiError.badRequest('domainId is required')
    const domain = await db.domain.findUnique({ where: { id: domainId } })
    // Another tenant's id is indistinguishable from a missing one.
    if (!domain || (domain.userId !== user.userId && !isAdmin)) {
      return apiError.notFound('Domain not found')
    }

    // ─── Admin override: renew now, bill afterwards ──────────────────
    if (force && isAdmin) {
      // The renewal belongs to the domain owner, not the operator.
      const result = await runRenewalPipeline(domain.userId, domainId, duration)
      if (!result.success) {
        // SECURITY: return generic message — never expose the raw registrar error
        console.error('[domains/renew] pipeline failed:', result.error)
        return apiError.badRequest(
          'Domain renewal failed. Please try again or contact support.'
        )
      }
      const updated = await db.domain.findUnique({ where: { id: domainId } })
      return ok(
        {
          domain: {
            id: updated!.id,
            name: updated!.name,
            status: updated!.status,
            expiresAt: updated!.expiresAt?.toISOString(),
            autoRenew: updated!.autoRenew,
          },
          invoiceNumber: result.invoiceNumber,
          paid: false,
        },
        `Domain renewed for ${duration} year${duration > 1 ? 's' : ''} (invoice unpaid)`
      )
    }

    // ─── Customer path: pay first ────────────────────────────────────
    // Spending money needs a confirmed email, exactly like checkout.
    const gate = await requireVerifiedEmail(user.userId, user.role)
    if (!gate.ok) return gate.response!

    const userRecord = await db.user.findUnique({ where: { id: user.userId } })
    if (!userRecord) return apiError.notFound('User not found')

    const order = await createDomainOrder({
      userId: user.userId,
      email: userRecord.email,
      domain: domain.name,
      years: duration,
      kind: 'renew',
      method: typeof method === 'string' && method ? method : 'stripe',
      payerPhone: typeof body?.payerPhone === 'string' ? body.payerPhone : null,
      domainId,
    })

    if (!order.success) {
      return apiError.badRequest(order.error || 'Could not start renewal')
    }

    return ok(
      {
        orderId: order.orderId,
        invoiceNumber: order.invoiceNumber,
        amount: order.amount,
        currency: order.currency,
        redirectUrl: order.redirectUrl,
        status: order.status,
      },
      order.status === 'redirect_required'
        ? 'Continue to payment to renew this domain.'
        : 'Renewal ordered. It completes as soon as payment is confirmed.'
    )
  } catch (error) {
    console.error('[domains/renew] error:', error)
    return apiError.serverError()
  }
}

// Each call can start a payment and, for admins, a registrar purchase.
export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60_000 })
