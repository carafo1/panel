import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { requireProjectAccess } from '@/lib/project-access'
import { encrypt } from '@/lib/encryption'
import { isAdmin } from '@/lib/security'
import { deleteMailbox as mailcowDeleteMailbox, updateMailbox as mailcowUpdateMailbox } from '@/lib/mailcow'
import { ownerMailboxPlan, ownerMailboxUsage, mailServerFailure } from '@/lib/vps/website-mailbox'
import {
  decideWebsiteMailbox,
  mailboxState,
  parseQuotaBytes,
  quotaBytesToMB,
} from '@/lib/vps/website-mailbox-policy'

/**
 * Project Email Mailbox Endpoint (single)
 * =========================================
 *
 *   PATCH   /api/hosting/[id]/email/[mailboxId]
 *              body: { password?, quota?, active? }   (quota in bytes)
 *              — change the password, size, or enabled flag. Applied on the
 *                mail server first; the row only changes when that worked.
 *
 *   DELETE  /api/hosting/[id]/email/[mailboxId]
 *              — remove the mailbox from the mail server, then the row.
 *
 * Access: the caller needs 'data' on the project in the URL (owner, platform
 * admin, team owner/admin). The mailbox is then verified to belong to that
 * project: its Domain must be owned by the project's owner (Domain.userId)
 * AND be linked to the project — either Domain.projectId, or its name is one
 * of the project's domains (customDomain / WebsiteDomain rows), the same set
 * the list endpoint shows. Without the project check a team member with
 * access to one project could reach the owner's mailboxes on every domain.
 */

function maskPassword(_encrypted: string): string {
  return '••••••••'
}

const normaliseDomain = (value: string) => value.toLowerCase().trim().replace(/\.+$/, '')

async function loadProjectMailbox(mailboxId: string, projectId: string, ownerId: string) {
  const mailbox = await db.emailMailbox.findUnique({
    where: { id: mailboxId },
    include: { domain: { select: { id: true, userId: true, name: true, projectId: true } } },
  })
  if (!mailbox) return null
  if (!mailbox.domain || mailbox.domain.userId !== ownerId) return null
  if (mailbox.domain.projectId === projectId) return mailbox

  const [project, websiteDomains] = await Promise.all([
    db.project.findUnique({ where: { id: projectId }, select: { customDomain: true } }),
    db.websiteDomain.findMany({ where: { projectId }, select: { domain: true } }),
  ])
  const names = new Set<string>()
  if (project?.customDomain) names.add(normaliseDomain(project.customDomain))
  for (const r of websiteDomains) if (r.domain) names.add(normaliseDomain(r.domain))
  return names.has(normaliseDomain(mailbox.domain.name)) ? mailbox : null
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; mailboxId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId, mailboxId } = await params

    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response

    const mailbox = await loadProjectMailbox(mailboxId, projectId, access.ownerId)
    if (!mailbox) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const data: { password?: string; quota?: bigint; active?: boolean } = {}
    const remote: { password?: string; quotaMB?: number; active?: boolean } = {}

    if (typeof body.password === 'string' && body.password.length > 0) {
      if (body.password.length < 8 || body.password.length > 256) {
        return NextResponse.json(
          { error: 'Password must be between 8 and 256 characters long.' },
          { status: 400 }
        )
      }
      data.password = encrypt(body.password)
      remote.password = body.password
    }

    if (body.quota !== undefined) {
      const quotaBytes = parseQuotaBytes(body.quota)
      if (quotaBytes === null) {
        return NextResponse.json({ error: 'Mailbox size must be at least 1 MB.' }, { status: 400 })
      }
      const plan = isAdmin(decoded.role) ? null : await ownerMailboxPlan(access.ownerId)
      const usage = await ownerMailboxUsage(access.ownerId, mailbox.id)
      const verdict = decideWebsiteMailbox({
        plan,
        existingCount: usage.count,
        allocatedBytes: usage.allocatedBytes,
        quotaBytes,
        resize: true,
      })
      if (!verdict.ok) {
        return NextResponse.json({ error: verdict.error, code: verdict.code }, { status: verdict.status })
      }
      data.quota = BigInt(verdict.quotaBytes)
      remote.quotaMB = quotaBytesToMB(verdict.quotaBytes)
    }

    if (typeof body.active === 'boolean') {
      data.active = body.active
      remote.active = body.active
    }

    if (Object.keys(data).length === 0) {
      return NextResponse.json(
        { error: 'No updatable fields supplied (password, quota, active).' },
        { status: 400 }
      )
    }

    // A pending mailbox was never created on the mail server, so there is
    // nothing there to change: saying "updated" would be untrue.
    if (!mailbox.mailcowId) {
      return NextResponse.json(
        {
          error: 'This mailbox was never set up on the mail server. Delete it and create it again.',
          code: 'MAILBOX_PENDING',
        },
        { status: 409 }
      )
    }

    // Mail server first: the password used to change only in our database,
    // so the customer was told it had changed while the old one kept working.
    const applied = await mailcowUpdateMailbox({ address: mailbox.address, ...remote }).catch((err) => ({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    }))
    if (!applied.success) {
      console.error(`[email] mail server refused update of ${mailbox.address}:`, applied.error)
      return mailServerFailure(applied.error)
    }

    const updated = await db.emailMailbox.update({
      where: { id: mailboxId },
      data,
    })

    await logAudit({
      userId: decoded.userId,
      action: 'project.email.mailbox.update',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: {
        mailboxId,
        address: updated.address,
        updatedFields: Object.keys(data),
      },
    })

    return NextResponse.json({
      mailbox: {
        id: updated.id,
        address: updated.address,
        localPart: updated.localPart,
        domainId: updated.domainId,
        domainName: mailbox.domain.name,
        password: maskPassword(updated.password),
        quota: Number(updated.quota),
        active: updated.active,
        status: mailboxState(updated),
        isDefault: updated.isDefault,
        mailcowId: updated.mailcowId || null,
        dkimEnabled: updated.dkimEnabled,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      },
      updatedFields: Object.keys(data),
    })
  } catch (error) {
    console.error('Patch email mailbox error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; mailboxId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId, mailboxId } = await params

    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response

    const mailbox = await loadProjectMailbox(mailboxId, projectId, access.ownerId)
    if (!mailbox) {
      return NextResponse.json({ error: 'Mailbox not found' }, { status: 404 })
    }

    // Remove it from the mail server first, unless it never got there
    // (pending). "Already gone" (access_denied) counts as removed. Any other
    // failure keeps the row: deleting it would hide a mailbox that still
    // receives mail and still accepts its password.
    if (mailbox.mailcowId) {
      const removed = await mailcowDeleteMailbox(mailbox.address).catch((err) => ({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      if (!removed.success && !/access_denied/i.test(removed.error || '')) {
        console.error(`[email] mail server refused delete of ${mailbox.address}:`, removed.error)
        return mailServerFailure(removed.error)
      }
    }

    await db.emailMailbox.delete({ where: { id: mailboxId } })

    await logAudit({
      userId: decoded.userId,
      action: 'project.email.mailbox.delete',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { mailboxId, address: mailbox.address },
    })

    return NextResponse.json({ message: 'Mailbox deleted' })
  } catch (error) {
    console.error('Delete email mailbox error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
