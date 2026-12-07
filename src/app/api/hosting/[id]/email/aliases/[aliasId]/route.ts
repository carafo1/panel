/**
 * /api/hosting/[id]/email/aliases/[aliasId]
 *   PATCH  — update destinations / enable / disable
 *   DELETE — remove the alias
 *
 * Ownership is re-checked against the caller's domains inside mailcow-manage:
 * an alias id on its own proves nothing about who it belongs to.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { logAudit } from '@/lib/audit'
import { resolveMailTenant, mailErrorResponse } from '@/lib/mailcow-tenant'
import { updateAlias, deleteAlias } from '@/lib/mailcow-manage'
import { aliasDestinationsSchema } from '@/lib/email-alias-schema'
import { limitEmailMutation } from '@/lib/email-rate-limit'

const patchSchema = z.object({
  destinations: aliasDestinationsSchema.optional(),
  active: z.boolean().optional(),
})

type Ctx = { params: Promise<{ id: string; aliasId: string }> }

/** Mailcow alias ids are positive integers; anything else cannot be one. */
function parseAliasId(raw: string): number | null {
  return /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null
}

export async function PATCH(request: Request, { params }: Ctx) {
  const { id, aliasId } = await params
  try {
    const { domains, auth } = await resolveMailTenant(request, id)
    const aliasNum = parseAliasId(aliasId)
    if (aliasNum === null) {
      return NextResponse.json({ error: 'Alias not found' }, { status: 404 })
    }
    const body = patchSchema.parse(await request.json())
    // Re-pointing or re-enabling changes where mail goes; disabling is free.
    if (body.destinations !== undefined || body.active === true) {
      const limited = limitEmailMutation('mailRouting', auth.userId)
      if (limited) return limited
    }
    const result = await updateAlias(aliasNum, body, domains)
    await logAudit({
      userId: auth.userId,
      action: 'email.alias.update',
      resource: 'project',
      resourceId: id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: {
        aliasId,
        destinations: body.destinations?.length,
        active: body.active,
        error: result.error,
      },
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
    const { error, status } = mailErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}

export async function DELETE(request: Request, { params }: Ctx) {
  const { id, aliasId } = await params
  try {
    const { domains, auth } = await resolveMailTenant(request, id)
    const aliasNum = parseAliasId(aliasId)
    if (aliasNum === null) {
      return NextResponse.json({ error: 'Alias not found' }, { status: 404 })
    }
    const result = await deleteAlias(aliasNum, domains)
    await logAudit({
      userId: auth.userId,
      action: 'email.alias.delete',
      resource: 'project',
      resourceId: id,
      req: request,
      status: result.success ? 'success' : 'failure',
      metadata: { aliasId, error: result.error },
    })
    if (!result.success) {
      return NextResponse.json(
        { error: result.error },
        { status: result.error === 'Alias not found' ? 404 : 422 }
      )
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    const { error, status } = mailErrorResponse(err)
    return NextResponse.json({ error }, { status })
  }
}
