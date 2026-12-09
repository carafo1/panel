/**
 * Subscription rules shared by checkout, plan change (customer and admin), the
 * Billing page and the duplicate report.
 *
 * The incident behind this module: "Select Plan" on Billing started a NEW
 * subscription for a customer who already had one, so a real customer paid for
 * Starter and Professional at the same time. And an admin "change plan" on a
 * CANCELLED duplicate flipped it back to active with a period already in the
 * past, which the next sweep would have renewed and charged.
 *
 * The rules, in one place so the paths cannot drift:
 *
 *   1. A customer holds at most ONE subscription per product slot. A slot is
 *      the product type ("hosting"), except for email, where each mail domain
 *      is its own product (an email plan sells mailboxes on one domain, and
 *      EmailService is unique per domain) — so the slot is "email:<domain>".
 *   2. A subscription occupies its slot while it is active, trialing,
 *      past_due or suspended. Pending (unpaid checkout) and cancelled ones do
 *      not.
 *   3. Only an active or trialing subscription whose period has not ended can
 *      change plan, and a plan change never changes the subscription's status.
 */
import { db } from '@/lib/db'

/** Statuses that hold the customer's slot for a product. */
export const OCCUPYING_STATUSES = ['active', 'trialing', 'past_due', 'suspended'] as const

/** Statuses a plan change is allowed from. */
export const PLAN_CHANGEABLE_STATUSES = ['active', 'trialing'] as const

/** Invoice type for a prorated upgrade that applies only once it is paid. */
export const PLAN_CHANGE_INVOICE_TYPE = 'plan_change'

export type ProductType = 'hosting' | 'email' | 'domain'

/** Known email plan slugs, for rows created before Plan.planType existed. */
const LEGACY_EMAIL_SLUG = /(^email[-_])|([-_]email$)/i

/** The product family a plan belongs to. */
export function productTypeOf(plan: { planType?: string | null; slug?: string | null } | null | undefined): ProductType {
  const t = (plan?.planType || '').toLowerCase()
  if (t === 'email' || t === 'domain') return t
  if (plan?.slug && LEGACY_EMAIL_SLUG.test(plan.slug)) return 'email'
  return 'hosting'
}

/**
 * True only for a subscription Stripe really bills. Checkout used to stamp a
 * `sub_sim_<ts>` placeholder on every panel-managed subscription; those (and
 * the old demo ids) are ours.
 */
export function isStripeManaged(stripeSubId: string | null | undefined): boolean {
  if (!stripeSubId) return false
  return !stripeSubId.startsWith('sub_sim_') && !stripeSubId.startsWith('sub_demo')
}

export interface ChangeableCheck {
  status: string
  currentPeriodEnd: Date | string
  stripeSubId?: string | null
}

/**
 * Why this subscription may NOT change plan, or null when it may. Used by the
 * customer and the admin path alike.
 */
export function planChangeBlocker(sub: ChangeableCheck, now = new Date()): string | null {
  if (sub.status === 'cancelled') {
    return 'This subscription has been cancelled. A cancelled subscription cannot change plan; the customer has to buy a plan instead.'
  }
  if (sub.status === 'pending') {
    return 'This subscription has not been paid for yet. Pay or cancel the open order before changing plan.'
  }
  if (sub.status === 'past_due' || sub.status === 'suspended') {
    return 'This subscription has an overdue invoice. Pay it first, then change plan.'
  }
  if (!(PLAN_CHANGEABLE_STATUSES as readonly string[]).includes(sub.status)) {
    return `A ${sub.status} subscription cannot change plan.`
  }
  if (new Date(sub.currentPeriodEnd).getTime() <= now.getTime()) {
    return 'This subscription’s billing period has ended. Renew it before changing plan.'
  }
  if (isStripeManaged(sub.stripeSubId)) {
    return 'This subscription is billed by Stripe. Change it from the Stripe billing portal so the two stay in sync.'
  }
  return null
}

/** Normalise a mail domain the way email-hosting does. */
export function normaliseMailDomain(d: string | null | undefined): string {
  return (d || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '')
}

/** Mail domains a subscription pays for (its EmailService rows, or the checkout metadata). */
async function mailDomainsOf(subscriptionId: string): Promise<string[]> {
  const services = await db.emailService.findMany({
    where: { subscriptionId },
    select: { domain: true },
  })
  if (services.length) return services.map((s) => normaliseMailDomain(s.domain))
  // Not provisioned yet: the domain is on the payment that bought it.
  const payment = await db.payment.findFirst({
    where: { subscriptionId },
    orderBy: { createdAt: 'asc' },
    select: { metadata: true },
  })
  try {
    const m = payment?.metadata ? JSON.parse(payment.metadata) : null
    return typeof m?.domainName === 'string' && m.domainName ? [normaliseMailDomain(m.domainName)] : []
  } catch {
    return []
  }
}

export interface SlotHolder {
  id: string
  status: string
  planId: string
  planName: string
  currentPeriodEnd: Date
  cancelAtPeriodEnd: boolean
}

/**
 * The subscription already holding the customer's slot for this product, or
 * null. `excludeId` skips the subscription being acted on.
 */
export async function findSlotHolder(opts: {
  userId: string
  type: ProductType
  /** Required for email: the slot is per mail domain. */
  mailDomain?: string | null
  excludeId?: string | null
  statuses?: readonly string[]
}): Promise<SlotHolder | null> {
  if (opts.type === 'domain') return null // domains are orders, not subscriptions
  const subs = await db.subscription.findMany({
    where: {
      userId: opts.userId,
      status: { in: [...(opts.statuses ?? OCCUPYING_STATUSES)] },
      ...(opts.excludeId ? { id: { not: opts.excludeId } } : {}),
    },
    include: { plan: { select: { name: true, slug: true, planType: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const wanted = normaliseMailDomain(opts.mailDomain)
  for (const s of subs) {
    if (productTypeOf(s.plan) !== opts.type) continue
    if (opts.type === 'email') {
      if (!wanted) continue
      const domains = await mailDomainsOf(s.id)
      if (!domains.includes(wanted)) continue
    }
    return {
      id: s.id,
      status: s.status,
      planId: s.planId,
      planName: s.plan?.name || 'your plan',
      currentPeriodEnd: s.currentPeriodEnd,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    }
  }
  return null
}

/** The slot a subscription occupies: "hosting" or "email:<domain>". */
export async function slotOf(sub: {
  id: string
  plan: { planType?: string | null; slug?: string | null } | null
}): Promise<{ type: ProductType; mailDomain: string | null; key: string }> {
  const type = productTypeOf(sub.plan)
  if (type !== 'email') return { type, mailDomain: null, key: type }
  const domains = await mailDomainsOf(sub.id)
  const mailDomain = domains[0] || null
  return { type, mailDomain, key: `email:${mailDomain ?? `unknown-${sub.id}`}` }
}

/**
 * Would turning this subscription active give the customer a second
 * subscription in the same slot? Returns the other one, or null.
 * Used by every admin action that can set a subscription to active.
 */
export async function conflictIfActivated(subscriptionId: string): Promise<SlotHolder | null> {
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    include: { plan: { select: { planType: true, slug: true } } },
  })
  if (!sub) return null
  const slot = await slotOf(sub)
  if (slot.type === 'email' && !slot.mailDomain) return null
  return findSlotHolder({
    userId: sub.userId,
    type: slot.type,
    mailDomain: slot.mailDomain,
    excludeId: sub.id,
  })
}

// ── Duplicate report ──────────────────────────────────────────────────────

export interface DuplicateGroup {
  userId: string
  email: string | null
  slot: string
  subscriptions: Array<{
    id: string
    plan: string
    price: number
    currency: string
    status: string
    createdAt: Date
    currentPeriodEnd: Date
    paidTotal: number
    recommendation: 'keep' | 'cancel'
  }>
  reason: string
}

/**
 * Customers holding more than one subscription in the same slot. Read-only:
 * it recommends which to cancel and changes nothing.
 *
 * Recommendation: keep the subscription on the most expensive plan (the
 * customer chose it most recently in every case seen so far, and cancelling
 * it would take away resources they are using); ties go to the newest. The
 * others are flagged "cancel", with what was paid on them so an operator can
 * decide on a refund or credit.
 */
export async function findDuplicateSubscriptions(): Promise<DuplicateGroup[]> {
  const subs = await db.subscription.findMany({
    where: { status: { in: [...OCCUPYING_STATUSES] } },
    include: {
      plan: { select: { name: true, slug: true, planType: true, price: true, currency: true } },
      user: { select: { email: true } },
    },
    orderBy: { createdAt: 'asc' },
  })

  const groups = new Map<string, typeof subs>()
  for (const s of subs) {
    const slot = await slotOf(s)
    if (slot.type === 'domain') continue
    const key = `${s.userId}|${slot.key}`
    const list = groups.get(key) ?? []
    list.push(s)
    groups.set(key, list)
  }

  const out: DuplicateGroup[] = []
  for (const [key, list] of groups) {
    if (list.length < 2) continue
    const keep = [...list].sort(
      (a, b) =>
        (b.plan?.price ?? 0) - (a.plan?.price ?? 0) ||
        b.createdAt.getTime() - a.createdAt.getTime()
    )[0]!
    const rows: DuplicateGroup['subscriptions'] = []
    for (const s of list) {
      const paid = await db.invoice.aggregate({
        where: { subscriptionId: s.id, status: { in: ['paid', 'partially_paid'] } },
        _sum: { amountPaid: true, creditApplied: true },
      })
      rows.push({
        id: s.id,
        plan: s.plan?.name ?? '(no plan)',
        price: s.plan?.price ?? 0,
        currency: s.plan?.currency || 'USD',
        status: s.status,
        createdAt: s.createdAt,
        currentPeriodEnd: s.currentPeriodEnd,
        paidTotal: Math.round(((paid._sum.amountPaid ?? 0) + (paid._sum.creditApplied ?? 0)) * 100) / 100,
        recommendation: s.id === keep.id ? 'keep' : 'cancel',
      })
    }
    out.push({
      userId: list[0]!.userId,
      email: list[0]!.user?.email ?? null,
      slot: key.split('|')[1]!,
      subscriptions: rows,
      reason: `Keep ${keep.plan?.name ?? keep.id} (highest plan); cancel the others at period end and credit any unused paid time.`,
    })
  }
  return out
}

// ── Atomic activation ─────────────────────────────────────────────────────

/**
 * Per-customer lock around "is the slot free?" + "activate". The panel runs as
 * one process (see lib/rate-limit), and SQLite interactive transactions that
 * read-then-write deadlock on the lock upgrade (see lib/credit), so the check
 * and the conditional write are serialised per customer here instead. Two
 * payments for two subscriptions in the same slot arriving together can no
 * longer both see a free slot and both activate.
 */
const slotLocks = new Map<string, Promise<unknown>>()

export async function withSlotLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = slotLocks.get(userId) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  slotLocks.set(userId, tail)
  try {
    return await run
  } finally {
    if (slotLocks.get(userId) === tail) slotLocks.delete(userId)
  }
}

export type ActivationOutcome =
  | { activated: true }
  | { activated: false; conflict: SlotHolder }
  | { activated: false; conflict: null; reason: 'status_changed' | 'not_found' }

/**
 * Set a subscription to active (with `data`) only when (a) it is still in one
 * of `fromStatuses` and (b) the customer holds no OTHER live subscription in
 * the same slot. Both conditions are checked and written under the slot lock,
 * the status condition in the UPDATE itself.
 */
export async function activateIfSlotFree(opts: {
  subscriptionId: string
  fromStatuses: readonly string[]
  data?: Record<string, unknown>
}): Promise<ActivationOutcome> {
  const sub = await db.subscription.findUnique({
    where: { id: opts.subscriptionId },
    select: { userId: true },
  })
  if (!sub) return { activated: false, conflict: null, reason: 'not_found' }
  return withSlotLock(sub.userId, async () => {
    const conflict = await conflictIfActivated(opts.subscriptionId)
    if (conflict) return { activated: false as const, conflict }
    const moved = await db.subscription.updateMany({
      where: { id: opts.subscriptionId, status: { in: [...opts.fromStatuses] } },
      data: { ...(opts.data || {}), status: 'active' },
    })
    return moved.count === 1
      ? { activated: true as const }
      : { activated: false as const, conflict: null, reason: 'status_changed' as const }
  })
}
