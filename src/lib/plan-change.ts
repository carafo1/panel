/**
 * Customer plan upgrade and downgrade.
 *
 * `planId` used to be written once at checkout and never again, so "Select
 * Plan" on Billing bought a SECOND subscription — a real customer ended up
 * paying for Starter and Professional at once. Changing plan now always moves
 * the one subscription the customer has for that product.
 *
 * The money rules (each one closes a hole the first version had):
 *
 *   1. An upgrade takes effect only once its proration invoice is PAID. The
 *      invoice is a `plan_change` invoice: it has no due date (an unpaid
 *      upgrade quote must never make the sweep suspend a customer whose
 *      current plan is paid for) and it is applied by applyPaidPlanChange,
 *      which every settlement path reaches through onInvoiceSettled. Wallet
 *      credit is spent on it first, so a customer in credit switches at once.
 *   2. Downgrade credit is based on what was actually PAID for the rest of the
 *      period — never more than the list-price difference, and nothing for a
 *      period that was free or is still unpaid.
 *   3. Only one open plan-change quote at a time; a second request is refused
 *      until the first is paid or cancelled.
 *   4. Only plans a customer can buy (active, not hidden, not archived), of the
 *      same product, currency and billing cycle.
 *   5. Only an active or trialing subscription whose period is still running —
 *      never pending, past_due, suspended, cancelled or expired — and a plan
 *      change never changes the subscription's status.
 *   6. A downgrade the customer does not fit (8 websites on a 1-website plan)
 *      is refused with the specifics.
 */
import { db } from './db'
import { adjustCredit, applyCreditToInvoice } from './credit'
import { nextInvoiceNumber } from './invoices'
import { calculateTax } from './tax'
import {
  PLAN_CHANGE_INVOICE_TYPE,
  OCCUPYING_STATUSES,
  planChangeBlocker,
  productTypeOf,
  slotOf,
} from './subscription-rules'

const round2 = (n: number) => Math.round(n * 100) / 100

export interface PlanSummary {
  id: string
  name: string
  price: number
  currency: string
  billingCycle: string
}

export interface PlanChangePreview {
  ok: boolean
  error?: string
  /** Machine-readable reason when !ok. */
  code?: string
  direction: 'upgrade' | 'downgrade' | 'same'
  subscriptionId?: string
  currentPlan: PlanSummary
  targetPlan: PlanSummary
  /** Days left in the paid period. */
  daysRemaining: number
  /** Positive = customer owes (before tax); negative = credit issued. */
  amountDue: number
  currency: string
  /** Upgrades are applied once the invoice is paid; the rest at once. */
  appliesWhen: 'immediately' | 'after_payment'
  /** Wallet balance that will be spent on an upgrade first. */
  creditBalance: number
  /** Resources that exceed the target plan — blocks a downgrade. */
  blockers: Array<{ resource: string; used: number; limit: number }>
}

const emptyPlan: PlanSummary = { id: '', name: '', price: 0, currency: 'USD', billingCycle: 'monthly' }

function summary(p: { id: string; name: string; price: number; currency: string | null; billingCycle: string | null }): PlanSummary {
  return {
    id: p.id,
    name: p.name,
    price: p.price,
    currency: (p.currency || 'USD').toUpperCase(),
    billingCycle: p.billingCycle || 'monthly',
  }
}

/** null/0 = unlimited, consistent with the rest of the catalogue. */
function limitOf(plan: Record<string, unknown>, column: string): number | null {
  const raw = plan[column]
  return typeof raw === 'number' && raw > 0 ? raw : null
}

/** Hosting usage against the columns a plan can cap (mirrors lib/plan-limits). */
export async function hostingUsage(userId: string) {
  const [websites, domains, databases, ftpAccounts, cronJobs] = await Promise.all([
    db.project.count({ where: { userId } }),
    db.domain.count({ where: { userId, status: { not: 'deleted' } } }),
    db.websiteDatabase.count({ where: { project: { userId } } }),
    db.ftpAccount.count({ where: { project: { userId } } }),
    db.cronJob.count({ where: { project: { userId } } }),
  ])
  return { websites, domains, databases, ftpAccounts, cronJobs }
}

const USAGE_TO_COLUMN: Record<string, string> = {
  websites: 'projects',
  domains: 'maxDomains',
  databases: 'maxDatabases',
  ftpAccounts: 'maxFtpAccounts',
  cronJobs: 'maxCronJobs',
}

const FRIENDLY: Record<string, string> = {
  websites: 'websites',
  domains: 'domains',
  databases: 'databases',
  ftpAccounts: 'FTP accounts',
  cronJobs: 'cron jobs',
}

// ── Pure money rules (unit-tested) ───────────────────────────────────────

export interface PaidSlice {
  /** Money actually received for this slice, net of tax and refunds. */
  net: number
  start: Date
  end: Date
}

/** Value still unused, now, of what was paid for each slice of the period. */
export function remainingPaidValue(slices: PaidSlice[], now: Date): number {
  let total = 0
  for (const s of slices) {
    const len = s.end.getTime() - s.start.getTime()
    if (len <= 0 || s.net <= 0) continue
    const left = Math.min(Math.max(s.end.getTime() - now.getTime(), 0), len)
    total += s.net * (left / len)
  }
  return round2(total)
}

/**
 * The price of a change for the rest of the period.
 *
 *   upgrade   → amountDue = (new − old list price) × fraction remaining
 *   downgrade → credit    = the smaller of the list-price difference and
 *                           (unused paid value − cost of the new plan for the
 *                           remainder), never below zero
 *
 * The second term is what makes credit honest: a free or unpaid period earns
 * nothing back, and a discounted period earns back only what was paid.
 */
export function prorate(opts: {
  currentPrice: number
  targetPrice: number
  periodStart: Date
  periodEnd: Date
  now: Date
  paidRemaining: number
}): { fraction: number; daysRemaining: number; amountDue: number } {
  const periodMs = Math.max(opts.periodEnd.getTime() - opts.periodStart.getTime(), 1)
  const remainingMs = Math.min(Math.max(opts.periodEnd.getTime() - opts.now.getTime(), 0), periodMs)
  const fraction = remainingMs / periodMs
  const daysRemaining = Math.ceil(remainingMs / 86_400_000)
  if (opts.targetPrice > opts.currentPrice) {
    return { fraction, daysRemaining, amountDue: round2((opts.targetPrice - opts.currentPrice) * fraction) }
  }
  if (opts.targetPrice < opts.currentPrice) {
    const listCredit = (opts.currentPrice - opts.targetPrice) * fraction
    const paidCredit = Math.max(0, opts.paidRemaining - opts.targetPrice * fraction)
    const credit = round2(Math.min(listCredit, paidCredit))
    return { fraction, daysRemaining, amountDue: credit > 0 ? -credit : 0 }
  }
  return { fraction, daysRemaining, amountDue: 0 }
}

/** Paid invoices of this subscription that cover part of the current period. */
export async function paidSlices(sub: { id: string; currentPeriodStart: Date; currentPeriodEnd: Date }): Promise<PaidSlice[]> {
  const invoices = await db.invoice.findMany({
    where: {
      subscriptionId: sub.id,
      status: { in: ['paid', 'partially_paid'] },
      type: { in: ['standard', PLAN_CHANGE_INVOICE_TYPE] },
    },
  })
  const slices: PaidSlice[] = []
  for (const inv of invoices) {
    // Checkout and renewal invoices carry their period. Legacy ones without
    // one are taken to cover the subscription's current period only if they
    // were raised inside it.
    const start = inv.periodStart ?? (inv.createdAt >= sub.currentPeriodStart ? sub.currentPeriodStart : null)
    const end = inv.periodEnd ?? (start ? sub.currentPeriodEnd : null)
    if (!start || !end) continue
    if (end.getTime() <= sub.currentPeriodStart.getTime()) continue // an earlier period
    const received = (inv.amountPaid || 0) + (inv.creditApplied || 0) - (inv.amountRefunded || 0)
    // Tax is not plan value: take it off in proportion to what was received.
    const taxShare = inv.total > 0 ? (inv.tax || 0) * Math.min(1, received / inv.total) : 0
    slices.push({ net: Math.max(0, received - taxShare), start, end })
  }
  return slices
}

// ── Resolution ───────────────────────────────────────────────────────────

/**
 * The subscription a change to `target` applies to: the given one (it must be
 * the caller's), or the customer's hosting subscription.
 */
async function resolveSubscription(userId: string, target: { planType: string | null; slug: string }, subscriptionId?: string | null) {
  if (subscriptionId) {
    const sub = await db.subscription.findUnique({ where: { id: subscriptionId }, include: { plan: true } })
    return sub && sub.userId === userId ? sub : null
  }
  const type = productTypeOf(target)
  const subs = await db.subscription.findMany({
    where: { userId, status: { in: [...OCCUPYING_STATUSES] } },
    include: { plan: true },
    orderBy: { createdAt: 'desc' },
  })
  const same = subs.filter((s) => productTypeOf(s.plan) === type)
  // Email is per domain: without an explicit subscription it is ambiguous.
  if (type === 'email' && same.length !== 1) return null
  return same[0] ?? null
}

export async function openPlanChangeInvoice(subscriptionId: string) {
  return db.invoice.findFirst({
    where: { subscriptionId, type: PLAN_CHANGE_INVOICE_TYPE, status: { in: ['unpaid', 'partially_paid'] } },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * What changing to `targetPlanId` would cost and whether it is allowed.
 * Writes nothing — the UI shows this before the customer commits.
 */
export async function previewPlanChange(
  userId: string,
  targetPlanId: string,
  opts: { subscriptionId?: string | null; now?: Date } = {}
): Promise<PlanChangePreview> {
  const now = opts.now ?? new Date()
  const base = {
    direction: 'same' as const,
    currentPlan: emptyPlan,
    targetPlan: emptyPlan,
    daysRemaining: 0,
    amountDue: 0,
    currency: 'USD',
    appliesWhen: 'immediately' as const,
    creditBalance: 0,
    blockers: [],
  }
  const refuse = (error: string, code: string, extra: Partial<PlanChangePreview> = {}): PlanChangePreview => ({
    ...base,
    ...extra,
    ok: false,
    error,
    code,
  })

  const target = await db.plan.findUnique({ where: { id: targetPlanId } })
  if (!target) return refuse('Plan not found.', 'PLAN_NOT_FOUND')
  // A customer can only move to a plan they could buy.
  if (!target.active || target.archived || target.hidden) {
    return refuse('That plan is not available.', 'PLAN_UNAVAILABLE')
  }

  const sub = await resolveSubscription(userId, target, opts.subscriptionId)
  if (!sub?.plan) {
    return refuse('You do not have a subscription to change. Choose a plan to buy one.', 'NO_SUBSCRIPTION', {
      targetPlan: summary(target),
    })
  }
  const extra = { subscriptionId: sub.id, currentPlan: summary(sub.plan), targetPlan: summary(target) }

  const blocked = planChangeBlocker(sub, now)
  if (blocked) return refuse(blocked, 'SUBSCRIPTION_NOT_CHANGEABLE', extra)
  if (target.id === sub.planId) return refuse('You are already on that plan.', 'SAME_PLAN', extra)
  if (productTypeOf(target) !== productTypeOf(sub.plan)) {
    return refuse('That plan is for a different product.', 'PRODUCT_MISMATCH', extra)
  }
  if (extra.targetPlan.currency !== extra.currentPlan.currency) {
    return refuse(
      `That plan is priced in ${extra.targetPlan.currency} and yours in ${extra.currentPlan.currency}. Contact billing support to switch currency.`,
      'CURRENCY_MISMATCH',
      extra
    )
  }
  if (extra.targetPlan.billingCycle !== extra.currentPlan.billingCycle) {
    return refuse(
      'That plan has a different billing cycle. Contact billing support to switch between monthly and yearly billing.',
      'CYCLE_MISMATCH',
      extra
    )
  }
  const open = await openPlanChangeInvoice(sub.id)
  if (open) {
    return refuse(
      `Invoice ${open.number} for a plan change is still unpaid. Pay it or cancel that change first.`,
      'PLAN_CHANGE_PENDING',
      extra
    )
  }

  // ── Does the customer fit? ────────────────────────────────────────
  const blockers: PlanChangePreview['blockers'] = []
  if (productTypeOf(target) === 'email') {
    const slot = await slotOf(sub)
    if (slot.mailDomain) {
      const used = await db.emailMailbox.count({ where: { address: { endsWith: `@${slot.mailDomain}` } } })
      const limit = target.emailMailboxes ?? target.maxEmailAccounts ?? null
      if (limit && used > limit) blockers.push({ resource: 'mailboxes', used, limit })
    }
  } else {
    const usage = await hostingUsage(userId)
    for (const [key, used] of Object.entries(usage)) {
      const limit = limitOf(target as unknown as Record<string, unknown>, USAGE_TO_COLUMN[key]!)
      if (limit !== null && used > limit) blockers.push({ resource: FRIENDLY[key] || key, used, limit })
    }
  }

  const paidRemaining = remainingPaidValue(await paidSlices(sub), now)
  const p = prorate({
    currentPrice: sub.plan.price,
    targetPrice: target.price,
    periodStart: sub.currentPeriodStart,
    periodEnd: sub.currentPeriodEnd,
    now,
    paidRemaining,
  })
  const user = await db.user.findUnique({ where: { id: userId }, select: { creditBalance: true } })

  return {
    ok: blockers.length === 0,
    error:
      blockers.length > 0
        ? `You are using more than the ${target.name} plan allows. Reduce these first: ` +
          blockers.map((b) => `${b.used} ${b.resource} (limit ${b.limit})`).join(', ')
        : undefined,
    code: blockers.length > 0 ? 'DOES_NOT_FIT' : undefined,
    direction: target.price > sub.plan.price ? 'upgrade' : target.price < sub.plan.price ? 'downgrade' : 'same',
    ...extra,
    daysRemaining: p.daysRemaining,
    amountDue: p.amountDue,
    currency: extra.targetPlan.currency,
    appliesWhen: p.amountDue > 0 ? 'after_payment' : 'immediately',
    creditBalance: round2(user?.creditBalance || 0),
    blockers,
  }
}

export interface PlanChangeResult {
  ok: boolean
  error?: string
  code?: string
  subscriptionId?: string
  /** 'applied' = on the new plan now; 'awaiting_payment' = invoice raised. */
  state?: 'applied' | 'awaiting_payment'
  invoiceId?: string
  invoiceNumber?: string
  /** What is left to pay on the invoice after wallet credit. */
  balanceDue?: number
  creditIssued?: number
  amountDue?: number
  currency?: string
  /** Projects whose container limits still need re-applying. */
  projectsToRedeploy?: string[]
}

interface PlanChangeNotes {
  kind: 'plan_change'
  fromPlanId: string
  toPlanId: string
  quotedAt: string
  appliedAt?: string
}

function parseNotes(raw: string | null): PlanChangeNotes | null {
  if (!raw) return null
  try {
    const n = JSON.parse(raw)
    return n?.kind === 'plan_change' && n.fromPlanId && n.toPlanId ? n : null
  } catch {
    return null
  }
}

/**
 * Move the subscription's resources onto a plan. Only planId and the
 * allowances change — never the status or the period.
 */
async function applyPlan(sub: { id: string; userId: string; planId: string }, fromPlanId: string, toPlanId: string) {
  const target = await db.plan.findUnique({ where: { id: toPlanId } })
  if (!target) return { applied: false, projects: [] as string[] }

  // Conditional on the plan we priced: a concurrent change, or a second
  // settlement of the same invoice, matches nothing.
  const moved = await db.subscription.updateMany({
    where: { id: sub.id, planId: fromPlanId },
    data: { planId: toPlanId },
  })
  if (moved.count !== 1) return { applied: false, projects: [] as string[] }

  let projects: string[] = []
  if (productTypeOf(target) === 'email') {
    const services = await db.emailService.findMany({ where: { subscriptionId: sub.id } })
    for (const s of services) {
      const mailboxes = target.emailMailboxes ?? target.maxEmailAccounts ?? s.mailboxLimit
      const perBox = target.emailStoragePerMailboxGB ?? s.storagePerMailboxGB
      const total = target.emailTotalStorageGB ?? mailboxes * perBox
      const updated = await db.emailService.update({
        where: { id: s.id },
        data: { planId: target.id, mailboxLimit: mailboxes, storagePerMailboxGB: perBox, totalStorageGB: total },
      })
      // Push the new quota to the mail server. A failure is logged and left
      // to the email reconcile; the allowance in the panel is already right.
      const { syncMailcowLimits } = await import('./email-hosting')
      await syncMailcowLimits(updated).catch((err) =>
        console.error('[plan-change] mail limits not pushed for', s.domain, err)
      )
    }
  } else {
    const rows = await db.project.findMany({ where: { userId: sub.userId }, select: { id: true } })
    await db.$transaction(
      rows.map((p) =>
        db.project.update({
          where: { id: p.id },
          data: {
            resourceCpuCores: target.cpuCores,
            resourceRamMB: target.ramMB,
            resourceStorageGB: target.diskMB ? Math.round(target.diskMB / 1024) : null,
          },
        })
      )
    )
    projects = rows.map((p) => p.id)
  }
  return { applied: true, projects }
}

/**
 * Request a plan change.
 *
 *   - Upgrade with something to pay: raises a plan_change invoice, spends
 *     wallet credit on it, and switches only if that settled it. Otherwise the
 *     customer pays the invoice (Billing → Pay now) and the switch happens
 *     then, through applyPaidPlanChange.
 *   - Downgrade / same price: switches now and credits what was paid for the
 *     unused remainder.
 */
export async function changePlan(
  userId: string,
  targetPlanId: string,
  opts: { subscriptionId?: string | null } = {}
): Promise<PlanChangeResult> {
  const preview = await previewPlanChange(userId, targetPlanId, opts)
  if (!preview.ok || !preview.subscriptionId) {
    return { ok: false, error: preview.error, code: preview.code }
  }
  const sub = await db.subscription.findUnique({ where: { id: preview.subscriptionId } })
  if (!sub) return { ok: false, error: 'Subscription disappeared — please retry.' }

  const fromPlanId = preview.currentPlan.id
  const toPlanId = preview.targetPlan.id

  if (preview.amountDue > 0) {
    const amount = preview.amountDue
    const tax = await calculateTax({ base: amount, userId })
    const total = round2(amount + tax.total)
    const notes: PlanChangeNotes = { kind: 'plan_change', fromPlanId, toPlanId, quotedAt: new Date().toISOString() }

    let invoice: Awaited<ReturnType<typeof db.invoice.create>> | null = null
    for (let attempt = 0; attempt < 3 && !invoice; attempt++) {
      try {
        invoice = await db.invoice.create({
          data: {
            number: await nextInvoiceNumber(),
            userId,
            subscriptionId: sub.id,
            planId: toPlanId,
            type: PLAN_CHANGE_INVOICE_TYPE,
            periodStart: new Date(),
            periodEnd: sub.currentPeriodEnd,
            notes: JSON.stringify(notes),
            items: JSON.stringify([
              {
                description:
                  `Upgrade ${preview.currentPlan.name} → ${preview.targetPlan.name}, ` +
                  `${preview.daysRemaining} day${preview.daysRemaining === 1 ? '' : 's'} left in the current period`,
                quantity: 1,
                unitPrice: amount,
                total: amount,
              },
            ]),
            subtotal: amount,
            tax: tax.total,
            taxName: tax.label,
            total,
            currency: preview.currency,
            status: 'unpaid',
            // Deliberately no due date: an unpaid upgrade quote is not debt,
            // and the overdue sweep only acts on invoices that have one.
            dueDate: null,
          },
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (attempt === 2 || !/unique/i.test(msg)) throw err
      }
    }
    if (!invoice) return { ok: false, error: 'Could not raise the invoice. Please retry.' }

    // Spend wallet credit first. Settling the invoice in full runs
    // onInvoiceSettled → applyPaidPlanChange, which switches the plan.
    await applyCreditToInvoice({ invoiceId: invoice.id }).catch((err) =>
      console.error('[plan-change] credit not applied to', invoice!.number, err)
    )
    const fresh = await db.invoice.findUnique({ where: { id: invoice.id } })
    const balanceDue = fresh
      ? round2(Math.max(0, fresh.total - (fresh.creditApplied || 0) - (fresh.amountPaid || 0)))
      : total
    const after = await db.subscription.findUnique({ where: { id: sub.id }, select: { planId: true } })
    const applied = after?.planId === toPlanId
    return {
      ok: true,
      subscriptionId: sub.id,
      state: applied ? 'applied' : 'awaiting_payment',
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      balanceDue,
      amountDue: amount,
      currency: preview.currency,
      creditIssued: 0,
    }
  }

  const { applied, projects } = await applyPlan(sub, fromPlanId, toPlanId)
  if (!applied) return { ok: false, error: 'Your plan changed while this was being applied. Please review and retry.' }

  let creditIssued = 0
  if (preview.amountDue < 0) {
    const owed = Math.abs(preview.amountDue)
    const res = await adjustCredit({
      userId,
      amount: owed,
      type: 'adjustment',
      description: `Downgrade to ${preview.targetPlan.name}: unused paid time on ${preview.currentPlan.name}`,
      currency: preview.currency,
      notify: true,
    }).catch((err) => {
      console.error('[plan-change] credit issue failed:', err)
      return null
    })
    if (res?.success) creditIssued = owed
  }

  return {
    ok: true,
    subscriptionId: sub.id,
    state: 'applied',
    creditIssued,
    amountDue: preview.amountDue,
    currency: preview.currency,
    projectsToRedeploy: projects,
  }
}

/**
 * Apply the upgrade behind a just-settled plan_change invoice. Called from
 * billing-enforcement.onInvoiceSettled, so every settlement route (gateway,
 * bank transfer confirmed by an admin, wallet credit, admin "mark paid")
 * switches the plan. Idempotent.
 *
 * If the switch can no longer happen — the subscription was cancelled or
 * moved to another plan in the meantime — the customer has paid for nothing,
 * so the payment goes to their wallet instead of disappearing.
 */
export async function applyPaidPlanChange(invoiceId: string): Promise<{ applied: boolean; detail: string }> {
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId } })
  if (!invoice || invoice.type !== PLAN_CHANGE_INVOICE_TYPE) return { applied: false, detail: 'not a plan change' }
  if (invoice.status !== 'paid') return { applied: false, detail: `invoice is ${invoice.status}` }
  const notes = parseNotes(invoice.notes)
  if (!notes || !invoice.subscriptionId) return { applied: false, detail: 'invoice has no plan-change details' }
  if (notes.appliedAt) return { applied: true, detail: 'already applied' }

  const sub = await db.subscription.findUnique({ where: { id: invoice.subscriptionId } })
  if (!sub) return { applied: false, detail: 'subscription not found' }

  const markNotes = (extra: Record<string, unknown>) =>
    db.invoice.update({ where: { id: invoice.id }, data: { notes: JSON.stringify({ ...notes, ...extra }) } })

  if (sub.planId === notes.toPlanId) {
    await markNotes({ appliedAt: new Date().toISOString() })
    return { applied: true, detail: 'already on the target plan' }
  }

  const usable = sub.status !== 'cancelled' && sub.planId === notes.fromPlanId
  const result = usable ? await applyPlan(sub, notes.fromPlanId, notes.toPlanId) : { applied: false, projects: [] }
  if (result.applied) {
    await markNotes({ appliedAt: new Date().toISOString() })
    const target = await db.plan.findUnique({ where: { id: notes.toPlanId }, select: { name: true } })
    const { createNotification } = await import('./notifications')
    await createNotification({
      userId: sub.userId,
      title: 'Plan upgraded',
      message: `Payment received — you are now on ${target?.name || 'your new plan'}. Your websites pick up the new CPU and memory limits the next time each one is redeployed (WordPress: Apply settings).`,
      type: 'success',
      link: '/?tab=billing',
    }).catch(() => {})
    return { applied: true, detail: 'plan switched' }
  }

  // Paid, but nothing left to switch: refund the money to the wallet once.
  const received = round2((invoice.amountPaid || 0) + (invoice.creditApplied || 0))
  if (received > 0) {
    await adjustCredit({
      userId: invoice.userId,
      amount: received,
      type: 'refund',
      description: `Plan change on invoice ${invoice.number} could not be applied (subscription ${sub.status === 'cancelled' ? 'cancelled' : 'changed'}); payment returned as credit`,
      invoiceId: invoice.id,
      currency: invoice.currency,
      notify: true,
    }).catch((err) => console.error('[plan-change] could not credit unapplied change', invoice.number, err))
  }
  await markNotes({ appliedAt: new Date().toISOString(), unapplied: true, creditedBack: received })
  return { applied: false, detail: 'subscription no longer matches; payment credited to wallet' }
}

/**
 * Void one open plan-change quote. Wallet credit already spent on it goes
 * back to the wallet; a quote that received real money (a gateway or bank
 * payment) is never voided here — that needs a person.
 */
async function voidQuote(inv: { id: string; number: string; userId: string; status: string; amountPaid: number; creditApplied: number }): Promise<boolean> {
  if ((inv.amountPaid || 0) > 0) return false
  const voided = await db.invoice.updateMany({
    where: { id: inv.id, status: inv.status, amountPaid: 0, creditApplied: inv.creditApplied },
    data: { status: 'void' },
  })
  if (voided.count !== 1) return false
  const credit = round2(inv.creditApplied || 0)
  if (credit > 0) {
    await adjustCredit({
      userId: inv.userId,
      amount: credit,
      type: 'refund',
      description: `Plan change withdrawn: credit from invoice ${inv.number} returned`,
      invoiceId: inv.id,
      notify: false,
    }).catch((err) => console.error('[plan-change] credit not returned for', inv.number, err))
  }
  return true
}

/** Withdraw an unpaid plan-change quote (returning any credit spent on it). */
export async function cancelPendingPlanChange(
  userId: string,
  subscriptionId: string
): Promise<{ ok: boolean; error?: string; invoiceNumber?: string }> {
  const sub = await db.subscription.findUnique({ where: { id: subscriptionId }, select: { userId: true } })
  if (!sub || sub.userId !== userId) return { ok: false, error: 'Subscription not found' }
  const open = await openPlanChangeInvoice(subscriptionId)
  if (!open) return { ok: false, error: 'There is no pending plan change.' }
  if ((open.amountPaid || 0) > 0) {
    return { ok: false, error: 'Part of this change is already paid. Contact support to cancel it.' }
  }
  if (!(await voidQuote(open))) return { ok: false, error: 'The invoice changed while cancelling. Please retry.' }
  return { ok: true, invoiceNumber: open.number }
}

/**
 * Void unpaid plan-change quotes for a subscription whose period is rolling
 * over (or ending): they priced a remainder that no longer exists. Credit
 * spent on them is returned. Called by renewals and cancellation.
 */
export async function voidStalePlanChanges(subscriptionId: string): Promise<number> {
  const open = await db.invoice.findMany({
    where: { subscriptionId, type: PLAN_CHANGE_INVOICE_TYPE, status: { in: ['unpaid', 'partially_paid'] }, amountPaid: 0 },
  })
  let n = 0
  for (const inv of open) if (await voidQuote(inv)) n++
  return n
}
