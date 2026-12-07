/**
 * /api/email-hosting/[serviceId]/mailboxes/[address]/forwarding
 *   GET — where this mailbox forwards to, if anywhere
 *   PUT — set it { targets: string[], keepCopy: boolean, active?: boolean }
 *         or turn it off { targets: [] }
 *         (setting targets shares the 30 per 10 min per-user routing budget)
 *
 * Mailcow forwards a mailbox through an alias with the mailbox's own address.
 * Its destinations REPLACE normal delivery, so "keep a copy" is expressed by
 * listing the mailbox itself as a destination (see email-mailbox-policy).
 * Targets may be any address, including external ones (gmail.com etc.).
 *
 * Ownership: the address must sit on this service's domain AND be an existing
 * mailbox, and every alias call is scoped to `domains` again in mailcow-manage.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import {
  resolveEmailService,
  emailServiceErrorResponse,
} from '@/lib/email-service-guard'
import { listMailboxes, friendlyMailcowError } from '@/lib/mailcow'
import {
  listAliases,
  createAlias,
  updateAlias,
  deleteAlias,
} from '@/lib/mailcow-manage'
import {
  ownMailboxAddress,
  forwardingGoto,
  parseForwarding,
  MAX_FORWARD_TARGETS,
  MAIL_ADDRESS_RE,
  MAX_MAIL_ADDRESS_LENGTH,
} from '@/lib/email-mailbox-policy'
import { limitEmailMutation } from '@/lib/email-rate-limit'

const saveSchema = z.object({
  targets: z
    .array(
      z
        .string()
        .trim()
        .max(MAX_MAIL_ADDRESS_LENGTH)
        .regex(MAIL_ADDRESS_RE, 'Each target must be an email address')
    )
    .max(MAX_FORWARD_TARGETS, `Forward to at most ${MAX_FORWARD_TARGETS} addresses`),
  keepCopy: z.boolean().default(true),
  active: z.boolean().default(true),
})

async function resolveOwnMailbox(request: Request, serviceId: string, raw: string) {
  const resolved = await resolveEmailService(request, serviceId)
  const address = ownMailboxAddress(raw, resolved.service.domain)
  if (!address) return { ...resolved, address: null as string | null }
  // Forwarding only makes sense for a real mailbox; for a bare address the
  // customer should use an alias instead.
  const listed = await listMailboxes(resolved.service.domain)
  const exists =
    listed.success &&
    (listed.mailboxes || []).some((b) => b.address.toLowerCase() === address)
  return { ...resolved, address: exists ? address : null }
}

async function currentAlias(address: string, domains: string[]) {
  const all = await listAliases(domains)
  return all.find((a) => a.address === address) || null
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serviceId: string; address: string }> }
) {
  const { serviceId, address: raw } = await params
  try {
    const { address, domains } = await resolveOwnMailbox(request, serviceId, raw)
    if (!address) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }
    const alias = await currentAlias(address, domains)
    return NextResponse.json({ forwarding: parseForwarding(address, alias) })
  } catch (err) {
    const { error, status } = emailServiceErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ serviceId: string; address: string }> }
) {
  const { serviceId, address: raw } = await params
  try {
    const { service, auth, address, domains } = await resolveOwnMailbox(
      request,
      serviceId,
      raw
    )
    if (!address) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }
    if (service.status !== 'active') {
      return NextResponse.json(
        { error: 'This email service is not active.' },
        { status: 409 }
      )
    }

    const body = saveSchema.parse(await request.json())
    const goto = forwardingGoto(address, body.targets, body.keepCopy)
    // Only the mailbox itself left (no real target) means "no forwarding".
    const targets = goto.filter((g) => g !== address)
    // Pointing mail somewhere spends the shared routing budget; turning
    // forwarding off is always allowed, so a limited customer can still stop it.
    if (targets.length > 0) {
      const limited = limitEmailMutation('mailRouting', auth.userId)
      if (limited) return limited
    }
    const existing = await currentAlias(address, domains)

    let result: { success: boolean; error?: string }
    if (targets.length === 0) {
      result = existing ? await deleteAlias(existing.id, domains) : { success: true }
    } else if (existing) {
      result = await updateAlias(
        existing.id,
        { destinations: goto, active: body.active },
        domains
      )
    } else {
      result = await createAlias(address, goto, domains, body.active)
    }

    await logAudit({
      userId: auth.userId,
      action: targets.length ? 'email.forwarding.set' : 'email.forwarding.clear',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: {
        address,
        targets: targets.length,
        keepCopy: body.keepCopy,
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
    const after = await currentAlias(address, domains).catch(() => null)
    return NextResponse.json({ ok: true, forwarding: parseForwarding(address, after) })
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
