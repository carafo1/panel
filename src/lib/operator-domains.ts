/**
 * Operator console: every customer's domains, and the detail aggregate behind
 * the domain page. Read-only, database only (no registrar or DNS calls): the
 * actions live in lib/operator-domain-actions.ts.
 *
 * "Registrar-managed" means the registration sits in our registrar account
 * (lib/domain-ownership: provider + the registrar's id). Everything else is
 * external: registered elsewhere and connected to the panel.
 */
import type { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { isRegistrarManaged } from '@/lib/domain-ownership'
import { verificationRecord } from '@/lib/domain-verification'
import { NS1_HOSTNAME, NS2_HOSTNAME } from '@/lib/brand-config'
import { safeAuditMeta } from '@/lib/operator-websites'

const DAY = 86_400_000

export const DOMAIN_STATUS_FILTERS = [
  'active', 'verified', 'pending_verification', 'pending', 'expired', 'transferring', 'suspended', 'deleted',
] as const
export type DomainSort = 'created_desc' | 'expiry_asc' | 'name_asc' | 'owner_asc'
export const DOMAIN_SORTS: DomainSort[] = ['created_desc', 'expiry_asc', 'name_asc', 'owner_asc']

export interface DomainListQuery {
  q?: string
  /** registrar = in our registrar account; external = registered elsewhere */
  kind?: 'registrar' | 'external'
  status?: string
  /** expires within 30 days (and has not expired yet) */
  expiring?: boolean
  autoRenew?: 'on' | 'off'
  hasWebsite?: 'yes' | 'no'
  hasEmail?: 'yes' | 'no'
  ownerId?: string
  sort?: DomainSort
  page?: number
  pageSize?: number
  now?: Date
}

const OURS = [NS1_HOSTNAME, NS2_HOSTNAME].map((n) => n.toLowerCase().replace(/\.+$/, ''))

export function parseNameservers(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

/** True when every listed nameserver is ours (and there is at least one). */
export function usesOurNameservers(ns: string[]): boolean {
  return ns.length > 0 && ns.every((n) => OURS.includes(n.toLowerCase().replace(/\.+$/, '')))
}

const MANAGED: Prisma.DomainWhereInput = { provider: 'dynadot', AND: [{ externalId: { not: null } }, { NOT: { externalId: '' } }] }

function orderBy(sort: DomainSort | undefined): Prisma.DomainOrderByWithRelationInput[] {
  switch (sort) {
    case 'expiry_asc':
      return [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }]
    case 'name_asc':
      return [{ name: 'asc' }]
    case 'owner_asc':
      return [{ user: { email: 'asc' } }, { name: 'asc' }]
    default:
      return [{ createdAt: 'desc' }]
  }
}

export async function domainWhere(query: DomainListQuery): Promise<Prisma.DomainWhereInput> {
  const now = query.now ?? new Date()
  const and: Prisma.DomainWhereInput[] = []
  const q = (query.q || '').trim().toLowerCase().slice(0, 100)
  if (q) and.push({ OR: [{ name: { contains: q } }, { user: { email: { contains: q } } }] })

  if (query.kind === 'registrar') and.push(MANAGED)
  else if (query.kind === 'external') and.push({ NOT: MANAGED })

  const status = query.status && (DOMAIN_STATUS_FILTERS as readonly string[]).includes(query.status) ? query.status : null
  if (status === 'verified') and.push({ verification: { verified: true }, status: { not: 'deleted' } })
  else if (status) and.push({ status })
  else and.push({ status: { not: 'deleted' } }) // removed rows only when asked for

  if (query.expiring) and.push({ expiresAt: { gt: now, lte: new Date(now.getTime() + 30 * DAY) } })
  if (query.autoRenew) and.push({ autoRenew: query.autoRenew === 'on' })
  if (query.hasEmail) and.push({ emailHosted: query.hasEmail === 'yes' })
  if (query.ownerId) and.push({ userId: query.ownerId })

  if (query.hasWebsite) {
    // A domain is "on a website" when linked to the project, or when one of
    // the customer's sites serves it as a WebsiteDomain.
    const served = (await db.websiteDomain.findMany({ select: { domain: true } })).map((w) => w.domain)
    const linked: Prisma.DomainWhereInput = { OR: [{ projectId: { not: null } }, { name: { in: served } }] }
    and.push(query.hasWebsite === 'yes' ? linked : { NOT: linked })
  }
  return { AND: and }
}

export async function listOperatorDomains(query: DomainListQuery) {
  const now = query.now ?? new Date()
  const pageSize = Math.min(Math.max(query.pageSize || 25, 1), 100)
  const page = Math.max(query.page || 1, 1)
  const where = await domainWhere(query)

  const [total, rows] = await Promise.all([
    db.domain.count({ where }),
    db.domain.findMany({
      where,
      orderBy: orderBy(query.sort),
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true, name: true, status: true, provider: true, registrar: true, externalId: true, expiresAt: true, autoRenew: true,
        nameservers: true, emailHosted: true, createdAt: true,
        user: { select: { id: true, name: true, email: true } },
        project: { select: { id: true, name: true, status: true, sslCertStatus: true } },
        verification: { select: { verified: true, verifiedAt: true } },
      },
    }),
  ])

  const names = rows.map((r) => r.name)
  const [siteDomains, mail] = names.length
    ? await Promise.all([
        db.websiteDomain.findMany({
          where: { domain: { in: names } },
          select: { domain: true, sslStatus: true, verified: true, project: { select: { id: true, name: true, status: true } } },
        }),
        db.emailService.findMany({ where: { domain: { in: names } }, select: { domain: true, status: true } }),
      ])
    : [[], []]
  const siteByName = new Map(siteDomains.map((s) => [s.domain, s]))
  const mailByName = new Map(mail.map((m) => [m.domain, m]))

  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    domains: rows.map((d) => {
      const managed = isRegistrarManaged(d)
      const ns = parseNameservers(d.nameservers)
      const served = siteByName.get(d.name)
      const website = d.project ?? served?.project ?? null
      const daysLeft = d.expiresAt ? Math.ceil((d.expiresAt.getTime() - now.getTime()) / DAY) : null
      return {
        id: d.id,
        name: d.name,
        status: d.status,
        managed,
        owner: d.user,
        verified: managed || Boolean(d.verification?.verified),
        // Active, external, never challenged: connected before claims had to
        // be proven. The claim sweep backfills or downgrades these.
        legacy: !managed && !d.verification && d.status === 'active',
        nameservers: ns,
        ourNameservers: usesOurNameservers(ns),
        ssl: served ? served.sslStatus : d.project ? d.project.sslCertStatus : null,
        expiresAt: d.expiresAt,
        daysLeft,
        autoRenew: d.autoRenew,
        website: website ? { id: website.id, name: website.name, status: website.status } : null,
        email: d.emailHosted || mailByName.has(d.name) ? { status: mailByName.get(d.name)?.status ?? 'active' } : null,
        createdAt: d.createdAt,
      }
    }),
  }
}

/**
 * Everything about one domain for the operator's domain page. Never returns
 * the EPP auth code or contact details. Null when the domain does not exist.
 */
export async function domainDetail(id: string, now = new Date()) {
  const d = await db.domain.findUnique({
    where: { id },
    select: {
      id: true, name: true, status: true, provider: true, registrar: true, externalId: true, registeredAt: true, expiresAt: true,
      autoRenew: true, whoisPrivacy: true, locked: true, nameservers: true, transferStatus: true, premium: true, emailHosted: true,
      createdAt: true, updatedAt: true, userId: true,
      user: { select: { id: true, name: true, email: true, status: true } },
      project: { select: { id: true, name: true, status: true, sslCertStatus: true, sslCertExpiry: true } },
      verification: { select: { verified: true, verifiedAt: true, createdAt: true, verificationCode: true } },
      dnsRecords: {
        orderBy: [{ type: 'asc' }, { name: 'asc' }],
        take: 300,
        select: { id: true, type: true, name: true, value: true, ttl: true, priority: true, proxied: true },
      },
      orders: {
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, type: true, status: true, duration: true, totalAmount: true, currency: true, createdAt: true, registrarConfirmedAt: true },
      },
      invoices: {
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, number: true, status: true, total: true, amountPaid: true, currency: true, dueDate: true, paidAt: true, createdAt: true },
      },
      logs: {
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { id: true, action: true, status: true, message: true, createdAt: true, user: { select: { email: true } } },
      },
    },
  })
  if (!d) return null

  const [siteDomains, mail, audit] = await Promise.all([
    db.websiteDomain.findMany({
      where: { domain: d.name },
      select: {
        id: true, domain: true, isPrimary: true, verified: true, sslStatus: true, connectionMethod: true,
        project: { select: { id: true, name: true, status: true } },
      },
    }),
    db.emailService.findFirst({ where: { domain: d.name }, select: { id: true, status: true, createdAt: true, suspendedAt: true } }),
    db.auditLog.findMany({
      where: { resource: 'domain', resourceId: id },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: { id: true, action: true, status: true, metadata: true, createdAt: true, user: { select: { email: true } } },
    }),
  ])

  const managed = isRegistrarManaged(d)
  const ns = parseNameservers(d.nameservers)
  const challenge = verificationRecord(d.userId, d.name)
  const lastReminder = d.logs.find((l) => l.action === 'expiry_reminder' || l.action === 'expiry_reminder_manual') ?? null
  const { verification, logs, userId: _owner, ...rest } = d
  void _owner

  return {
    domain: {
      ...rest,
      managed,
      nameservers: ns,
      ourNameservers: usesOurNameservers(ns),
      daysLeft: d.expiresAt ? Math.ceil((d.expiresAt.getTime() - now.getTime()) / DAY) : null,
    },
    verification: {
      // A registrar-managed domain is proven by the registration itself.
      required: !managed,
      verified: managed || Boolean(verification?.verified && d.status === 'active'),
      legacy: !managed && !verification && d.status === 'active',
      verifiedAt: verification?.verifiedAt ?? null,
      pendingSince: verification && !verification.verified ? verification.createdAt : null,
      challenge: managed ? null : { type: challenge.type, host: challenge.host, name: challenge.name, value: challenge.value },
    },
    websites: siteDomains,
    email: mail,
    lastReminder: lastReminder ? { at: lastReminder.createdAt, message: lastReminder.message } : null,
    logs: logs.map((l) => ({ id: l.id, action: l.action, status: l.status, message: l.message, at: l.createdAt, actor: l.user?.email ?? null })),
    audit: audit.map((a) => ({ id: a.id, action: a.action, status: a.status, actor: a.user?.email ?? null, at: a.createdAt, metadata: safeAuditMeta(a.metadata) })),
  }
}
