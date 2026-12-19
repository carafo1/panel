/**
 * POST /api/invoices/:id/pay   { method: "stripe" | "waafi" | "manual" | "credit" }
 *
 * "Pay now" for an unpaid invoice (renewal, upgrade, or an unpaid checkout).
 * Creates a payment for THIS invoice through the normal gateway path; the
 * gateway's confirmation settles it. Only the invoice owner can pay it, and a
 * missing gateway is reported honestly rather than simulated.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { authenticateRequest } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit'
import { logAudit } from '@/lib/audit'
import { requireVerifiedEmail } from '@/lib/require-verified'
import { payInvoice } from '@/lib/invoice-payment'

const bodySchema = z.object({
  method: z.enum(['stripe', 'waafi', 'manual', 'credit']),
  payerPhone: z.string().max(32).optional(),
})

async function postHandler(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await authenticateRequest(request)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const gate = await requireVerifiedEmail(user.userId, user.role)
  if (!gate.ok) return gate.response!

  const { id } = await ctx.params
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Choose a payment method', code: 'INVALID_METHOD' }, { status: 400 })
  }

  const result = await payInvoice({
    userId: user.userId,
    email: user.email,
    invoiceId: id,
    method: parsed.data.method,
    payerPhone: parsed.data.payerPhone ?? null,
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.error, code: result.code }, { status: result.status })
  }

  await logAudit({
    userId: user.userId,
    action: 'invoice.pay_started',
    resource: 'invoice',
    resourceId: id,
    req: request,
    metadata: { method: result.method, amount: result.amount, state: result.state, paymentId: result.paymentId ?? null },
  }).catch(() => {})

  const { ok: _ok, status, ...body } = result
  return NextResponse.json({ success: true, ...body }, { status })
}

export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60_000 })
