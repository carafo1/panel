/**
 * POST /api/admin/mail-server/actions
 *
 * Operator actions on the mail server. Every action is validated, executed
 * against Mailcow, and written to the audit log with its outcome.
 *
 *   queue       — deliver | hold | unhold | delete (ids) | flush
 *   quarantine  — release | delete (ids)
 *   unban       — networks[] or all
 *   mailbox     — suspend | activate | reset-password (address)
 *
 * A password reset returns the temporary password once in the response; it
 * is never stored or written to the audit log.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { isMailcowConfigured } from '@/lib/mailcow-manage'
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'
import {
  queueAction,
  quarantineAdminAction,
  resetMailboxPassword,
  setMailboxActive,
  unban,
} from '@/lib/mail-admin'

const bodySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('queue'),
    action: z.enum(['deliver', 'hold', 'unhold', 'delete', 'flush']),
    ids: z.array(z.string().max(32)).max(500).optional(),
  }),
  z.object({
    type: z.literal('quarantine'),
    action: z.enum(['release', 'delete']),
    ids: z.array(z.number().int().positive()).min(1).max(500),
  }),
  z.object({
    type: z.literal('unban'),
    networks: z.union([z.literal('all'), z.array(z.string().max(64)).min(1).max(100)]),
  }),
  z.object({
    type: z.literal('mailbox'),
    action: z.enum(['suspend', 'activate', 'reset-password']),
    address: z.string().email().max(254),
    /** Required for reset-password: stored in the audit log and sent to the owner. */
    reason: z.string().trim().max(500).optional(),
  }),
])

export async function POST(request: Request) {
  const decoded = await requireAdminRole(request)
  if (!decoded) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  }
  if (!isMailcowConfigured()) {
    return NextResponse.json({ error: 'The mail server is not configured' }, { status: 503 })
  }

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(await request.json())
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof z.ZodError ? err.issues[0]?.message || 'Invalid request' : 'Invalid request',
      },
      { status: 400 }
    )
  }

  // Resetting a customer's mailbox password hands an operator their mail:
  // super admins only, with a written reason the owner is told about.
  if (body.type === 'mailbox' && body.action === 'reset-password') {
    if (decoded.role !== 'super_admin') {
      return NextResponse.json({ error: 'Super admin access required to reset a mailbox password' }, { status: 403 })
    }
    if (!body.reason || body.reason.length < 3) {
      return NextResponse.json({ error: 'A reason is required to reset a mailbox password.' }, { status: 400 })
    }
  }

  let result: { success: boolean; error?: string; temporaryPassword?: string }
  let auditAction: string
  let resourceId: string | undefined
  let metadata: Record<string, unknown>
  let unreachable = false

  try {
    switch (body.type) {
      case 'queue':
        result = await queueAction(body.action, body.ids)
        auditAction = `admin.mail.queue.${body.action}`
        metadata = { ids: body.ids?.slice(0, 50), count: body.ids?.length ?? 0 }
        break
      case 'quarantine':
        result = await quarantineAdminAction(body.action, body.ids)
        auditAction = `admin.mail.quarantine.${body.action}`
        metadata = { ids: body.ids.slice(0, 50), count: body.ids.length }
        break
      case 'unban':
        result = await unban(body.networks)
        auditAction = 'admin.mail.unban'
        metadata = { networks: body.networks }
        break
      case 'mailbox': {
        const address = body.address.trim().toLowerCase()
        resourceId = address
        auditAction = `admin.mail.mailbox.${body.action}`
        metadata = { address, ...(body.reason ? { reason: body.reason } : {}) }
        result =
          body.action === 'reset-password'
            ? await resetMailboxPassword(address)
            : await setMailboxActive(address, body.action === 'activate')
        break
      }
    }
  } catch (err) {
    console.error('[admin/mail-server/actions] failed', body.type, err)
    unreachable = true
    result = { success: false, error: 'Could not reach the mail server. Try again in a moment.' }
    auditAction = `admin.mail.${body.type}`
    metadata = {}
  }

  await logAudit({
    userId: decoded.userId,
    action: auditAction,
    resource: 'mailServer',
    resourceId,
    req: request,
    status: result.success ? 'success' : 'failure',
    // Never the temporary password.
    metadata: { ...metadata, error: result.error },
  })

  if (result.success && body.type === 'mailbox' && body.action === 'reset-password') {
    await notifyMailboxOwnerOfReset(body.address.trim().toLowerCase(), body.reason || '')
  }

  if (!result.success) {
    // 502 when the mail server could not be reached (same as the GET views),
    // 400 when it answered and refused the request.
    return NextResponse.json(
      { error: result.error || 'The action failed' },
      { status: unreachable ? 502 : 400 }
    )
  }
  return NextResponse.json(
    {
      success: true,
      ...(result.temporaryPassword ? { temporaryPassword: result.temporaryPassword } : {}),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}

/** Tell the customer who owns the mail domain that an operator reset a mailbox password. */
async function notifyMailboxOwnerOfReset(address: string, reason: string): Promise<void> {
  try {
    const domain = address.split('@')[1] || ''
    const service = await db.emailService.findUnique({
      where: { domain },
      select: { userId: true, user: { select: { email: true, name: true } } },
    })
    if (!service) return
    const body = `An administrator reset the password of the mailbox ${address}. Reason: ${reason.slice(0, 300)}. Every signed-in mail app was disconnected; set a new password at the next sign-in.`
    await createNotification({
      userId: service.userId,
      title: 'Mailbox password reset by support',
      message: body,
      type: 'warning',
      link: '/?tab=email',
      category: 'security',
    }).catch(() => {})
    if (service.user?.email) {
      await sendSecurityNoticeEmail(service.user.email, service.user.name, 'Mailbox password reset by support', body)
    }
  } catch (err) {
    console.error('[admin/mail-server/actions] owner notice failed:', err instanceof Error ? err.message : err)
  }
}
