/**
 * /api/hosting/[id]/email/aliases
 *   GET  — aliases and forwarders on the project's domains
 *   POST — create one  { address, destinations[], active? }
 *
 * An alias with several destinations IS a forwarder, and one whose address is
 * `@domain` is the catch-all; they are the same Mailcow object, so they are
 * managed together here.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import { resolveMailTenant, mailErrorResponse } from '@/lib/mailcow-tenant'
import { listAliases, createAlias } from '@/lib/mailcow-manage'
import {
  MAIL_ALIAS_ADDRESS_RE,
  aliasDestinationsSchema,
} from '@/lib/email-alias-schema'
import { limitEmailMutation } from '@/lib/email-rate-limit'

const createSchema = z.object({
  // `name@domain`, or `@domain` for the catch-all. Which domains are allowed
  // is decided by createAlias against the tenant's own list.
  address: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .regex(MAIL_ALIAS_ADDRESS_RE, 'Enter an address like name@example.com'),
  destinations: aliasDestinationsSchema,
  active: z.boolean().optional(),
})

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  try {
    const { domains } = await resolveMailTenant(request, id)
    const aliases = await listAliases(domains)
    return NextResponse.json({ aliases, domains })
  } catch (err) {
    const { error, status } = mailErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  try {
    const { domains, auth } = await resolveMailTenant(request, id)
    const body = createSchema.parse(await request.json())
    const limited = limitEmailMutation('mailRouting', auth.userId)
    if (limited) return limited
    const result = await createAlias(
      body.address,
      body.destinations,
      domains,
      body.active ?? true
    )
    await logAudit({
      userId: auth.userId,
      action: 'email.alias.create',
      resource: 'project',
      resourceId: id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: {
        address: body.address,
        destinations: body.destinations.length,
        error: result.error,
      },
    })
    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 422 })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: err.issues[0]?.message || 'Invalid request' },
        { status: 400 }
      )
    }
    const { error, status } = mailErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}
