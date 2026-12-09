/**
 * POST /api/admin/email/[serviceId]
 *
 * Operator actions on one email service:
 *   suspend | resume | terminate | set-plan | set-addons
 *
 * `terminate` destroys every mailbox and all stored mail, so it requires the
 * caller to echo the domain back — the same confirmation the customer-facing
 * delete uses, applied to a far more destructive action.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import {
  suspendEmailService,
  resumeEmailService,
  terminateEmailService,
  applyPlanToService,
  emailPlanFitRefusal,
  syncMailcowLimits,
} from '@/lib/email-hosting'
import { createNotification } from '@/lib/notifications'
import { changeSubscriptionPlan, forceCancelSubscription } from '@/lib/subscription-changes'
import { productTypeOf, OCCUPYING_STATUSES } from '@/lib/subscription-rules'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'

const bodySchema = z.object({
  action: z.enum(['suspend', 'resume', 'terminate', 'set-plan', 'set-addons']),
  planId: z.string().optional(),
  extraMailboxes: z.number().int().min(0).max(500).optional(),
  extraStorageGB: z.number().int().min(0).max(10_000).optional(),
  /** Must equal the domain for `terminate`. */
  confirm: z.string().optional(),
  reason: z.string().max(500).optional(),
})

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serviceId: string }> }
) {
  const { serviceId } = await params
  // Role is re-read from the database rather than trusted from the token, and
  // suspended/closed accounts are rejected.
  const decoded = await requireAdminRole(request)
  if (!decoded) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  }

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(await request.json())
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof z.ZodError
            ? err.issues[0]?.message || 'Invalid request'
            : 'Invalid request',
      },
      { status: 400 }
    )
  }

  const service = await db.emailService.findUnique({ where: { id: serviceId } })
  if (!service) {
    return NextResponse.json({ error: 'Service not found' }, { status: 404 })
  }

  let result: { success: boolean; error?: string } = { success: false }
  let note = ''

  switch (body.action) {
    case 'suspend':
      result = await suspendEmailService(serviceId)
      note = 'suspended'
      if (result.success) {
        await createNotification({
          userId: service.userId,
          title: 'Email hosting suspended',
          message: `Mail for ${service.domain} has been suspended.${body.reason ? ` Reason: ${body.reason}` : ''} Your mailboxes and messages are not deleted.`,
          type: 'error',
          link: '/?tab=email',
        }).catch(() => {})
      }
      break

    case 'resume':
      result = await resumeEmailService(serviceId)
      note = 'resumed'
      if (result.success) {
        await createNotification({
          userId: service.userId,
          title: 'Email hosting restored',
          message: `Mail for ${service.domain} is active again.`,
          type: 'success',
          link: '/?tab=email',
        }).catch(() => {})
      }
      break

    case 'terminate':
      if ((body.confirm || '').toLowerCase().trim() !== service.domain.toLowerCase()) {
        return NextResponse.json(
          {
            error: `Type the domain (${service.domain}) to confirm — this deletes every mailbox and all stored mail.`,
          },
          { status: 400 }
        )
      }
      result = await terminateEmailService(serviceId)
      note = 'terminated'
      if (result.success) {
        const ended = await endSubscriptionForTerminatedService(service, body.reason)
        if (ended) note = 'terminated; subscription cancelled'
        const owner = await db.user.findUnique({ where: { id: service.userId }, select: { email: true, name: true } })
        const msg = `Email hosting for ${service.domain} has been terminated by an administrator and its mailboxes deleted.${body.reason ? ` Reason: ${body.reason}` : ''}${ended ? ' The subscription that paid for it has been cancelled, so you will not be billed for it again.' : ''}`
        await createNotification({
          userId: service.userId,
          title: 'Email hosting terminated',
          message: msg,
          type: 'error',
          link: '/?tab=email',
          category: 'account',
        }).catch(() => {})
        if (owner?.email) {
          await sendSecurityNoticeEmail(owner.email, owner.name, 'Email hosting terminated', msg)
        }
      }
      break

    case 'set-plan': {
      if (!body.planId) {
        return NextResponse.json({ error: 'planId is required' }, { status: 400 })
      }
      // Through the same rules as every plan change: email plans only, no
      // archived/disabled plans, same currency, invoice/credit for the
      // difference on a paid subscription.
      const plan = await db.plan.findUnique({ where: { id: body.planId } })
      if (!plan) {
        return NextResponse.json({ error: 'Plan not found' }, { status: 404 })
      }
      if (productTypeOf(plan) !== 'email') {
        return NextResponse.json({ error: 'That plan is not an email plan.' }, { status: 400 })
      }
      if (plan.archived || !plan.active) {
        return NextResponse.json({ error: 'Cannot move a service onto an archived or disabled plan.' }, { status: 400 })
      }
      const fit = await emailPlanFitRefusal(serviceId, plan.id)
      if (fit) {
        return NextResponse.json({ error: fit }, { status: 409 })
      }
      if (service.subscriptionId) {
        const changed = await changeSubscriptionPlan({
          subscriptionId: service.subscriptionId,
          newPlanId: plan.id,
          adminUserId: decoded.userId,
        })
        if (!changed.success) {
          return NextResponse.json({ error: changed.error }, { status: 409 })
        }
        note = changed.invoiceNumber
          ? `plan changed; invoice ${changed.invoiceNumber} raised for the difference`
          : changed.creditNote || 'plan changed'
      } else {
        note = 'plan changed'
      }
      result = await applyPlanToService(serviceId, plan.id)
      break
    }

    case 'set-addons': {
      const updated = await db.emailService.update({
        where: { id: serviceId },
        data: {
          ...(body.extraMailboxes !== undefined
            ? { extraMailboxes: body.extraMailboxes }
            : {}),
          ...(body.extraStorageGB !== undefined
            ? { extraStorageGB: body.extraStorageGB }
            : {}),
        },
      })
      // The allowance only becomes real once Mailcow's ceiling matches.
      result = await syncMailcowLimits(updated)
      note = 'add-ons changed'
      break
    }
  }

  await logAudit({
    userId: decoded.userId,
    action: `admin.email.${body.action}`,
    resource: 'emailService',
    resourceId: serviceId,
    req: request,
    status: result.success ? 'success' : 'failure',
    metadata: {
      domain: service.domain,
      owner: service.userId,
      reason: body.reason,
      planId: body.planId,
      extraMailboxes: body.extraMailboxes,
      extraStorageGB: body.extraStorageGB,
      error: result.error,
    },
  })

  if (!result.success) {
    return NextResponse.json(
      { error: result.error || `Could not complete ${body.action}` },
      { status: 422 }
    )
  }

  const fresh = await db.emailService.findUnique({ where: { id: serviceId } })
  return NextResponse.json({ ok: true, note, status: fresh?.status })
}

/**
 * A terminated service must stop being billed: force-cancel the subscription
 * that paid for it, unless it still pays for another live mail service.
 * Returns true when a subscription was cancelled.
 */
async function endSubscriptionForTerminatedService(
  service: { id: string; subscriptionId: string | null },
  reason?: string
): Promise<boolean> {
  if (!service.subscriptionId) return false
  const sub = await db.subscription.findUnique({
    where: { id: service.subscriptionId },
    select: { id: true, status: true },
  })
  if (!sub || !(OCCUPYING_STATUSES as readonly string[]).includes(sub.status)) return false
  const others = await db.emailService.count({
    where: { subscriptionId: sub.id, id: { not: service.id }, status: { not: 'cancelled' } },
  })
  if (others > 0) return false
  const res = await forceCancelSubscription({
    subscriptionId: sub.id,
    reason: `Your email hosting was terminated by an administrator${reason ? `: ${reason}` : ''}. The subscription has been cancelled.`,
  })
  return res.success
}
