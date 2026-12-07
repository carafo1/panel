/**
 * /api/email-hosting/[serviceId]/aliases
 *   GET    — aliases on this service's domain
 *   POST   — create { localPart, destinations[], active? }
 *   PATCH  — update { id, destinations?, active? }
 *   DELETE — remove { id }
 *
 * One object covers three products: a single destination is a forwarder, several
 * destinations is a distribution list, and `@domain` is the catch-all (which has
 * its own route). Mailcow models them all as an alias, so this does too rather
 * than inventing a distinction the mail server does not have.
 *
 * POST refuses (409 ALIAS_SHADOWS_MAILBOX) an alias whose address is an
 * existing mailbox unless the mailbox is one of its destinations: Mailcow would
 * otherwise silently stop delivering to the mailbox. POST and re-pointing
 * PATCH share the per-user routing rate limit (lib/email-rate-limit).
 *
 * Scoping is `resolveEmailService` → `domains: [service.domain]`, and every
 * mailcow-manage alias call re-checks ownership against that list before
 * touching anything, so an id from the client cannot reach another tenant.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import {
  resolveEmailService,
  emailServiceErrorResponse,
} from '@/lib/email-service-guard'
import {
  listAliases,
  createAlias,
  updateAlias,
  deleteAlias,
} from '@/lib/mailcow-manage'
import { listMailboxes, friendlyMailcowError } from '@/lib/mailcow'
import {
  MAIL_ADDRESS_RE,
  MAX_MAIL_ADDRESS_LENGTH,
  aliasShadowsMailbox,
} from '@/lib/email-mailbox-policy'
import { limitEmailMutation } from '@/lib/email-rate-limit'

// No commas or whitespace (MAIL_ADDRESS_RE): destinations are joined with ','
// for Mailcow's `goto`, so either inside one entry would smuggle in another.
const destination = z
  .string()
  .trim()
  .max(MAX_MAIL_ADDRESS_LENGTH)
  .regex(MAIL_ADDRESS_RE, 'Each destination must be an email address')

const createSchema = z.object({
  localPart: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9._+-]+$/i, 'Use letters, digits, dots, dashes or underscores'),
  destinations: z
    .array(destination)
    .min(1, 'Add at least one destination')
    .max(100),
  active: z.boolean().optional(),
})

const patchSchema = z.object({
  id: z.number().int().positive(),
  destinations: z.array(destination).min(1).max(100).optional(),
  active: z.boolean().optional(),
})

const deleteSchema = z.object({ id: z.number().int().positive() })

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serviceId: string }> }
) {
  const { serviceId } = await params
  try {
    const { domains } = await resolveEmailService(request, serviceId)
    const all = await listAliases(domains)
    // The catch-all is managed separately; keep it out of the alias list so it
    // cannot be deleted from here by accident.
    return NextResponse.json({ aliases: all.filter((a) => !a.isCatchAll) })
  } catch (err) {
    const { error, status } = emailServiceErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serviceId: string }> }
) {
  const { serviceId } = await params
  try {
    const { service, auth, domains } = await resolveEmailService(request, serviceId)
    if (service.status !== 'active') {
      return NextResponse.json(
        { error: 'This email service is not active.' },
        { status: 409 }
      )
    }

    const body = createSchema.parse(await request.json())
    const address = `${body.localPart.toLowerCase()}@${service.domain}`

    const limited = limitEmailMutation('mailRouting', auth.userId)
    if (limited) return limited

    // An alias with a mailbox's own address REPLACES delivery to that mailbox.
    // From this form that is almost always an accident, so refuse it unless
    // the mailbox stays one of the destinations; deliberate forwarding has its
    // own place (the mailbox's Forwarding tab) that explains the trade-off.
    const listed = await listMailboxes(service.domain)
    if (!listed.success) {
      return NextResponse.json(
        { error: friendlyMailcowError(listed.error) },
        { status: 502 }
      )
    }
    const mailboxAddresses = (listed.mailboxes || []).map((b) => b.address)
    if (aliasShadowsMailbox(address, body.destinations, mailboxAddresses)) {
      return NextResponse.json(
        {
          error: `${address} is a mailbox. An alias with the same address would stop mail reaching it. To send its mail somewhere else, open the mailbox's settings and use the Forwarding tab — or add ${address} itself as one of the destinations.`,
          code: 'ALIAS_SHADOWS_MAILBOX',
          mailbox: address,
        },
        { status: 409 }
      )
    }

    const result = await createAlias(
      address,
      body.destinations,
      domains,
      body.active !== false
    )

    await logAudit({
      userId: auth.userId,
      action: 'email.alias.create',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: {
        address,
        destinations: body.destinations.length,
        error: result.error,
      },
    })

    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 422 })
    }
    return NextResponse.json({ ok: true, address })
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

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ serviceId: string }> }
) {
  const { serviceId } = await params
  try {
    const { service, auth, domains } = await resolveEmailService(request, serviceId)
    // Same rule as POST: a suspended service must not be able to re-enable or
    // redirect forwarding. (DELETE stays allowed — removing is always safe.)
    if (service.status !== 'active') {
      return NextResponse.json(
        { error: 'This email service is not active.' },
        { status: 409 }
      )
    }
    const body = patchSchema.parse(await request.json())

    // Re-pointing an alias changes where mail goes, so it shares the routing
    // budget. Only disabling it is free: that can only stop forwarding.
    if (body.destinations !== undefined || body.active === true) {
      const limited = limitEmailMutation('mailRouting', auth.userId)
      if (limited) return limited
    }

    const result = await updateAlias(
      body.id,
      { destinations: body.destinations, active: body.active },
      domains
    )

    await logAudit({
      userId: auth.userId,
      action: 'email.alias.update',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: { id: body.id, active: body.active, error: result.error },
    })

    if (!result.success) {
      return NextResponse.json(
        { error: result.error },
        { status: result.error === 'Alias not found' ? 404 : 422 }
      )
    }
    return NextResponse.json({ ok: true })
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
  { params }: { params: Promise<{ serviceId: string }> }
) {
  const { serviceId } = await params
  try {
    const { service, auth, domains } = await resolveEmailService(request, serviceId)
    const body = deleteSchema.parse(await request.json())

    const result = await deleteAlias(body.id, domains)

    await logAudit({
      userId: auth.userId,
      action: 'email.alias.delete',
      resource: 'emailService',
      resourceId: service.id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: { id: body.id, error: result.error },
    })

    if (!result.success) {
      return NextResponse.json(
        { error: result.error },
        { status: result.error === 'Alias not found' ? 404 : 422 }
      )
    }
    return NextResponse.json({ ok: true })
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
