/**
 * Operator console: the customer list and the Customer 360 aggregate.
 *
 * Read-only. Every action taken from the console goes through the existing
 * admin endpoints (users, subscriptions, invoices, credit, impersonate…) or
 * /api/admin/customers/[id]/actions, each with its own rules and audit.
 *
 * Money is never summed across currencies: MRR is reported per currency.
 */
import type { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { balanceOwed, cur, cycleMonths, DEFAULT_CURRENCY } from '@/lib/revenue'
import { isStripeManaged, planChangeBlocker } from '@/lib/subscription-rules'
import { getCreditHistory } from '@/lib/credit'
import { OPERATOR_ROLES } from '@/lib/roles'
import { siteHostname } from '@/lib/site-address'
import { siteTypeLabel } from '@/lib/site-type'

const OWED = ['unpaid', 'pending', 'partially_paid', 'overdue']
const LIVE_SUB = ['active', 'trialing', 'past_due', 'suspended']
const ACCOUNT_STATUSES = ['active', 'suspended', 'fraud', 'closed']

export type CustomerSort =
  | 'joined_desc'
  | 'joined_asc'
  | 'name_asc'
  | 'name_desc'
  | 'email_asc'
  | 'mrr_desc'
  | 'mrr_asc'
  | 'signin_desc'
  | 'signin_asc'
export const CUSTOMER_SORTS: CustomerSort[] = [
  'joined_desc', 'joined_asc', 'name_asc', 'name_desc', 'email_asc', 'mrr_desc', 'mrr_asc', 'signin_desc', 'signin_asc',
]
/** Sorts on values computed outside the users table (MRR, last sign-in). */
const COMPUTED_SORTS: CustomerSort[] = ['mrr_desc', 'mrr_asc', 'signin_desc', 'signin_asc']
/** Upper bound on rows ranked in memory for a computed sort. */
const COMPUTED_SORT_CAP = 20_000

export interface CustomerListQuery {
  q?: string
  status?: string
  planId?: string
  overdue?: boolean
  /** customers (default) = user/client roles; operators = admin/super_admin; all */
  scope?: 'customers' | 'operators' | 'all'
  sort?: CustomerSort
  page?: number
  pageSize?: number
  now?: Date
}

export interface MoneyAmount {
  currency: string
  amount: number
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

/** Monthly recurring value of live subscriptions, one entry per currency. */
export function mrrByCurrency(
  subs: Array<{ status: string; plan: { price: number; billingCycle: string | null; currency: string | null } | null }>
): MoneyAmount[] {
  const map = new Map<string, number>()
  for (const s of subs) {
    if (s.status !== 'active' && s.status !== 'trialing') continue
    if (!s.plan) continue
    const months = cycleMonths(s.plan.billingCycle)
    if (months === null) continue // lifetime plans are not recurring revenue
    const c = cur(s.plan.currency)
    map.set(c, (map.get(c) || 0) + s.plan.price / months)
  }
  return [...map.entries()].map(([currency, amount]) => ({ currency, amount: round2(amount) }))
}

function scopeWhere(scope: CustomerListQuery['scope']): Prisma.UserWhereInput {
  if (scope === 'operators') return { role: { in: [...OPERATOR_ROLES] } }
  if (scope === 'all') return {}
  return { role: { notIn: [...OPERATOR_ROLES] } }
}

function orderBy(sort: CustomerSort | undefined): Prisma.UserOrderByWithRelationInput[] {
  switch (sort) {
    case 'joined_asc':
      return [{ createdAt: 'asc' }]
    case 'name_asc':
      return [{ name: 'asc' }, { createdAt: 'desc' }]
    case 'name_desc':
      return [{ name: 'desc' }, { createdAt: 'desc' }]
    case 'email_asc':
      return [{ email: 'asc' }]
    default:
      return [{ createdAt: 'desc' }]
  }
}

export async function listCustomers(query: CustomerListQuery) {
  const now = query.now ?? new Date()
  const pageSize = Math.min(Math.max(query.pageSize || 25, 1), 100)
  const page = Math.max(query.page || 1, 1)
  const q = (query.q || '').trim().slice(0, 100)

  const and: Prisma.UserWhereInput[] = [scopeWhere(query.scope)]
  if (q) {
    and.push({
      OR: [
        { email: { contains: q } },
        { name: { contains: q } },
        { domains: { some: { name: { contains: q.toLowerCase() } } } },
        { projects: { some: { OR: [{ customDomain: { contains: q.toLowerCase() } }, { subdomain: { contains: q.toLowerCase() } }] } } },
        { emailServices: { some: { domain: { contains: q.toLowerCase() } } } },
      ],
    })
  }
  if (query.status && ACCOUNT_STATUSES.includes(query.status)) and.push({ status: query.status })
  if (query.planId) and.push({ subscriptions: { some: { planId: query.planId, status: { in: LIVE_SUB } } } })
  if (query.overdue) {
    and.push({
      domainInvoices: {
        some: { status: { in: OWED }, type: { not: 'credit_note' }, dueDate: { lt: now } },
      },
    })
  }
  const where: Prisma.UserWhereInput = { AND: and }

  // MRR and last sign-in are not columns: rank every matching id on the server
  // (one light query each), then load just the page. MRR ranks by the platform
  // currency (DEFAULT_CURRENCY) first, then the sum of other currencies, so
  // amounts in different currencies are never added together for the order of
  // the main currency. Customers who never signed in sort last either way.
  let pageIds: string[] | null = null
  if (query.sort && COMPUTED_SORTS.includes(query.sort)) {
    const all = await db.user.findMany({
      where,
      take: COMPUTED_SORT_CAP,
      select: {
        id: true,
        createdAt: true,
        ...(query.sort.startsWith('mrr')
          ? { subscriptions: { where: { status: { in: LIVE_SUB } }, select: { status: true, plan: { select: { price: true, billingCycle: true, currency: true } } } } }
          : {}),
      },
    })
    let key: Map<string, [number, number]>
    if (query.sort.startsWith('mrr')) {
      key = new Map(
        all.map((u) => {
          const m = mrrByCurrency((u as unknown as { subscriptions: Parameters<typeof mrrByCurrency>[0] }).subscriptions)
          const main = m.find((x) => x.currency === DEFAULT_CURRENCY)?.amount ?? 0
          const other = m.filter((x) => x.currency !== DEFAULT_CURRENCY).reduce((s, x) => s + x.amount, 0)
          return [u.id, [main, other]]
        })
      )
    } else {
      const ids = all.map((u) => u.id)
      const rows = ids.length
        ? await db.session.groupBy({ by: ['userId'], where: { userId: { in: ids }, impersonatedBy: null }, _max: { createdAt: true } })
        : []
      const at = new Map(rows.map((r) => [r.userId, r._max.createdAt?.getTime() ?? null]))
      key = new Map(all.map((u) => [u.id, [at.get(u.id) ?? Number.NaN, 0]]))
    }
    const dir = query.sort.endsWith('_asc') ? 1 : -1
    const created = new Map(all.map((u) => [u.id, u.createdAt.getTime()]))
    all.sort((a, b) => {
      const ka = key.get(a.id)!
      const kb = key.get(b.id)!
      // Never signed in → last, in both directions.
      const na = Number.isNaN(ka[0])
      const nb = Number.isNaN(kb[0])
      if (na !== nb) return na ? 1 : -1
      if (!na && ka[0] !== kb[0]) return (ka[0] - kb[0]) * dir
      if (ka[1] !== kb[1]) return (ka[1] - kb[1]) * dir
      return created.get(b.id)! - created.get(a.id)! || a.id.localeCompare(b.id)
    })
    pageIds = all.slice((page - 1) * pageSize, page * pageSize).map((u) => u.id)
  }

  const [total, fetched] = await Promise.all([
    db.user.count({ where }),
    db.user.findMany({
      where: pageIds ? { id: { in: pageIds } } : where,
      orderBy: pageIds ? undefined : orderBy(query.sort),
      skip: pageIds ? undefined : (page - 1) * pageSize,
      take: pageIds ? undefined : pageSize,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        emailVerified: true,
        twoFactorEnabled: true,
        createdAt: true,
        subscriptions: {
          where: { status: { in: LIVE_SUB } },
          select: { id: true, status: true, plan: { select: { id: true, name: true, price: true, billingCycle: true, currency: true } } },
        },
        _count: {
          select: {
            projects: { where: { environment: 'production' } },
            domains: true,
          },
        },
      },
    }),
  ])
  const users = pageIds ? pageIds.map((id) => fetched.find((u) => u.id === id)!).filter(Boolean) : fetched

  const ids = users.map((u) => u.id)
  const [lastSignIns, overdueRows] = ids.length
    ? await Promise.all([
        db.session.groupBy({
          by: ['userId'],
          where: { userId: { in: ids }, impersonatedBy: null },
          _max: { createdAt: true },
        }),
        db.invoice.findMany({
          where: { userId: { in: ids }, status: { in: OWED }, type: { not: 'credit_note' }, dueDate: { lt: now } },
          select: { userId: true, status: true, type: true, total: true, amountPaid: true, creditApplied: true, currency: true },
        }),
      ])
    : [[], []]
  const lastSignIn = new Map(lastSignIns.map((r) => [r.userId, r._max.createdAt]))
  const overdueCount = new Map<string, number>()
  for (const i of overdueRows) if (balanceOwed(i) > 0) overdueCount.set(i.userId, (overdueCount.get(i.userId) || 0) + 1)

  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    customers: users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      status: u.status || 'active',
      emailVerified: u.emailVerified,
      twoFactorEnabled: u.twoFactorEnabled,
      createdAt: u.createdAt.toISOString(),
      lastSignInAt: lastSignIn.get(u.id)?.toISOString() ?? null,
      plans: u.subscriptions.map((s) => ({ subscriptionId: s.id, name: s.plan?.name ?? 'Plan', status: s.status })),
      websites: u._count.projects,
      domains: u._count.domains,
      mrr: mrrByCurrency(u.subscriptions),
      overdueInvoices: overdueCount.get(u.id) || 0,
    })),
  }
}

/** Plans for the list filter (all plans, active first). */
export async function planOptions() {
  return db.plan.findMany({
    select: { id: true, name: true, planType: true, active: true },
    orderBy: [{ active: 'desc' }, { name: 'asc' }],
  })
}

/**
 * Everything about one customer for the Customer 360 page. Bounded: each list
 * is capped, newest first. Returns null when the user does not exist.
 */
export async function customer360(id: string, now = new Date()) {
  const user = await db.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      status: true,
      statusReason: true,
      statusChangedAt: true,
      emailVerified: true,
      twoFactorEnabled: true,
      createdAt: true,
      updatedAt: true,
      creditBalance: true,
      creditCurrency: true,
      taxExempt: true,
      taxCountry: true,
    },
  })
  if (!user) return null

  const [
    subscriptions,
    invoices,
    payments,
    creditHistory,
    projects,
    domains,
    emailServices,
    tickets,
    sessions,
    lastSignIn,
    auditFor,
    auditBy,
    notes,
  ] = await Promise.all([
    db.subscription.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { plan: { select: { id: true, name: true, price: true, billingCycle: true, currency: true, planType: true } } },
    }),
    db.invoice.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true, number: true, status: true, type: true, total: true, amountPaid: true, amountRefunded: true,
        creditApplied: true, currency: true, dueDate: true, paidAt: true, createdAt: true, notes: true,
      },
    }),
    db.payment.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, amount: true, currency: true, status: true, method: true, transactionId: true, createdAt: true },
    }),
    getCreditHistory(id, 100),
    db.project.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true, name: true, status: true, subdomain: true, customDomain: true, environment: true,
        framework: true, stack: true, deploymentMethod: true, createdAt: true, lastDeployedAt: true,
        websiteDomains: { select: { domain: true, isPrimary: true, verified: true } },
        server: { select: { name: true } },
        monitors: { select: { lastStatus: true, uptimePct: true, enabled: true }, take: 1 },
      },
    }),
    db.domain.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, name: true, status: true, registrar: true, provider: true, expiresAt: true, autoRenew: true, emailHosted: true, createdAt: true },
    }),
    db.emailService.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true, domain: true, status: true, mailboxLimit: true, extraMailboxes: true, totalStorageGB: true,
        suspendedAt: true, lastError: true, createdAt: true, plan: { select: { name: true } },
      },
    }),
    db.supportTicket.findMany({
      where: { userId: id },
      orderBy: { lastMessageAt: 'desc' },
      take: 50,
      select: { id: true, reference: true, subject: true, status: true, priority: true, lastReplyBy: true, lastMessageAt: true, createdAt: true },
    }),
    db.session.findMany({
      where: { userId: id, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { lastSeenAt: 'desc' },
      take: 50,
      select: { id: true, createdAt: true, lastSeenAt: true, expiresAt: true, ipAddress: true, userAgent: true, impersonatedBy: true },
    }),
    db.session.findFirst({
      where: { userId: id, impersonatedBy: null },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    db.auditLog.findMany({
      where: { resourceId: id, NOT: { userId: id } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, action: true, resource: true, resourceId: true, status: true, metadata: true, createdAt: true, userId: true, user: { select: { email: true } } },
    }),
    db.auditLog.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, action: true, resource: true, resourceId: true, status: true, metadata: true, createdAt: true, userId: true, user: { select: { email: true } } },
    }),
    listAdminNotes(id),
  ])

  // Mailbox counts per hosted mail domain (mailboxes hang off Domain rows).
  const mailDomains = emailServices.map((e) => e.domain)
  const mailboxCounts = mailDomains.length
    ? await db.emailMailbox.groupBy({
        by: ['domainId'],
        where: { domain: { name: { in: mailDomains } } },
        _count: { _all: true },
      })
    : []
  const domainIdByName = mailDomains.length
    ? new Map((await db.domain.findMany({ where: { name: { in: mailDomains } }, select: { id: true, name: true } })).map((d) => [d.name, d.id]))
    : new Map<string, string>()
  const mailboxesByDomainId = new Map(mailboxCounts.map((m) => [m.domainId, m._count._all]))

  // Active sessions: name the operator behind a support-access session.
  const impersonatorIds = [...new Set(sessions.map((s) => s.impersonatedBy).filter((v): v is string => !!v))]
  const impersonators = impersonatorIds.length
    ? new Map((await db.user.findMany({ where: { id: { in: impersonatorIds } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]))
    : new Map<string, string>()

  const audit = [...auditFor.map((a) => ({ ...a, direction: 'on' as const })), ...auditBy.map((a) => ({ ...a, direction: 'by' as const }))]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 80)

  const owedByCurrency = new Map<string, number>()
  let overdueInvoices = 0
  for (const i of invoices) {
    const owed = balanceOwed(i)
    if (owed <= 0) continue
    owedByCurrency.set(cur(i.currency), round2((owedByCurrency.get(cur(i.currency)) || 0) + owed))
    if (i.status === 'overdue' || (i.dueDate && i.dueDate.getTime() < now.getTime())) overdueInvoices++
  }

  return {
    customer: {
      ...user,
      status: user.status || 'active',
      lastSignInAt: lastSignIn?.createdAt ?? null,
    },
    summary: {
      mrr: mrrByCurrency(subscriptions),
      outstanding: [...owedByCurrency.entries()].map(([currency, amount]) => ({ currency, amount })),
      overdueInvoices,
      liveSubscriptions: subscriptions.filter((s) => LIVE_SUB.includes(s.status)).length,
      websites: projects.filter((p) => p.environment === 'production').length,
      domains: domains.length,
      openTickets: tickets.filter((t) => t.status === 'open' || t.status === 'waiting_customer').length,
      activeSessions: sessions.length,
    },
    subscriptions: subscriptions.map((s) => ({
      id: s.id,
      status: s.status,
      plan: s.plan ? { id: s.plan.id, name: s.plan.name, price: s.plan.price, billingCycle: s.plan.billingCycle, currency: cur(s.plan.currency), planType: s.plan.planType } : null,
      currentPeriodStart: s.currentPeriodStart,
      currentPeriodEnd: s.currentPeriodEnd,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      autoRenew: s.autoRenew,
      createdAt: s.createdAt,
      managedByStripe: isStripeManaged(s.stripeSubId),
      planChangeBlockedReason: planChangeBlocker(s, now),
      daysLeft: Math.ceil((s.currentPeriodEnd.getTime() - now.getTime()) / 86_400_000),
      expired: s.currentPeriodEnd.getTime() <= now.getTime(),
      cancellationReason: s.cancellationReason,
    })),
    invoices: invoices.map((i) => ({
      ...i,
      currency: cur(i.currency),
      balanceDue: balanceOwed(i),
      overdue: balanceOwed(i) > 0 && (i.status === 'overdue' || (!!i.dueDate && i.dueDate.getTime() < now.getTime())),
    })),
    payments: payments.map((p) => ({ ...p, currency: cur(p.currency) })),
    credit: {
      balance: round2(user.creditBalance || 0),
      currency: cur(user.creditCurrency),
      history: creditHistory,
    },
    websites: projects.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      // The real public domain, or null (never the internal subdomain key).
      address: siteHostname(p),
      environment: p.environment,
      framework: p.framework,
      type: siteTypeLabel(p),
      server: p.server?.name ?? null,
      monitor: p.monitors[0] ? { status: p.monitors[0].lastStatus, uptimePct: p.monitors[0].uptimePct, enabled: p.monitors[0].enabled } : null,
      createdAt: p.createdAt,
      lastDeployedAt: p.lastDeployedAt,
    })),
    domains,
    email: emailServices.map((e) => {
      const domainId = domainIdByName.get(e.domain)
      return {
        id: e.id,
        domain: e.domain,
        status: e.status,
        plan: e.plan?.name ?? null,
        mailboxLimit: e.mailboxLimit + e.extraMailboxes,
        mailboxes: domainId ? mailboxesByDomainId.get(domainId) ?? 0 : 0,
        storageGB: e.totalStorageGB,
        suspendedAt: e.suspendedAt,
        lastError: e.lastError,
        createdAt: e.createdAt,
      }
    }),
    tickets,
    sessions: sessions.map((s) => ({
      ...s,
      impersonatedBy: s.impersonatedBy ? impersonators.get(s.impersonatedBy) ?? 'an operator' : null,
    })),
    audit: audit.map((a) => ({
      id: a.id,
      action: a.action,
      resource: a.resource,
      resourceId: a.resourceId,
      status: a.status,
      direction: a.direction,
      actor: a.user?.email ?? null,
      at: a.createdAt,
      metadata: safeMeta(a.metadata),
    })),
    notes,
  }
}

/** Audit metadata, parsed and trimmed for display (never the raw blob). */
function safeMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>).slice(0, 12)) {
      if (/password|secret|token|key/i.test(k)) continue
      out[k] = typeof v === 'string' ? v.slice(0, 200) : v
    }
    return out
  } catch {
    return null
  }
}

// ── Admin notes ─────────────────────────────────────────────────────────

export const NOTE_MAX_LENGTH = 2000

export async function listAdminNotes(userId: string) {
  const rows = await db.adminNote.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: { id: true, body: true, createdAt: true, authorId: true, author: { select: { name: true, email: true } } },
  })
  return rows.map((n) => ({
    id: n.id,
    body: n.body,
    createdAt: n.createdAt,
    author: n.author ? { id: n.authorId, name: n.author.name, email: n.author.email } : null,
  }))
}

/** Validates a note body; returns the trimmed text or an error message. */
export function validateNoteBody(body: unknown): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof body !== 'string' || !body.trim()) return { ok: false, error: 'Write the note first.' }
  const text = body.trim()
  if (text.length > NOTE_MAX_LENGTH) return { ok: false, error: `Notes are limited to ${NOTE_MAX_LENGTH} characters.` }
  return { ok: true, text }
}
