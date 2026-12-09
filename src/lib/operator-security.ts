/**
 * Operator console → Security & audit. Read models for the platform audit log
 * explorer, sign-in security, operator sessions, the support-access log and
 * the API key overview, plus the two revocations a super admin can make here
 * (operator sessions, API keys). Database only; no secrets ever leave it:
 * audit metadata is redacted recursively and API keys are shown by prefix.
 *
 * Endpoints: /api/admin/audit, /api/admin/audit/export,
 * /api/admin/security/{sign-ins,sessions,support-sessions,api-keys}.
 */
import type { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { OPERATOR_ROLES, isOperator } from '@/lib/roles'
import { revokeAllSessions, revokeSession } from '@/lib/auth'

const DAY = 86_400_000
export const REASON_MIN = 3
export const REASON_MAX = 500

// ── Redaction ─────────────────────────────────────────────────────────────

/** Keys whose values are never shown, at any depth. */
const SECRET_KEY = /(pass(word|wd|phrase)?|secret([_-]?key)?|token([_-]?hash)?|api[_-]?key|private[_-]?key|authorization|cookie|backup[_-]?codes?|totp|otp|credentials?|signature|^key|^sid)$/i
/** Values that look like credentials whatever their key: JWTs, hashes, bearer strings. */
const SECRET_VALUE = /^(eyJ[\w-]{8,}\.[\w-]{8,}\.|sha256:|Bearer\s|sk_(live|test)_|dh_[a-z0-9]{20,})/i

export const REDACTED = '[redacted]'

/**
 * A copy of audit metadata that is safe to show: secret-looking keys and
 * values replaced, long strings cut, depth and size bounded.
 */
export function redactMeta(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return SECRET_VALUE.test(value) ? REDACTED : value.length > 500 ? `${value.slice(0, 500)}…` : value
  if (typeof value !== 'object') return value
  if (depth >= 4) return '[…]'
  if (Array.isArray(value)) return value.slice(0, 25).map((v) => redactMeta(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : redactMeta(v, depth + 1)
  }
  return out
}

export function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    return { value: v }
  } catch {
    return { value: String(raw).slice(0, 200) }
  }
}

// ── Audit log explorer ────────────────────────────────────────────────────

export interface AuditQuery {
  /** Actor: email (partial) or user id. Matches the row's user and the impersonating admin. */
  actor?: string
  /** Target: a user / project / domain id, or an email (partial) of the target user. */
  target?: string
  /** Action prefix, e.g. "admin." or "user.login". */
  action?: string
  status?: 'success' | 'failure'
  from?: Date
  to?: Date
  /** Only entries made during support access. */
  impersonated?: boolean
  /** Full-text over action, resource id and metadata. */
  q?: string
  page?: number
  pageSize?: number
}

const clean = (s: string | undefined, max = 120) => (s || '').trim().slice(0, max)

async function usersMatching(text: string): Promise<string[]> {
  const rows = await db.user.findMany({
    where: { OR: [{ id: text }, { email: { contains: text.toLowerCase() } }] },
    select: { id: true },
    take: 25,
  })
  return rows.map((r) => r.id)
}

export async function auditWhere(query: AuditQuery): Promise<Prisma.AuditLogWhereInput> {
  const and: Prisma.AuditLogWhereInput[] = []

  const actor = clean(query.actor)
  if (actor) {
    const ids = await usersMatching(actor)
    if (ids.length === 0) and.push({ id: '__none__' })
    else
      and.push({
        OR: [
          { userId: { in: ids } },
          // The admin behind a support-access action is in the metadata.
          ...ids.map((id) => ({ metadata: { contains: `"impersonatedBy":"${id}"` } })),
        ],
      })
  }

  const target = clean(query.target)
  if (target) {
    const ids = target.includes('@') ? await usersMatching(target) : [target]
    if (ids.length === 0) and.push({ id: '__none__' })
    else
      and.push({
        OR: [
          { resourceId: { in: ids } },
          ...ids.map((id) => ({ metadata: { contains: id } })),
        ],
      })
  }

  const action = clean(query.action, 60).replace(/\*+$/, '')
  if (action) and.push({ action: { startsWith: action } })

  if (query.status === 'success') and.push({ status: 'success' })
  else if (query.status === 'failure') and.push({ status: { in: ['failure', 'failed'] } })

  if (query.from && !Number.isNaN(query.from.getTime())) and.push({ createdAt: { gte: query.from } })
  if (query.to && !Number.isNaN(query.to.getTime())) and.push({ createdAt: { lte: query.to } })

  if (query.impersonated) and.push({ metadata: { contains: '"supportAccess":true' } })

  const q = clean(query.q, 100)
  if (q) and.push({ OR: [{ action: { contains: q } }, { resourceId: q }, { metadata: { contains: q } }, { ip: q }] })

  return and.length ? { AND: and } : {}
}

/** Where a row's resource lives in the operator console. */
export function resourceTarget(resource: string, resourceId: string | null): { section: string; customerId?: string; siteId?: string; domainId?: string } | null {
  if (!resourceId) return null
  switch (resource) {
    case 'user':
    case 'customer':
      return { section: 'customers', customerId: resourceId }
    case 'project':
    case 'website':
      return { section: 'websites', siteId: resourceId }
    case 'domain':
      return { section: 'domains', domainId: resourceId }
    default:
      return null
  }
}

const AUDIT_SELECT = {
  id: true, action: true, resource: true, resourceId: true, ip: true, userAgent: true, metadata: true, status: true, createdAt: true,
  user: { select: { id: true, email: true, name: true, role: true } },
} satisfies Prisma.AuditLogSelect

type AuditRowRaw = Prisma.AuditLogGetPayload<{ select: typeof AUDIT_SELECT }>

async function shapeAuditRows(rows: AuditRowRaw[]) {
  const metas = rows.map((r) => parseMeta(r.metadata))
  // Resolve the impersonating admins in one query.
  const adminIds = [...new Set(metas.map((m) => (typeof m.impersonatedBy === 'string' ? m.impersonatedBy : null)).filter(Boolean) as string[])]
  const admins = adminIds.length
    ? await db.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, email: true, name: true } })
    : []
  // Name the target users (resource "user") so the row reads "on whom".
  const targetUserIds = [...new Set(rows.filter((r) => r.resource === 'user' && r.resourceId).map((r) => r.resourceId!))]
  const targets = targetUserIds.length
    ? await db.user.findMany({ where: { id: { in: targetUserIds } }, select: { id: true, email: true } })
    : []

  return rows.map((r, i) => {
    const meta = metas[i]!
    const impId = typeof meta.impersonatedBy === 'string' ? meta.impersonatedBy : null
    const imp = impId ? admins.find((a) => a.id === impId) : null
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      action: r.action,
      status: r.status === 'failed' ? 'failure' : r.status,
      actor: r.user ? { id: r.user.id, email: r.user.email, name: r.user.name, role: r.user.role, operator: isOperator(r.user.role) } : null,
      /** Support access: the admin really acting (the row's user is the customer). */
      impersonatedBy: impId ? { id: impId, email: imp?.email ?? null, name: imp?.name ?? null } : null,
      resource: r.resource,
      resourceId: r.resourceId,
      resourceLabel: r.resource === 'user' ? (targets.find((t) => t.id === r.resourceId)?.email ?? null) : null,
      target: resourceTarget(r.resource, r.resourceId),
      ip: r.ip && r.ip !== 'unknown' ? r.ip : null,
      userAgent: r.userAgent && r.userAgent !== 'unknown' ? r.userAgent.slice(0, 300) : null,
      metadata: redactMeta(meta) as Record<string, unknown>,
    }
  })
}

export type AuditRow = Awaited<ReturnType<typeof shapeAuditRows>>[number]

export async function listAuditLog(query: AuditQuery) {
  const pageSize = Math.min(Math.max(Math.floor(query.pageSize || 50), 1), 100)
  const page = Math.max(Math.floor(query.page || 1), 1)
  const where = await auditWhere(query)
  const [total, rows] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize, select: AUDIT_SELECT }),
  ])
  return { total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)), entries: await shapeAuditRows(rows) }
}

export const AUDIT_EXPORT_MAX = 5000

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v)
  // Spreadsheet formula injection: a cell starting with = + - @ is data, not a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** CSV of the filtered log, newest first, at most AUDIT_EXPORT_MAX rows (redacted like the screen). */
export async function exportAuditCsv(query: AuditQuery): Promise<{ csv: string; rows: number; truncated: boolean }> {
  const where = await auditWhere(query)
  const total = await db.auditLog.count({ where })
  const raw = await db.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: AUDIT_EXPORT_MAX, select: AUDIT_SELECT })
  const rows = await shapeAuditRows(raw)
  const header = ['time_utc', 'action', 'status', 'actor_email', 'actor_role', 'impersonated_by', 'resource', 'resource_id', 'ip', 'user_agent', 'metadata']
  const lines = [header.join(',')]
  for (const r of rows) {
    lines.push(
      [r.at, r.action, r.status, r.actor?.email ?? '', r.actor?.role ?? '', r.impersonatedBy?.email ?? r.impersonatedBy?.id ?? '', r.resource, r.resourceId ?? '', r.ip ?? '', r.userAgent ?? '', r.metadata]
        .map(csvCell)
        .join(',')
    )
  }
  return { csv: lines.join('\r\n') + '\r\n', rows: rows.length, truncated: total > rows.length }
}

// ── Sign-in security ──────────────────────────────────────────────────────

export const FAILED_SIGN_IN_ACTIONS = ['user.login_failed', 'user.login_blocked']
export const TWO_FACTOR_ACTIONS = ['user.2fa_enabled', 'user.2fa_disabled', 'user.2fa_backup_codes_regenerated', 'admin.customer_reset_2fa']
/** An account with at least this many failures in the window is listed. */
export const REPEATED_FAILURES = 3

export async function signInSecurity(days = 7, now = new Date()) {
  const window = Math.min(Math.max(Math.floor(days) || 7, 1), 90)
  const since = new Date(now.getTime() - window * DAY)
  const failedWhere: Prisma.AuditLogWhereInput = { action: { in: FAILED_SIGN_IN_ACTIONS }, createdAt: { gte: since } }

  const [failedTotal, blockedTotal, successTotal, byIp, byUser, recentRaw, twoFactorRaw] = await Promise.all([
    db.auditLog.count({ where: failedWhere }),
    db.auditLog.count({ where: { action: 'user.login_blocked', createdAt: { gte: since } } }),
    db.auditLog.count({ where: { action: 'user.login', status: 'success', createdAt: { gte: since } } }),
    db.auditLog.groupBy({ by: ['ip'], where: { ...failedWhere, ip: { not: null } }, _count: { _all: true }, _max: { createdAt: true }, orderBy: { _count: { ip: 'desc' } }, take: 10 }),
    db.auditLog.groupBy({ by: ['userId'], where: { ...failedWhere, userId: { not: null } }, _count: { _all: true }, _max: { createdAt: true }, orderBy: { _count: { userId: 'desc' } }, take: 25 }),
    db.auditLog.findMany({ where: failedWhere, orderBy: { createdAt: 'desc' }, take: 25, select: AUDIT_SELECT }),
    db.auditLog.findMany({ where: { action: { in: TWO_FACTOR_ACTIONS }, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 25, select: AUDIT_SELECT }),
  ])

  const repeated = byUser.filter((u) => u._count._all >= REPEATED_FAILURES)
  const users = repeated.length
    ? await db.user.findMany({ where: { id: { in: repeated.map((r) => r.userId!) } }, select: { id: true, email: true, name: true, role: true, status: true, twoFactorEnabled: true } })
    : []

  return {
    days: window,
    since: since.toISOString(),
    totals: { failed: failedTotal, blocked: blockedTotal, succeeded: successTotal },
    topIps: byIp
      .filter((r) => r.ip && r.ip !== 'unknown')
      .map((r) => ({ ip: r.ip!, failures: r._count._all, lastAt: r._max.createdAt?.toISOString() ?? null })),
    repeatedFailures: repeated
      .map((r) => {
        const u = users.find((x) => x.id === r.userId)
        return u ? { user: u, failures: r._count._all, lastAt: r._max.createdAt?.toISOString() ?? null } : null
      })
      .filter((x): x is NonNullable<typeof x> => x !== null),
    recentFailures: await shapeAuditRows(recentRaw),
    twoFactorChanges: await shapeAuditRows(twoFactorRaw),
  }
}

// ── Operator sessions ─────────────────────────────────────────────────────

export async function operatorSessions(now = new Date()) {
  const rows = await db.session.findMany({
    where: { revokedAt: null, expiresAt: { gt: now }, impersonatedBy: null, user: { role: { in: [...OPERATOR_ROLES] } } },
    orderBy: { lastSeenAt: 'desc' },
    take: 200,
    select: {
      id: true, createdAt: true, lastSeenAt: true, expiresAt: true, ipAddress: true, userAgent: true,
      user: { select: { id: true, email: true, name: true, role: true, twoFactorEnabled: true } },
    },
  })
  return rows.map((s) => ({
    id: s.id,
    createdAt: s.createdAt.toISOString(),
    lastSeenAt: s.lastSeenAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    ip: s.ipAddress,
    userAgent: s.userAgent,
    user: s.user,
  }))
}

export class SecurityActionError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

function needReason(reason: unknown): string {
  const r = typeof reason === 'string' ? reason.trim().slice(0, REASON_MAX) : ''
  if (r.length < REASON_MIN) throw new SecurityActionError('A reason is required.')
  return r
}

/**
 * End one operator session, or every session of one operator. Super admin
 * only (the route checks), never the caller's own account (they use
 * Settings → Security for that).
 */
export async function revokeOperatorSessions(input: { actorId: string; userId: string; sessionId?: string | null; reason: unknown }) {
  const reason = needReason(input.reason)
  if (input.userId === input.actorId) throw new SecurityActionError('Use Settings → Security to end your own sessions.')
  const target = await db.user.findUnique({ where: { id: input.userId }, select: { id: true, email: true, role: true } })
  if (!target) throw new SecurityActionError('Operator not found', 404)
  if (!isOperator(target.role)) throw new SecurityActionError('This screen manages operator sessions only. Use Customer 360 for customers.', 409)

  if (input.sessionId) {
    const ok = await revokeSession(input.sessionId, target.id, 'admin')
    if (!ok) throw new SecurityActionError('That session has already ended.', 409)
    return { target, reason, all: false, message: `Session ended for ${target.email}.` }
  }
  await revokeAllSessions(target.id, 'admin')
  return { target, reason, all: true, message: `${target.email} has been signed out on every device.` }
}

// ── Support access log ────────────────────────────────────────────────────

export async function supportSessions(opts: { page?: number; pageSize?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date()
  const pageSize = Math.min(Math.max(Math.floor(opts.pageSize || 25), 1), 100)
  const page = Math.max(Math.floor(opts.page || 1), 1)
  const where: Prisma.SessionWhereInput = { impersonatedBy: { not: null } }
  const [total, rows] = await Promise.all([
    db.session.count({ where }),
    db.session.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true, createdAt: true, expiresAt: true, revokedAt: true, revokedReason: true, impersonatedBy: true, impersonationReason: true, ipAddress: true,
        user: { select: { id: true, email: true, name: true } },
      },
    }),
  ])
  const adminIds = [...new Set(rows.map((r) => r.impersonatedBy!).filter(Boolean))]
  const admins = adminIds.length ? await db.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, email: true, name: true } }) : []
  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    sessions: rows.map((r) => {
      const active = !r.revokedAt && r.expiresAt > now
      const endedAt = r.revokedAt ?? (r.expiresAt <= now ? r.expiresAt : null)
      const end = endedAt ?? now
      const admin = admins.find((a) => a.id === r.impersonatedBy)
      return {
        id: r.id,
        startedAt: r.createdAt.toISOString(),
        endedAt: endedAt?.toISOString() ?? null,
        state: active ? 'active' : r.revokedAt ? 'ended' : 'expired',
        endedReason: r.revokedReason,
        durationMinutes: Math.max(0, Math.round((end.getTime() - r.createdAt.getTime()) / 60_000)),
        admin: { id: r.impersonatedBy!, email: admin?.email ?? null, name: admin?.name ?? null },
        customer: r.user,
        reason: r.impersonationReason,
        ip: r.ipAddress,
      }
    }),
  }
}

// ── API keys ──────────────────────────────────────────────────────────────

export async function apiKeysOverview(opts: { q?: string; page?: number; pageSize?: number } = {}) {
  const pageSize = Math.min(Math.max(Math.floor(opts.pageSize || 25), 1), 100)
  const page = Math.max(Math.floor(opts.page || 1), 1)
  const q = clean(opts.q, 100).toLowerCase()
  const where: Prisma.ApiKeyWhereInput = q ? { OR: [{ name: { contains: q } }, { prefix: { startsWith: q } }, { user: { email: { contains: q } } }] } : {}
  const [total, rows] = await Promise.all([
    db.apiKey.count({ where }),
    db.apiKey.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      // Never `key` (a hash, but still not for display).
      select: { id: true, name: true, prefix: true, createdAt: true, lastUsed: true, user: { select: { id: true, email: true, name: true, role: true } } },
    }),
  ])
  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    keys: rows.map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      createdAt: k.createdAt.toISOString(),
      lastUsedAt: k.lastUsed?.toISOString() ?? null,
      owner: k.user,
      // Keys carry no scopes today: a key acts as its owner (never with operator powers).
      scopes: null as string[] | null,
    })),
  }
}

export async function revokeApiKeyById(input: { keyId: string; reason: unknown }) {
  const reason = needReason(input.reason)
  const key = await db.apiKey.findUnique({ where: { id: input.keyId }, select: { id: true, name: true, prefix: true, userId: true, user: { select: { email: true } } } })
  if (!key) throw new SecurityActionError('API key not found', 404)
  await db.apiKey.delete({ where: { id: key.id } })
  return { key, reason, message: `API key "${key.name}" of ${key.user.email} revoked.` }
}
