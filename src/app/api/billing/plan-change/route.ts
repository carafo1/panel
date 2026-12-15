/**
 * Plan upgrade / downgrade for the customer's existing subscription.
 *
 *   GET    /api/billing/plan-change?planId=…&subscriptionId=…  — price it, check it fits
 *   POST   /api/billing/plan-change  { planId, subscriptionId? } — request it
 *   DELETE /api/billing/plan-change  { subscriptionId }          — withdraw an unpaid upgrade
 *
 * An upgrade raises a plan_change invoice and switches only once it is paid
 * (wallet credit is spent first). A downgrade switches at once and credits
 * what was paid for the unused remainder. See lib/plan-change.ts for the rules.
 * subscriptionId is optional for hosting (a customer has one) and required to
 * disambiguate email plans, which are per mail domain.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { authenticateRequest } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit'
import { logAudit } from '@/lib/audit'
import { previewPlanChange, changePlan, cancelPendingPlanChange } from '@/lib/plan-change'
import { requireVerifiedEmail } from '@/lib/require-verified'

const idSchema = z.string().min(1).max(64)
const bodySchema = z.object({
  planId: idSchema,
  subscriptionId: idSchema.optional(),
})

async function getHandler(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const sp = new URL(request.url).searchParams
  const planId = idSchema.safeParse(sp.get('planId') || '')
  if (!planId.success) return NextResponse.json({ error: 'planId is required' }, { status: 400 })
  const subscriptionId = sp.get('subscriptionId')
  if (subscriptionId && !idSchema.safeParse(subscriptionId).success) {
    return NextResponse.json({ error: 'Invalid subscriptionId' }, { status: 400 })
  }

  // A preview that says "not allowed" is a successful preview: the caller
  // needs the reason (and the blockers) to show them.
  const preview = await previewPlanChange(user.userId, planId.data, { subscriptionId })
  return NextResponse.json(preview)
}

async function postHandler(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  // Changing plan bills the customer: same confirmed-email gate as checkout.
  const gate = await requireVerifiedEmail(user.userId, user.role)
  if (!gate.ok) return gate.response!

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})))
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || 'Invalid request' }, { status: 400 })
  }

  const result = await changePlan(user.userId, parsed.data.planId, {
    subscriptionId: parsed.data.subscriptionId,
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.error, code: result.code }, { status: 409 })
  }

  await logAudit({
    userId: user.userId,
    action: result.state === 'applied' ? 'subscription.plan_changed' : 'subscription.plan_change_requested',
    resource: 'subscription',
    resourceId: result.subscriptionId,
    req: request,
    metadata: {
      planId: parsed.data.planId,
      amountDue: result.amountDue,
      creditIssued: result.creditIssued,
      invoiceNumber: result.invoiceNumber,
      state: result.state,
    },
  }).catch(() => {})

  const cur = result.currency || 'USD'
  const message =
    result.state === 'awaiting_payment'
      ? `Invoice ${result.invoiceNumber} raised for ${cur} ${(result.balanceDue ?? 0).toFixed(2)}. Your plan switches as soon as it is paid.`
      : result.invoiceNumber
        ? `Plan upgraded, paid from your account credit (invoice ${result.invoiceNumber}). Each website picks up the new limits the next time it is redeployed (WordPress: Apply settings).`
        : result.creditIssued
          ? `Plan changed. ${cur} ${result.creditIssued.toFixed(2)} credit added to your account. Each website picks up the new limits the next time it is redeployed (WordPress: Apply settings).`
          : 'Plan changed. Each website picks up the new limits the next time it is redeployed (WordPress: Apply settings).'

  return NextResponse.json({ ...result, message })
}

async function deleteHandler(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const parsed = z.object({ subscriptionId: idSchema }).safeParse(await request.json().catch(() => ({})))
  if (!parsed.success) return NextResponse.json({ error: 'subscriptionId is required' }, { status: 400 })

  const res = await cancelPendingPlanChange(user.userId, parsed.data.subscriptionId)
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 409 })
  await logAudit({
    userId: user.userId,
    action: 'subscription.plan_change_withdrawn',
    resource: 'subscription',
    resourceId: parsed.data.subscriptionId,
    req: request,
    metadata: { invoiceNumber: res.invoiceNumber },
  }).catch(() => {})
  return NextResponse.json({ ok: true, message: `Plan change withdrawn; invoice ${res.invoiceNumber} voided.` })
}

// Plan changes move money and rewrite every project's allowance.
export const GET = withRateLimit(getHandler, { limit: 30, windowMs: 60_000 })
export const POST = withRateLimit(postHandler, { limit: 10, windowMs: 60_000 })
export const DELETE = withRateLimit(deleteHandler, { limit: 10, windowMs: 60_000 })
