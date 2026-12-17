/**
 * Website mailbox helpers that need the database or build responses. The
 * pure rules are in website-mailbox-policy.ts.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { findWebsiteSubscription } from '@/lib/plan-limits'
import { friendlyMailcowError, MAIL_SERVER_NOT_CONFIGURED } from '@/lib/mailcow'
import { isCustomDomainBacked, mailDomainNames } from '@/lib/mailcow-tenant'
import type { MailboxPlanLimits } from './website-mailbox-policy'

/** The owner's current plan limits for website mailboxes (null: no plan). */
export async function ownerMailboxPlan(ownerId: string): Promise<MailboxPlanLimits | null> {
  // The website-hosting plan only: an email plan never sets hosting limits.
  const sub = await findWebsiteSubscription(ownerId)
  if (!sub?.plan) return null
  const p = sub.plan
  return {
    name: p.name,
    maxEmailAccounts: p.maxEmailAccounts,
    emailStoragePerMailboxGB: p.emailStoragePerMailboxGB,
    emailTotalStorageGB: p.emailTotalStorageGB,
    diskMB: p.diskMB,
  }
}

/** Mailboxes and allocated storage across every domain the owner has. */
export async function ownerMailboxUsage(ownerId: string, excludeId?: string) {
  const where = { domain: { userId: ownerId }, ...(excludeId ? { id: { not: excludeId } } : {}) }
  const [count, sum] = await Promise.all([
    db.emailMailbox.count({ where }),
    db.emailMailbox.aggregate({ where, _sum: { quota: true } }),
  ])
  return { count, allocatedBytes: Number(sum._sum.quota ?? 0) }
}

/** The response for a mail-server failure: 503 when it is not available, 502 when it refused. */
export function mailServerFailure(error: string | undefined | null) {
  if (!error || error === MAIL_SERVER_NOT_CONFIGURED || /not configured/i.test(error)) {
    return NextResponse.json(
      { error: 'Email is not available right now, so nothing was changed. Please try again later.', code: 'MAIL_SERVER_UNAVAILABLE' },
      { status: 503 }
    )
  }
  if (/Mailcow API 5\d\d|fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND/i.test(error)) {
    return NextResponse.json(
      { error: 'The mail server did not respond, so nothing was changed. Please try again in a few minutes.', code: 'MAIL_SERVER_UNAVAILABLE' },
      { status: 503 }
    )
  }
  return NextResponse.json(
    { error: friendlyMailcowError(error), code: 'MAIL_SERVER_REFUSED' },
    { status: 502 }
  )
}

/**
 * The domains a website may have mailboxes on: its own domain once it is
 * backed, plus its verified website domains (lib/mailcow-tenant).
 */
export async function loadProjectMailDomains(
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
    verifiedWebsiteDomains: websiteDomains
      .map((r) => r.domain.toLowerCase().trim().replace(/\.+$/, ''))
      .filter(Boolean),
  }
}

export interface WebsiteMailSummary {
  /** The hosting plan and its mailbox allowance (null: unlimited); null without a hosting plan. */
  plan: { name: string; maxEmailAccounts: number | null } | null
  /** Mailboxes in use across the owner's domains (what the plan limit counts). */
  used: number
  sites: Array<{ projectId: string; name: string; domains: string[]; mailboxes: number }>
}

/**
 * Mailboxes that come with the customer's hosting plan, per website, for the
 * Email Hosting page: those mailboxes are managed inside each website, and the
 * page used to offer only standalone email plans, as if the customer had none.
 */
export async function websiteMailSummary(ownerId: string): Promise<WebsiteMailSummary> {
  const [plan, usage, projects] = await Promise.all([
    ownerMailboxPlan(ownerId),
    ownerMailboxUsage(ownerId),
    db.project.findMany({
      where: { userId: ownerId, status: { not: 'deleted' } },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    }),
  ])
  const sites: WebsiteMailSummary['sites'] = []
  for (const p of projects) {
    const { allowed } = await loadProjectMailDomains(p.id)
    if (!allowed.length) continue
    const mailboxes = await db.emailMailbox.count({ where: { domain: { name: { in: allowed } } } })
    sites.push({ projectId: p.id, name: p.name, domains: allowed, mailboxes })
  }
  return {
    // 0 or empty means no limit, as decideWebsiteMailbox reads it.
    plan: plan ? { name: plan.name || 'hosting', maxEmailAccounts: plan.maxEmailAccounts && plan.maxEmailAccounts > 0 ? plan.maxEmailAccounts : null } : null,
    used: usage.count,
    sites,
  }
}
