/**
 * /api/email-hosting/[serviceId]/mailboxes/[address]
 *   PATCH  — change password, display name, quota or active state
 *            (password changes: 5 per 15 min per user and mailbox → 429)
 *   DELETE — remove the mailbox and everything stored in it
 *
 * The address is never trusted from the URL alone: it must sit on the domain
 * of a service the caller owns. Without that check, a customer who owns one
 * service could pass any address here and edit another tenant's mailbox.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import {
  resolveEmailService,
  emailServiceErrorResponse,
} from '@/lib/email-service-guard'
import { effectiveLimits } from '@/lib/email-hosting'
import {
  deleteMailbox,
  updateMailbox,
  listMailboxes,
  friendlyMailcowError,
} from '@/lib/mailcow'
import { decideQuota, ownMailboxAddress } from '@/lib/email-mailbox-policy'
import { rememberMailboxPassword, forgetMailboxPassword } from '@/lib/webmail-sso'
import { limitEmailMutation } from '@/lib/email-rate-limit'

const patchSchema = z.object({
  password: z.string().min(8).max(128).optional(),
  name: z.string().max(120).optional(),
  quotaGB: z.number().int().positive().max(1000).optional(),
  active: z.boolean().optional(),
}).refine(
  (b) =>
    b.password !== undefined ||
    b.name !== undefined ||
    b.quotaGB !== undefined ||
    b.active !== undefined,
  'Nothing to change'
)

/** Resolve the service and prove `address` belongs to it. */
async function resolveMailbox(
  request: Request,
  serviceId: string,
  rawAddress: string
) {
  const resolved = await resolveEmailService(request, serviceId)
  // null (→ 404) for anything not on this service's domain — probing for
  // addresses on other domains is indistinguishable from a typo. A malformed
  // %-escape is a 404 too, instead of decodeURIComponent throwing a 500.
  const address = ownMailboxAddress(rawAddress, resolved.service.domain)
  return { ...resolved, address }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ serviceId: string; address: string }> }
) {
  const { serviceId, address: raw } = await params
  try {
    const { service, auth, address } = await resolveMailbox(request, serviceId, raw)
    if (!address) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }
    if (service.status !== 'active') {
      return NextResponse.json(
        { error: 'This email service is not active.' },
        { status: 409 }
      )
    }

    const body = patchSchema.parse(await request.json())
    // Support access may not take over a mailbox by setting its password.
    if (body.password !== undefined && auth.impersonatedBy) return NextResponse.json({ error: 'Not available during support access', code: 'SUPPORT_ACCESS' }, { status: 403 })
    // Only a password change spends the budget; renaming or resizing does not.
    if (body.password !== undefined) {
      const limited = limitEmailMutation('mailboxPassword', auth.userId, address)
      if (limited) return limited
    }
    const limits = effectiveLimits(service)
    // A quota above the per-mailbox allowance is clamped rather than rejected:
    // the customer asked for more than they bought, so give them exactly what
    // the plan allows. The shared pool and current usage are hard limits.
    let quotaGB: number | undefined
    if (body.quotaGB !== undefined) {
      const listed = await listMailboxes(service.domain)
      if (!listed.success) {
        return NextResponse.json(
          { error: friendlyMailcowError(listed.error) },
          { status: 502 }
        )
      }
      const boxes = listed.mailboxes || []
      const target = boxes.find((b) => b.address.toLowerCase() === address)
      if (!target) {
        return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
      }
      const decision = decideQuota({
        requestedGB: body.quotaGB,
        storagePerMailboxGB: limits.storagePerMailboxGB,
        totalStorageGB: limits.totalStorageGB,
        otherQuotasBytes: boxes
          .filter((b) => b !== target)
          .reduce((sum, b) => sum + (Number(b.quota) || 0), 0),
        usedBytes: target.usedQuota,
      })
      if (!decision.ok) {
        return NextResponse.json(
          { error: decision.error, code: decision.code },
          { status: decision.status }
        )
      }
      quotaGB = decision.quotaGB
    }

    const result = await updateMailbox({
      address,
      password: body.password,
      name: body.name,
      quotaMB: quotaGB === undefined ? undefined : quotaGB * 1024,
      active: body.active,
    })

    await logAudit({
      userId: auth.userId,
      // Suspending / reactivating gets its own action so it stands out in the
      // audit trail; every other change is a plain update.
      action:
        body.active !== undefined &&
        body.password === undefined &&
        body.name === undefined &&
        body.quotaGB === undefined
          ? body.active
            ? 'email.mailbox.activate'
            : 'email.mailbox.suspend'
          : 'email.mailbox.update',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      // Never log the password itself — only that one was set.
      metadata: {
        address,
        passwordChanged: Boolean(body.password),
        name: body.name,
        quotaGB,
        active: body.active,
        error: result.error,
      },
    })

    if (!result.success) {
      return NextResponse.json(
        { error: friendlyMailcowError(result.error) },
        { status: 422 }
      )
    }

    // Keep the stored credential in step, or webmail sign-on would keep
    // replaying the old password after a change.
    if (body.password) {
      await rememberMailboxPassword({
        serviceId: service.id,
        address,
        password: body.password,
      })
    }

    return NextResponse.json({ ok: true, address, quotaGB })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: err.issues[0]?.message || 'Invalid request' },
        { status: 400 }
      )
    }
    const { error, status } = emailServiceErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ serviceId: string; address: string }> }
) {
  const { serviceId, address: raw } = await params
  try {
    const { service, auth, address } = await resolveMailbox(request, serviceId, raw)
    if (!address) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }

    const result = await deleteMailbox(address)

    await logAudit({
      userId: auth.userId,
      action: 'email.mailbox.delete',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: { address, error: result.error },
    })

    if (!result.success) {
      return NextResponse.json(
        { error: friendlyMailcowError(result.error) },
        { status: 422 }
      )
    }

    // The mailbox is gone; keeping its password would be a stored secret with
    // nothing left to protect.
    await forgetMailboxPassword(address)

    return NextResponse.json({ ok: true, address })
  } catch (err) {
    const { error, status } = emailServiceErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}
