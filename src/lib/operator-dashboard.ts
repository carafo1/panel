/**
 * Operator dashboard: what needs attention right now, then the business
 * figures, then recent activity. Every number here is read from the database
 * (or the backup status files); nothing is estimated or decorative.
 *
 * Built for GET /api/admin/dashboard, which caches the result for up to 60 s.
 * Each alert carries a `target` naming where in the console it is acted on,
 * so the UI can link straight to it.
 */
import { db } from '@/lib/db'
import { moneyForCurrency, currenciesIn, balanceOwed, cur } from '@/lib/revenue'
import { findDuplicateSubscriptions } from '@/lib/subscription-rules'
import { readOffsiteStatus, type OffsiteStatus } from '@/lib/offsite-status'
import { OPERATOR_ROLES } from '@/lib/roles'
import { offsiteHealth } from '@/lib/offsite-backups'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/** A server's health check older than this is treated as missing. */
export const SERVER_HEALTH_STALE_MS = HOUR
/** Disk use at or above this fraction is flagged. */
export const SERVER_DISK_ALERT = 0.85
/** Domains expiring within this many days are listed. */
export const DOMAIN_EXPIRY_DAYS = 30

/** Where an alert is acted on in the operator console. */
export interface ConsoleTarget {
  section: string
  sub?: string
  customerId?: string
  customerTab?: string
}

export interface AlertItem {
  id: string
  label: string
  detail?: string
  at?: string | null
  target: ConsoleTarget
}

export interface DashboardAlert {
  key:
    | 'websites_down'
    | 'failed_backups'
    | 'overdue_invoices'
    | 'pending_payments'
    | 'unanswered_tickets'
    | 'server_health'
    | 'offsite_backup'
    | 'offsite_uploads'
    | 'expiring_domains'
    | 'duplicate_subscriptions'
  severity: 'critical' | 'warning'
  title: string
  count: number
  summary: string
  target: ConsoleTarget
  items: AlertItem[]
}

export interface OperatorDashboard {
  generatedAt: string
  alerts: DashboardAlert[]
  kpis: {
    money: Array<{ currency: string; revenueThisMonth: number; mrr: number; outstanding: number }>
    customers: { total: number; new30d: number }
    activeSubscriptions: number
    websites: { running: number; total: number }
  }
  activity: {
    audit: Array<{ id: string; action: string; resource: string; resourceId: string | null; status: string; actor: string | null; actorId: string | null; at: string }>
    signups: Array<{ id: string; name: string; email: string; at: string; emailVerified: boolean }>
    payments: Array<{ id: string; amount: number; currency: string; gateway: string; invoiceNumber: string | null; userId: string; email: string | null; at: string }>
  }
}

const ITEMS = 8
const OWED = ['unpaid', 'pending', 'partially_paid', 'overdue']

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

export async function buildOperatorDashboard(opts: { backupDir: string; now?: Date }): Promise<OperatorDashboard> {
  const now = opts.now ?? new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const dayAgo = new Date(now.getTime() - DAY)
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY)
  const expiryCutoff = new Date(now.getTime() + DOMAIN_EXPIRY_DAYS * DAY)
  const customerWhere = { role: { notIn: [...OPERATOR_ROLES] } }

  const [
    downMonitors,
    errorProjects,
    failedBackups,
    owedInvoices,
    pendingPayments,
    unanswered,
    unansweredCount,
    servers,
    expiringDomains,
    customersTotal,
    customersNew,
    activeSubs,
    occupyingSubs,
    websitesTotal,
    websitesRunning,
    monthTransactions,
    refunds,
    auditRows,
    signups,
    recentTx,
  ] = await Promise.all([
    db.uptimeMonitor.findMany({
      where: { enabled: true, lastStatus: 'down' },
      select: { id: true, url: true, lastCheckedAt: true, project: { select: { id: true, name: true, userId: true } } },
      orderBy: { lastCheckedAt: 'desc' },
      take: 50,
    }),
    db.project.findMany({
      where: { status: 'error' },
      select: { id: true, name: true, userId: true, updatedAt: true, subdomain: true },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    }),
    db.websiteBackup.findMany({
      where: { status: 'failed', createdAt: { gte: dayAgo } },
      select: { id: true, createdAt: true, note: true, project: { select: { id: true, name: true, userId: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
    db.invoice.findMany({
      where: { status: { in: OWED }, type: { not: 'credit_note' } },
      select: {
        id: true, number: true, userId: true, status: true, type: true, total: true, amountPaid: true,
        creditApplied: true, currency: true, dueDate: true, user: { select: { email: true } },
      },
      orderBy: { dueDate: 'asc' },
      take: 2000,
    }),
    db.payment.findMany({
      where: { status: 'pending', method: { not: 'stripe' } },
      select: { id: true, amount: true, currency: true, method: true, createdAt: true, userId: true, user: { select: { email: true } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    }),
    db.supportTicket.findMany({
      where: { status: 'open', lastReplyBy: 'customer' },
      select: { id: true, reference: true, subject: true, lastMessageAt: true, userId: true, user: { select: { email: true } } },
      orderBy: { lastMessageAt: 'asc' },
      take: ITEMS,
    }),
    db.supportTicket.count({ where: { status: 'open', lastReplyBy: 'customer' } }),
    db.server.findMany({
      select: { id: true, name: true, status: true, healthStatus: true, lastHealthCheckAt: true, usedStorageGB: true, storageGB: true },
    }),
    db.domain.findMany({
      where: { expiresAt: { lte: expiryCutoff }, status: { notIn: ['deleted', 'transferring'] } },
      select: { id: true, name: true, userId: true, expiresAt: true, autoRenew: true, status: true },
      orderBy: { expiresAt: 'asc' },
      take: 50,
    }),
    db.user.count({ where: customerWhere }),
    db.user.count({ where: { ...customerWhere, createdAt: { gte: thirtyDaysAgo } } }),
    db.subscription.count({ where: { status: { in: ['active', 'trialing'] } } }),
    db.subscription.findMany({
      where: { status: { in: ['active', 'trialing'] } },
      select: { status: true, plan: { select: { price: true, billingCycle: true, currency: true } } },
    }),
    db.project.count({ where: { environment: 'production' } }),
    db.project.count({ where: { environment: 'production', status: 'running' } }),
    db.transaction.findMany({
      where: { status: 'completed', createdAt: { gte: monthStart } },
      select: { amount: true, currency: true, status: true, gateway: true, createdAt: true },
    }),
    db.refund.findMany({
      where: { createdAt: { gte: monthStart } },
      select: { amount: true, currency: true, status: true, createdAt: true },
    }),
    db.auditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 15,
      select: { id: true, action: true, resource: true, resourceId: true, status: true, createdAt: true, userId: true, user: { select: { email: true } } },
    }),
    db.user.findMany({
      where: customerWhere,
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { id: true, name: true, email: true, createdAt: true, emailVerified: true },
    }),
    db.transaction.findMany({
      where: { status: 'completed', gateway: { notIn: ['credit', 'balance', 'wallet'] } },
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { id: true, amount: true, currency: true, gateway: true, createdAt: true, userId: true, invoice: { select: { number: true, user: { select: { email: true } } } } },
    }),
  ])

  const alerts: DashboardAlert[] = []

  // ── Websites down ──────────────────────────────────────────────────────
  const downById = new Map<string, AlertItem>()
  for (const m of downMonitors) {
    if (!m.project) continue
    downById.set(m.project.id, {
      id: m.project.id,
      label: m.project.name,
      detail: `Monitor reports down: ${m.url}`,
      at: iso(m.lastCheckedAt),
      target: { section: 'customers', customerId: m.project.userId, customerTab: 'websites' },
    })
  }
  for (const p of errorProjects) {
    if (downById.has(p.id)) continue
    downById.set(p.id, {
      id: p.id,
      label: p.name,
      detail: `Site status is "error" (${p.subdomain})`,
      at: iso(p.updatedAt),
      target: { section: 'customers', customerId: p.userId, customerTab: 'websites' },
    })
  }
  if (downById.size) {
    const items = [...downById.values()]
    alerts.push({
      key: 'websites_down',
      severity: 'critical',
      title: 'Websites down',
      count: items.length,
      summary: `${plural(items.length, 'website')} failing a monitor or in an error state.`,
      target: { section: 'websites' },
      items: items.slice(0, ITEMS),
    })
  }

  // ── Failed backups (24 h) ──────────────────────────────────────────────
  if (failedBackups.length) {
    alerts.push({
      key: 'failed_backups',
      severity: 'critical',
      title: 'Failed backups (last 24 h)',
      count: failedBackups.length,
      summary: `${plural(failedBackups.length, 'website backup')} failed in the last 24 hours.`,
      target: { section: 'infrastructure', sub: 'backups' },
      items: failedBackups.slice(0, ITEMS).map((b) => ({
        id: b.id,
        label: b.project?.name ?? 'Website',
        detail: b.note || 'Backup failed',
        at: iso(b.createdAt),
        target: b.project
          ? { section: 'customers', customerId: b.project.userId, customerTab: 'websites' }
          : { section: 'infrastructure', sub: 'backups' },
      })),
    })
  }

  // ── Overdue invoices ───────────────────────────────────────────────────
  const overdue = owedInvoices.filter(
    (i) => balanceOwed(i) > 0 && (i.status === 'overdue' || (i.dueDate && i.dueDate.getTime() < now.getTime()))
  )
  if (overdue.length) {
    const byCurrency = new Map<string, number>()
    for (const i of overdue) byCurrency.set(cur(i.currency), (byCurrency.get(cur(i.currency)) || 0) + balanceOwed(i))
    const owedText = [...byCurrency.entries()].map(([c, v]) => `${c} ${v.toFixed(2)}`).join(', ')
    alerts.push({
      key: 'overdue_invoices',
      severity: 'warning',
      title: 'Overdue invoices',
      count: overdue.length,
      summary: `${plural(overdue.length, 'invoice')} past due — ${owedText} owed.`,
      target: { section: 'billing', sub: 'invoices' },
      items: overdue.slice(0, ITEMS).map((i) => ({
        id: i.id,
        label: `${i.number} · ${cur(i.currency)} ${balanceOwed(i).toFixed(2)}`,
        detail: i.user?.email ?? undefined,
        at: iso(i.dueDate),
        target: { section: 'customers', customerId: i.userId, customerTab: 'invoices' },
      })),
    })
  }

  // ── Manual payments waiting for confirmation ───────────────────────────
  if (pendingPayments.length) {
    alerts.push({
      key: 'pending_payments',
      severity: 'warning',
      title: 'Payments to confirm',
      count: pendingPayments.length,
      summary: `${plural(pendingPayments.length, 'offline payment')} waiting for you to confirm the money arrived.`,
      target: { section: 'billing', sub: 'payments' },
      items: pendingPayments.slice(0, ITEMS).map((p) => ({
        id: p.id,
        label: `${cur(p.currency)} ${p.amount.toFixed(2)} via ${p.method}`,
        detail: p.user?.email ?? undefined,
        at: iso(p.createdAt),
        target: { section: 'billing', sub: 'payments' },
      })),
    })
  }

  // ── Tickets waiting on staff ───────────────────────────────────────────
  if (unansweredCount) {
    alerts.push({
      key: 'unanswered_tickets',
      severity: 'warning',
      title: 'Unanswered tickets',
      count: unansweredCount,
      summary: `${plural(unansweredCount, 'ticket')} where the customer is waiting for a reply.`,
      target: { section: 'support', sub: 'tickets' },
      items: unanswered.map((t) => ({
        id: t.id,
        label: `${t.reference} · ${t.subject}`,
        detail: t.user?.email ?? undefined,
        at: iso(t.lastMessageAt),
        target: { section: 'support', sub: 'tickets' },
      })),
    })
  }

  // ── Server health ──────────────────────────────────────────────────────
  const serverItems: AlertItem[] = []
  for (const s of servers) {
    if (s.status === 'offline' && s.healthStatus === 'unknown') continue // decommissioned / not set up
    const problems: string[] = []
    const checkedAt = s.lastHealthCheckAt?.getTime() ?? 0
    if (!checkedAt) problems.push('never health-checked')
    else if (now.getTime() - checkedAt > SERVER_HEALTH_STALE_MS) {
      problems.push(`last health check ${Math.floor((now.getTime() - checkedAt) / HOUR)} h ago`)
    }
    if (s.healthStatus === 'down' || s.healthStatus === 'degraded') problems.push(`health ${s.healthStatus}`)
    const disk = s.storageGB > 0 ? s.usedStorageGB / s.storageGB : 0
    if (disk >= SERVER_DISK_ALERT) problems.push(`disk ${Math.round(disk * 100)} % full`)
    if (problems.length) {
      serverItems.push({
        id: s.id,
        label: s.name,
        detail: problems.join(' · '),
        at: iso(s.lastHealthCheckAt),
        target: { section: 'infrastructure', sub: 'servers' },
      })
    }
  }
  if (serverItems.length) {
    const critical = serverItems.some((i) => /down|disk/.test(i.detail || ''))
    alerts.push({
      key: 'server_health',
      severity: critical ? 'critical' : 'warning',
      title: 'Server health',
      count: serverItems.length,
      summary: `${plural(serverItems.length, 'server')} with a stale health check, a problem, or a nearly full disk.`,
      target: { section: 'infrastructure', sub: 'servers' },
      items: serverItems.slice(0, ITEMS),
    })
  }

  // ── Off-site backup ────────────────────────────────────────────────────
  const offsite: OffsiteStatus = await readOffsiteStatus(opts.backupDir, now.getTime()).catch(() => ({
    state: 'unknown',
    detail: 'The off-site backup status could not be read.',
  }))
  if (offsite.state !== 'ok') {
    alerts.push({
      key: 'offsite_backup',
      severity: offsite.state === 'failed' || offsite.state === 'stale' || offsite.state === 'error' ? 'critical' : 'warning',
      title: 'Off-site backup',
      count: 1,
      summary:
        offsite.state === 'not_configured' || offsite.state === 'disabled'
          ? 'Backups exist only on this server — losing it loses them too.'
          : offsite.detail,
      target: { section: 'infrastructure', sub: 'backups' },
      items: [
        {
          id: 'offsite',
          label: `State: ${offsite.state.replace(/_/g, ' ')}`,
          detail: offsite.detail,
          at: offsite.at ?? null,
          target: { section: 'infrastructure', sub: 'backups' },
        },
      ],
    })
  }

  // ── Bunny copies of every backup (lib/offsite-backups) ─────────────────
  // BACKUP_ENCRYPTION=off is the owner's choice: readiness is then ok, so
  // keyProblem is null and no key alert is raised (informational only).
  const bunny = await offsiteHealth(now).catch(() => null)
  if (bunny && (bunny.keyProblem || bunny.failedUploads > 0 || bunny.systemLate || (!bunny.configured && process.env.NODE_ENV === 'production'))) {
    const target = { section: 'infrastructure', sub: 'backups' }
    const items: AlertItem[] = []
    if (!bunny.configured) items.push({ id: 'bunny-config', label: 'Bunny Storage is not configured', detail: 'BUNNY_STORAGE_ZONE / BUNNY_STORAGE_KEY are not set: no backup is copied off-site.', target })
    if (bunny.keyProblem) items.push({ id: 'bunny-key', label: 'Backup encryption key problem', detail: bunny.keyProblem, target })
    if (bunny.systemLate && bunny.newestSystem) {
      items.push({ id: 'bunny-system', label: `${bunny.newestSystem.name} is not off-site`, detail: 'The newest system backup was not uploaded within 2 hours.', at: bunny.newestSystem.at, target })
    }
    for (const f of bunny.failedSamples) items.push({ id: f.id, label: f.label, detail: f.detail, at: f.at, target })
    alerts.push({
      key: 'offsite_uploads',
      severity: bunny.keyProblem || bunny.systemLate || !bunny.configured ? 'critical' : 'warning',
      title: 'Backups not reaching Bunny',
      count: Math.max(1, bunny.failedUploads + (bunny.keyProblem ? 1 : 0) + (bunny.systemLate ? 1 : 0)),
      summary: [
        !bunny.configured ? 'Off-site storage is not configured.' : null,
        bunny.keyProblem,
        bunny.systemLate ? 'The newest system backup is not off-site after 2 hours.' : null,
        bunny.failedUploads ? `${plural(bunny.failedUploads, 'upload')} failed (retried automatically).` : null,
      ]
        .filter(Boolean)
        .join(' '),
      target,
      items: items.slice(0, ITEMS),
    })
  }

  // ── Domains expiring ───────────────────────────────────────────────────
  if (expiringDomains.length) {
    const expired = expiringDomains.filter((d) => d.expiresAt && d.expiresAt.getTime() < now.getTime()).length
    alerts.push({
      key: 'expiring_domains',
      severity: expired ? 'critical' : 'warning',
      title: `Domains expiring ≤ ${DOMAIN_EXPIRY_DAYS} days`,
      count: expiringDomains.length,
      summary:
        `${plural(expiringDomains.length, 'domain')} expire within ${DOMAIN_EXPIRY_DAYS} days` +
        (expired ? ` (${expired} already expired).` : '.'),
      target: { section: 'domains' },
      items: expiringDomains.slice(0, ITEMS).map((d) => {
        const days = d.expiresAt ? Math.ceil((d.expiresAt.getTime() - now.getTime()) / DAY) : 0
        return {
          id: d.id,
          label: d.name,
          detail: `${days < 0 ? `expired ${-days} d ago` : `${days} d left`} · auto-renew ${d.autoRenew ? 'on' : 'off'}`,
          at: iso(d.expiresAt),
          target: { section: 'customers', customerId: d.userId, customerTab: 'domains' },
        }
      }),
    })
  }

  // ── Duplicate subscriptions ────────────────────────────────────────────
  const duplicates = await findDuplicateSubscriptions().catch(() => [])
  if (duplicates.length) {
    alerts.push({
      key: 'duplicate_subscriptions',
      severity: 'warning',
      title: 'Duplicate subscriptions',
      count: duplicates.length,
      summary: `${plural(duplicates.length, 'customer')} paying twice for the same product.`,
      target: { section: 'billing', sub: 'subscriptions' },
      items: duplicates.slice(0, ITEMS).map((g) => ({
        id: `${g.userId}:${g.slot}`,
        label: g.email ?? g.userId,
        detail: g.subscriptions.map((s) => `${s.plan} (${s.recommendation})`).join(', '),
        target: { section: 'customers', customerId: g.userId, customerTab: 'subscriptions' },
      })),
    })
  }

  alerts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1))

  // ── KPIs, per currency ─────────────────────────────────────────────────
  const subsForMoney = occupyingSubs.map((s) => ({ status: s.status, plan: s.plan }))
  const currencies = currenciesIn([
    monthTransactions,
    owedInvoices,
    occupyingSubs.map((s) => ({ currency: s.plan?.currency })),
  ])
  const money = currencies.map((currency) => {
    const m = moneyForCurrency({
      currency,
      since: monthStart,
      now,
      invoices: owedInvoices,
      transactions: monthTransactions,
      refunds,
      subscriptions: subsForMoney,
    })
    return { currency, revenueThisMonth: m.netRevenuePeriod, mrr: m.mrr, outstanding: m.outstanding }
  })

  return {
    generatedAt: now.toISOString(),
    alerts,
    kpis: {
      money,
      customers: { total: customersTotal, new30d: customersNew },
      activeSubscriptions: activeSubs,
      websites: { running: websitesRunning, total: websitesTotal },
    },
    activity: {
      audit: auditRows.map((a) => ({
        id: a.id,
        action: a.action,
        resource: a.resource,
        resourceId: a.resourceId,
        status: a.status,
        actor: a.user?.email ?? null,
        actorId: a.userId,
        at: a.createdAt.toISOString(),
      })),
      signups: signups.map((u) => ({ id: u.id, name: u.name, email: u.email, at: u.createdAt.toISOString(), emailVerified: u.emailVerified })),
      payments: recentTx.map((t) => ({
        id: t.id,
        amount: t.amount,
        currency: cur(t.currency),
        gateway: t.gateway,
        invoiceNumber: t.invoice?.number ?? null,
        userId: t.userId,
        email: t.invoice?.user?.email ?? null,
        at: t.createdAt.toISOString(),
      })),
    },
  }
}

// ── Cache ────────────────────────────────────────────────────────────────
// The dashboard is the same for every operator, so it is built at most once
// a minute. `refresh` (the Refresh button) rebuilds a copy older than 5 s,
// which keeps it from being usable to hammer the database.
const TTL_MS = 60_000
const MIN_REFRESH_MS = 5_000
let cache: { at: number; data: OperatorDashboard } | null = null
let inflight: Promise<OperatorDashboard> | null = null

export async function getOperatorDashboardCached(opts: { backupDir: string; refresh?: boolean }): Promise<OperatorDashboard> {
  const age = cache ? Date.now() - cache.at : Infinity
  if (cache && age <= TTL_MS && !(opts.refresh && age > MIN_REFRESH_MS)) return cache.data
  // One build at a time: concurrent requests share it.
  inflight ??= buildOperatorDashboard({ backupDir: opts.backupDir }).finally(() => {
    inflight = null
  })
  const data = await inflight
  cache = { at: Date.now(), data }
  return data
}

/** Tests only: forget the cached dashboard. */
export function resetOperatorDashboardCache() {
  cache = null
  inflight = null
}
