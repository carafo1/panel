import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { requireProjectAccess } from '@/lib/project-access'
import { encrypt } from '@/lib/encryption'
import { isAdmin } from '@/lib/security'
import { ownerMailboxPlan, ownerMailboxUsage, mailServerFailure } from '@/lib/vps/website-mailbox'
import {
  addDomain as mailcowAddDomain,
  createMailbox as mailcowCreateMailbox,
  generateDkim as mailcowGenerateDkim,
} from '@/lib/mailcow'
import { mailDomainNames, decideMailboxDomain, isCustomDomainBacked } from '@/lib/mailcow-tenant'
import { publishEmailDnsInBackground } from '@/lib/email-dns-publish'
import {
  decideWebsiteMailbox,
  isDomainAlreadyThere,
  mailboxState,
  parseQuotaBytes,
  quotaBytesToMB,
} from '@/lib/vps/website-mailbox-policy'

/**
 * Project Email Mailboxes Endpoint (collection)
 * ===============================================
 *
 *   GET  /api/hosting/[id]/email            — list all EmailMailbox rows for the
 *                                              project's domains (passwords masked).
 *   POST /api/hosting/[id]/email            — create a new mailbox.
 *            body: { localPart, domainName, password, quota? }  (quota in bytes)
 *
 * Mailboxes are stored against the `Domain` model (a project's mail domains
 * are `project.customDomain` plus its VERIFIED `WebsiteDomain` rows). The
 * requested domain must be one of those. An existing Domain row must already
 * belong to the project owner; a new row is only created for a verified
 * WebsiteDomain (status='active', emailHosted=true, projectId=project.id).
 * See decideMailboxDomain in lib/mailcow-tenant.
 *
 * A mailbox row is only saved once the mail server has created the mailbox:
 * when the mail server is unavailable (503) or refuses (502/400) nothing is
 * saved and the customer is told. The plan's email-account count and email
 * storage are enforced before anything is created. The password is only sent
 * to the mail server; at rest it is AES-256-GCM encrypted, and it is never
 * returned (the customer typed it).
 */

function maskPassword(_encrypted: string): string {
  // We can't decrypt here just to mask — return a generic mask.
  return '••••••••'
}

function normaliseDomain(value: string): string {
  return value.toLowerCase().trim().replace(/\.+$/, '')
}

function isValidLocalPart(localPart: string): boolean {
  if (!localPart) return false
  if (localPart.length > 64) return false
  // RFC 5321 "dot-string" — alphanumeric + selected specials, no leading/trailing dot, no double dots.
  return (
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(localPart) &&
    !localPart.startsWith('.') &&
    !localPart.endsWith('.') &&
    !localPart.includes('..')
  )
}

function isValidDomain(domain: string): boolean {
  if (!domain) return false
  return /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(domain) && domain.length <= 253
}

/**
 * The project's mail domains: its customDomain (only when proven, see
 * isCustomDomainBacked) plus every VERIFIED
 * WebsiteDomain (the same set lib/mailcow-tenant uses for every other mail
 * route). Unverified WebsiteDomains are only claims and are excluded.
 */
async function loadProjectMailDomains(
  projectId: string
): Promise<{ allowed: string[]; verifiedWebsiteDomains: string[] }> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, userId: true, customDomain: true },
  })
  if (!project) return { allowed: [], verifiedWebsiteDomains: [] }

  const websiteDomains = await db.websiteDomain.findMany({
    where: { projectId, verified: true },
    select: { domain: true, verified: true },
  })
  return {
    allowed: mailDomainNames({
      customDomain: project.customDomain,
      customDomainVerified: await isCustomDomainBacked(project, websiteDomains),
      websiteDomains,
    }),
    verifiedWebsiteDomains: websiteDomains.map((r) => normaliseDomain(r.domain)).filter(Boolean),
  }
}

async function collectProjectDomainNames(projectId: string): Promise<string[]> {
  return (await loadProjectMailDomains(projectId)).allowed
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response

    // Resolve every domain name that belongs to this project, then find the
    // Domain rows owned by the project's owner that match those names.
    const domainNames = await collectProjectDomainNames(projectId)
    const domainRows = domainNames.length
      ? await db.domain.findMany({
          where: { userId: access.ownerId, name: { in: domainNames } },
          select: { id: true, name: true },
        })
      : []
    const domainIds = domainRows.map((d) => d.id)
    const domainNameById = new Map(domainRows.map((d) => [d.id, d.name]))

    const mailboxes = domainIds.length
      ? await db.emailMailbox.findMany({
          where: { domainId: { in: domainIds } },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
        })
      : []

    return NextResponse.json({
      mailboxes: mailboxes.map((m) => ({
        id: m.id,
        address: m.address,
        localPart: m.localPart,
        domainId: m.domainId,
        domainName: domainNameById.get(m.domainId) || null,
        password: maskPassword(m.password),
        // Bytes as a plain number: BigInt is not JSON (and 50 GB fits).
        quota: Number(m.quota),
        active: m.active,
        // 'pending' = saved while the mail server failed; it does not work yet.
        status: mailboxState(m),
        isDefault: m.isDefault,
        mailcowId: m.mailcowId || null,
        dkimEnabled: m.dkimEnabled,
        createdAt: m.createdAt.toISOString(),
        updatedAt: m.updatedAt.toISOString(),
      })),
      domains: domainNames,
    })
  } catch (error) {
    console.error('List email mailboxes error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const localPart = String(body.localPart || '').toLowerCase().trim()
    const domainName = normaliseDomain(String(body.domainName || ''))
    const password = typeof body.password === 'string' ? body.password : ''
    const requestedQuota = parseQuotaBytes(body.quota)

    if (!isValidLocalPart(localPart)) {
      return NextResponse.json(
        { error: 'Invalid local part — use letters, numbers, dots and standard specials (max 64 chars).' },
        { status: 400 }
      )
    }
    if (!isValidDomain(domainName)) {
      return NextResponse.json({ error: 'Invalid domain name.' }, { status: 400 })
    }
    if (password.length < 8 || password.length > 256) {
      return NextResponse.json(
        { error: 'Password must be between 8 and 256 characters long.' },
        { status: 400 }
      )
    }
    if (requestedQuota === null) {
      return NextResponse.json({ error: 'Mailbox size must be at least 1 MB.' }, { status: 400 })
    }

    // The mailbox address must be unique across the whole table.
    const address = `${localPart}@${domainName}`
    const existing = await db.emailMailbox.findUnique({ where: { address } })
    if (existing) {
      return NextResponse.json(
        { error: `A mailbox for ${address} already exists.` },
        { status: 409 }
      )
    }

    // Plan: number of email accounts and email storage (admins are not limited).
    const plan = isAdmin(decoded.role) ? null : await ownerMailboxPlan(access.ownerId)
    const usage = await ownerMailboxUsage(access.ownerId)
    const verdict = decideWebsiteMailbox({
      plan,
      existingCount: usage.count,
      allocatedBytes: usage.allocatedBytes,
      quotaBytes: requestedQuota,
    })
    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.error, code: verdict.code }, { status: verdict.status })
    }
    const quotaBytes = verdict.quotaBytes

    // SECURITY: decide ownership BEFORE any write. The domain must be one of
    // this project's verified domains (customDomain or a verified
    // WebsiteDomain); an existing Domain row must already belong to the
    // project owner (a team member adding a mailbox must not end up owning
    // it) and is never re-assigned. The old upsert accepted any name
    // (another tenant's domain, gmail.com) and moved another user's Domain
    // row onto this project before its ownership check ran.
    const { allowed, verifiedWebsiteDomains } = await loadProjectMailDomains(projectId)
    const existingDomain = await db.domain.findFirst({
      where: { name: domainName },
      select: {
        id: true,
        userId: true,
        projectId: true,
        status: true,
        verification: { select: { verified: true } },
      },
    })
    const decision = decideMailboxDomain({
      domainName,
      allowedDomains: allowed,
      verifiedWebsiteDomains,
      existing: existingDomain
        ? {
            id: existingDomain.id,
            userId: existingDomain.userId,
            projectId: existingDomain.projectId,
            status: existingDomain.status,
            verified: existingDomain.verification?.verified ?? null,
          }
        : null,
      ownerId: access.ownerId,
      projectId,
    })
    if (!decision.ok) {
      return NextResponse.json({ error: decision.error }, { status: decision.status })
    }

    // Mail server first, database second: a mailbox row only exists for a
    // mailbox that really works. (Failures used to be logged and the row
    // saved anyway, so the customer was told the mailbox had been created.)
    const added = await mailcowAddDomain({
      domain: domainName,
      quota: 10240,
      mailboxes: 50,
      aliases: 100,
    }).catch((err) => ({ success: false, error: err instanceof Error ? err.message : String(err) }))
    if (!added.success && !isDomainAlreadyThere(added.error)) {
      console.error(`[email] mail server refused domain ${domainName}:`, added.error)
      return mailServerFailure(added.error)
    }

    const created = await mailcowCreateMailbox({
      localPart,
      domain: domainName,
      password,
      name: localPart,
      quota: quotaBytesToMB(quotaBytes),
    }).catch((err) => ({ success: false, mailboxId: undefined, error: err instanceof Error ? err.message : String(err) }))
    if (!created.success || !created.mailboxId) {
      console.error(`[email] mail server refused mailbox ${address}:`, created.error)
      return mailServerFailure(created.error || 'The mail server did not confirm the mailbox.')
    }
    const mailcowId = created.mailboxId

    // DKIM (best-effort: the mailbox works without it; the DNS card shows it).
    let dkimEnabled = false
    try {
      const dkim = await mailcowGenerateDkim(domainName, 'mail')
      dkimEnabled = dkim.success
    } catch (err) {
      console.warn('[email] mailcow generateDkim failed (continuing):', err)
    }
    // Zone on our nameservers: publish DKIM/DMARC/autodiscover (not awaited).
    publishEmailDnsInBackground(domainName)

    let domainRow: { id: string }
    if (decision.action === 'reuse') {
      domainRow = await db.domain.update({
        where: { id: decision.domainId },
        data: { emailHosted: true, ...(decision.linkProject ? { projectId } : {}) },
        select: { id: true },
      })
    } else {
      try {
        domainRow = await db.domain.create({
          data: {
            name: domainName,
            userId: access.ownerId,
            projectId,
            status: 'active',
            emailHosted: true,
          },
          select: { id: true },
        })
      } catch (err) {
        // Unique-name race: someone created the row between our read and now.
        if ((err as { code?: string })?.code === 'P2002') {
          return NextResponse.json(
            { error: 'This domain was just added elsewhere. Please retry.' },
            { status: 409 }
          )
        }
        throw err
      }
    }

    // If this is the domain's first mailbox, mark it as default (admin).
    const existingCount = await db.emailMailbox.count({ where: { domainId: domainRow.id } })

    const mailbox = await db.emailMailbox.create({
      data: {
        domainId: domainRow.id,
        address,
        localPart,
        password: encrypt(password),
        quota: BigInt(quotaBytes),
        active: true,
        isDefault: existingCount === 0,
        mailcowId,
        dkimEnabled,
      },
    })

    await logAudit({
      userId: decoded.userId,
      action: 'project.email.mailbox.create',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { address, domainName, quota: quotaBytes },
    })

    return NextResponse.json(
      {
        mailbox: {
          id: mailbox.id,
          address: mailbox.address,
          localPart: mailbox.localPart,
          domainId: mailbox.domainId,
          domainName,
          password: maskPassword(mailbox.password),
          quota: Number(mailbox.quota),
          active: mailbox.active,
          status: mailboxState(mailbox),
          isDefault: mailbox.isDefault,
          mailcowId: mailbox.mailcowId || null,
          dkimEnabled: mailbox.dkimEnabled,
          createdAt: mailbox.createdAt.toISOString(),
          updatedAt: mailbox.updatedAt.toISOString(),
        },
      },
      { status: 201 }
    )
  } catch (error) {
    console.error('Create email mailbox error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
