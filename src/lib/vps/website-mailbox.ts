/**
 * Website mailbox helpers that need the database or build responses. The
 * pure rules are in website-mailbox-policy.ts.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { friendlyMailcowError, MAIL_SERVER_NOT_CONFIGURED } from '@/lib/mailcow'
import type { MailboxPlanLimits } from './website-mailbox-policy'

/** The owner's current plan limits for website mailboxes (null: no plan). */
export async function ownerMailboxPlan(ownerId: string): Promise<MailboxPlanLimits | null> {
  const sub = await db.subscription.findFirst({
    where: { userId: ownerId, status: { in: ['active', 'trialing', 'past_due'] } },
    orderBy: { createdAt: 'desc' },
    include: { plan: true },
  })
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
