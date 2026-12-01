/**
 * Mail server administration (operator-only)
 * ==========================================
 *
 * Server-wide views and actions over Mailcow for the Admin → Email centre:
 * service health, the outbound queue, quarantine, logs, brute-force bans and
 * every mailbox on the server.
 *
 * Unlike `mailcow-manage.ts` nothing here filters by tenant — these functions
 * see every customer's mail metadata, so they must only ever be called from
 * routes guarded by `requireAdminRole`.
 *
 * Payload formats were read from Mailcow's own API source (json_api.php and
 * inc/functions.{mailq,quarantine,fail2ban}.inc.php, release 2026-11):
 *   - delete endpoints take a BARE array of ids
 *   - edit/mailq:     { items: [qid…], attr: { action: hold|unhold|deliver } }
 *                     { items: [],     attr: { action: flush|super_delete } }
 *   - edit/qitem:     { items: [id…],  attr: { action: release|learnham } }
 *   - edit/fail2ban:  { items: [network…], attr: { action: unban } }
 *                     { items: [],         attr: { action: unban-all } }
 * The parse* helpers are pure so they are unit-tested without a server.
 */
import crypto from 'crypto'
import { isIP } from 'net'
import { mailcowRequest } from '@/lib/mailcow-manage'
import { flushDovecotAuthCache } from '@/lib/mailcow'
import { CORE_MAIL_SERVICES } from '@/lib/mail-constants'

type Result = { success: boolean; error?: string }

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()

/** Mailcow answers mutations with an envelope (or an array of them). */
export function envelopeOk(res: unknown): Result {
  const arr = Array.isArray(res) ? res : [res]
  const ok = arr.some((e) => norm((e as { type?: string })?.type) === 'success')
  if (ok) return { success: true }
  const msg = arr
    .map((e) => {
      const m = (e as { msg?: unknown })?.msg
      if (Array.isArray(m)) return m.map(String).join(' ')
      if (typeof m === 'string') return m
      return m ? JSON.stringify(m) : ''
    })
    .filter(Boolean)
    .join('; ')
  return { success: false, error: msg || 'The mail server rejected the request' }
}

function epochToIso(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return ''
  // Mailcow mixes seconds and milliseconds between log types.
  return new Date(n > 1e12 ? n : n * 1000).toISOString()
}

// ─── Health ────────────────────────────────────────────────────────────────

export interface MailService {
  /** Short name without the "-mailcow" suffix, e.g. "postfix". */
  name: string
  state: string
  running: boolean
  startedAt: string
  image: string
}

export interface MailHealth {
  version: string | null
  services: MailService[]
  runningCount: number
  disk: { used: string; total: string; usedPercent: number | null } | null
}

export { CORE_MAIL_SERVICES }

export function parseContainers(raw: unknown): MailService[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  return Object.entries(raw as Record<string, Record<string, unknown>>)
    .filter(([, v]) => v && typeof v === 'object')
    .map(([key, v]) => {
      const name = String(v.container || key).replace(/-mailcow$/, '')
      const state = String(v.state || 'unknown')
      return {
        name,
        state,
        running: state === 'running',
        startedAt: String(v.started_at || ''),
        image: String(v.image || ''),
      }
    })
    .sort((a, b) => {
      // Stopped first, then core services, then alphabetical.
      if (a.running !== b.running) return a.running ? 1 : -1
      const ac = CORE_MAIL_SERVICES.includes(a.name) ? 0 : 1
      const bc = CORE_MAIL_SERVICES.includes(b.name) ? 0 : 1
      return ac - bc || a.name.localeCompare(b.name)
    })
}

export async function getMailHealth(): Promise<MailHealth> {
  const [containers, version, vmail] = await Promise.all([
    mailcowRequest<unknown>('/get/status/containers'),
    mailcowRequest<{ version?: string }>('/get/status/version').catch(() => ({}) as { version?: string }),
    mailcowRequest<Record<string, unknown>>('/get/status/vmail').catch(() => null),
  ])
  const services = parseContainers(containers)
  const pct = vmail?.used_percent
  return {
    version: version?.version || null,
    services,
    runningCount: services.filter((s) => s.running).length,
    disk: vmail
      ? {
          used: String(vmail.used ?? ''),
          total: String(vmail.total ?? ''),
          usedPercent:
            pct === undefined ? null : Number(String(pct).replace('%', '')) || null,
        }
      : null,
  }
}

// ─── Outbound queue ────────────────────────────────────────────────────────

export interface QueueItem {
  id: string
  queue: string
  arrivedAt: string
  size: number
  sender: string
  recipients: string[]
}

export function parseQueue(raw: unknown): QueueItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((q) => q && typeof q === 'object' && (q as { queue_id?: unknown }).queue_id)
    .map((q) => {
      const r = q as Record<string, unknown>
      const rcpts = Array.isArray(r.recipients) ? r.recipients : []
      return {
        id: String(r.queue_id),
        queue: String(r.queue_name || 'active'),
        arrivedAt: epochToIso(r.arrival_time),
        size: Number(r.message_size) || 0,
        sender: String(r.sender || ''),
        recipients: rcpts.map((x) =>
          typeof x === 'string'
            ? x
            : `${(x as { address?: string }).address || ''}${
                (x as { delay_reason?: string }).delay_reason
                  ? ` (${(x as { delay_reason?: string }).delay_reason})`
                  : ''
              }`
        ),
      }
    })
    .sort((a, b) => b.arrivedAt.localeCompare(a.arrivedAt))
}

export async function getQueue(): Promise<QueueItem[]> {
  return parseQueue(await mailcowRequest<unknown>('/get/mailq/all'))
}

/** Postfix queue ids are upper-case hex (short ids) or base-52 (long ids). */
const QUEUE_ID = /^[0-9A-Za-z]{6,20}$/

export type QueueAction = 'deliver' | 'hold' | 'unhold' | 'delete' | 'flush'

export async function queueAction(action: QueueAction, ids: string[] = []): Promise<Result> {
  if (action === 'flush') {
    return envelopeOk(
      await mailcowRequest('/edit/mailq', {
        method: 'POST',
        body: JSON.stringify({ items: [], attr: { action: 'flush' } }),
      })
    )
  }
  const safe = [...new Set(ids)].filter((id) => QUEUE_ID.test(id))
  if (safe.length === 0) return { success: false, error: 'No valid queue ids' }
  if (action === 'delete') {
    return envelopeOk(
      await mailcowRequest('/delete/mailq', { method: 'POST', body: JSON.stringify(safe) })
    )
  }
  return envelopeOk(
    await mailcowRequest('/edit/mailq', {
      method: 'POST',
      body: JSON.stringify({ items: safe, attr: { action } }),
    })
  )
}

// ─── Quarantine (all domains) ──────────────────────────────────────────────

export interface AdminQuarantineItem {
  id: number
  subject: string
  sender: string
  recipient: string
  score: number
  action: string
  createdAt: string
}

export function parseQuarantine(raw: unknown): AdminQuarantineItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((q) => q && typeof q === 'object' && Number((q as { id?: unknown }).id) > 0)
    .map((q) => {
      const r = q as Record<string, unknown>
      return {
        id: Number(r.id),
        subject: String(r.subject || '(no subject)'),
        sender: String(r.sender || ''),
        recipient: norm(r.rcpt),
        score: Number(r.score) || 0,
        action: String(r.action || r.type || 'reject'),
        createdAt: epochToIso(r.created),
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function getAllQuarantine(): Promise<AdminQuarantineItem[]> {
  return parseQuarantine(await mailcowRequest<unknown>('/get/quarantine/all'))
}

export async function quarantineAdminAction(
  action: 'release' | 'delete',
  ids: number[]
): Promise<Result> {
  const safe = [...new Set(ids)].filter((i) => Number.isInteger(i) && i > 0).map(String)
  if (safe.length === 0) return { success: false, error: 'No valid message ids' }
  const res =
    action === 'delete'
      ? await mailcowRequest('/delete/qitem', { method: 'POST', body: JSON.stringify(safe) })
      : await mailcowRequest('/edit/qitem', {
          method: 'POST',
          body: JSON.stringify({ items: safe, attr: { action: 'release' } }),
        })
  return envelopeOk(res)
}

// ─── Logs ──────────────────────────────────────────────────────────────────

export const ADMIN_LOG_KINDS = [
  'postfix',
  'dovecot',
  'rspamd-history',
  'sogo',
  'netfilter',
  'ratelimited',
  'api',
  'acme',
  'watchdog',
] as const
export type AdminLogKind = (typeof ADMIN_LOG_KINDS)[number]

export interface AdminLogEntry {
  time: string
  program: string
  priority: string
  message: string
}

/** Rspamd history rows are structured; render them as one readable line. */
function rspamdLine(r: Record<string, unknown>): string {
  const rcpt = Array.isArray(r.rcpt_smtp) ? r.rcpt_smtp.join(', ') : String(r.rcpt_smtp || '')
  const score = Number(r.score)
  return [
    String(r.action || '').toUpperCase(),
    Number.isFinite(score) ? `score ${score.toFixed(1)}` : '',
    `from ${r.sender_smtp || r.sender_mime || '?'}`,
    `to ${rcpt || '?'}`,
    r.ip ? `[${r.ip}]` : '',
    r.subject ? `“${String(r.subject).slice(0, 120)}”` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function parseLogs(kind: AdminLogKind, raw: unknown): AdminLogEntry[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((r) => r && typeof r === 'object')
    .map((row) => {
      const r = row as Record<string, unknown>
      if (kind === 'rspamd-history') {
        return {
          time: epochToIso(r.unix_time ?? r.time),
          program: 'rspamd',
          priority: norm(r.action) === 'reject' ? 'warn' : 'info',
          message: rspamdLine(r),
        }
      }
      const message =
        r.message ??
        (kind === 'api' ? `${r.method || ''} ${r.uri || ''} from ${r.remote || '?'}` : undefined) ??
        (kind === 'ratelimited' ? `${r.rl_name || ''} ${r.from || ''} → ${r.rcpt || ''}` : undefined)
      return {
        time: epochToIso(r.time),
        program: String(r.program || kind),
        priority: String(r.priority || r.type || 'info'),
        message: String(message ?? JSON.stringify(r)).slice(0, 1000),
      }
    })
}

export async function getAdminLogs(kind: AdminLogKind, limit = 200): Promise<AdminLogEntry[]> {
  const n = Math.min(Math.max(Math.floor(limit) || 200, 1), 1000)
  return parseLogs(kind, await mailcowRequest<unknown>(`/get/logs/${kind}/${n}`))
}

// ─── Brute-force protection (fail2ban) ─────────────────────────────────────

export interface ActiveBan {
  network: string
  ip: string
  remaining: string
  queuedForUnban: boolean
}

export interface SecurityOverview {
  banTimeSeconds: number
  maxAttempts: number
  retryWindowSeconds: number
  activeBans: ActiveBan[]
  permanentBans: string[]
}

export function parseFail2ban(raw: unknown): SecurityOverview {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const bans = Array.isArray(r.active_bans) ? r.active_bans : []
  const perm = Array.isArray(r.perm_bans) ? r.perm_bans : []
  return {
    banTimeSeconds: Number(r.ban_time) || 0,
    maxAttempts: Number(r.max_attempts) || 0,
    retryWindowSeconds: Number(r.retry_window) || 0,
    activeBans: bans
      .filter((b) => b && typeof b === 'object' && (b as { network?: unknown }).network)
      .map((b) => {
        const x = b as Record<string, unknown>
        return {
          network: String(x.network),
          ip: String(x.ip || String(x.network).split('/')[0]),
          remaining: String(x.banned_until || ''),
          queuedForUnban: Number(x.queued_for_unban) === 1,
        }
      }),
    permanentBans: perm
      .map((p) => String((p as { network?: unknown })?.network || ''))
      .filter(Boolean),
  }
}

export async function getSecurityOverview(): Promise<SecurityOverview> {
  return parseFail2ban(await mailcowRequest<unknown>('/get/fail2ban'))
}

/** A real IPv4/IPv6 address with an optional in-range CIDR suffix — nothing else reaches Mailcow. */
export function isValidNetwork(v: string): boolean {
  const [addr, prefix, extra] = v.trim().split('/')
  if (extra !== undefined || !addr) return false
  const family = isIP(addr)
  if (family === 0) return false
  if (prefix === undefined) return true
  if (!/^\d{1,3}$/.test(prefix)) return false
  return Number(prefix) <= (family === 4 ? 32 : 128)
}

export async function unban(networks: string[] | 'all'): Promise<Result> {
  if (networks === 'all') {
    return envelopeOk(
      await mailcowRequest('/edit/fail2ban', {
        method: 'POST',
        body: JSON.stringify({ items: [], attr: { action: 'unban-all' } }),
      })
    )
  }
  const safe = [...new Set(networks.map((n) => n.trim()))].filter(isValidNetwork)
  if (safe.length === 0) return { success: false, error: 'No valid networks' }
  return envelopeOk(
    await mailcowRequest('/edit/fail2ban', {
      method: 'POST',
      body: JSON.stringify({ items: safe, attr: { action: 'unban' } }),
    })
  )
}

// ─── Every mailbox on the server ───────────────────────────────────────────

export interface AdminMailbox {
  address: string
  domain: string
  name: string
  active: boolean
  quotaBytes: number
  usedBytes: number
  percentUsed: number
  messages: number
  lastLogin: string
  mustChangePassword: boolean
  createdAt: string
}

export function parseMailboxes(raw: unknown): AdminMailbox[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((m) => m && typeof m === 'object' && (m as { username?: unknown }).username)
    .map((m) => {
      const r = m as Record<string, unknown>
      const attrs = (r.attributes || {}) as Record<string, unknown>
      const quota = Number(r.quota) || 0
      const used = Number(r.quota_used) || 0
      const last = Math.max(
        Number(r.last_imap_login) || 0,
        Number(r.last_smtp_login) || 0,
        Number(r.last_pop3_login) || 0,
        Number(r.last_sso_login) || 0
      )
      return {
        address: norm(r.username),
        domain: norm(r.domain),
        name: String(r.name || ''),
        active: String(r.active_int ?? r.active) === '1',
        quotaBytes: quota,
        usedBytes: used,
        percentUsed: quota > 0 ? Math.min(100, Math.round((used / quota) * 100)) : 0,
        messages: Number(r.messages) || 0,
        lastLogin: epochToIso(last),
        mustChangePassword: String(attrs.force_pw_update) === '1',
        createdAt: String(r.created || ''),
      }
    })
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.address.localeCompare(b.address))
}

export async function getAllMailboxes(): Promise<AdminMailbox[]> {
  return parseMailboxes(await mailcowRequest<unknown>('/get/mailbox/all'))
}

const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/

export function isValidAddress(v: string): boolean {
  return ADDRESS.test(norm(v))
}

export async function setMailboxActive(address: string, active: boolean): Promise<Result> {
  const a = norm(address)
  if (!isValidAddress(a)) return { success: false, error: 'Invalid address' }
  const res = envelopeOk(
    await mailcowRequest('/edit/mailbox', {
      method: 'POST',
      body: JSON.stringify({ items: [a], attr: { active: active ? '1' : '0' } }),
    })
  )
  // A suspended mailbox must stop authenticating now, not when Dovecot's
  // five-minute auth cache turns over.
  if (res.success && !active) await flushDovecotAuthCache(a)
  return res
}

/**
 * Generate a strong temporary password: 18 chars from an unambiguous set,
 * always containing upper, lower and a digit so Mailcow's complexity policy
 * accepts it.
 */
export function generateTemporaryPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnpqrstuvwxyz'
  const digit = '23456789'
  const all = upper + lower + digit
  const pick = (set: string) => set[crypto.randomInt(set.length)]
  const chars = [pick(upper), pick(lower), pick(digit)]
  while (chars.length < 18) chars.push(pick(all))
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

/**
 * Reset a mailbox password to a one-time temporary value. The user must pick
 * a new password at next sign-in, and existing cached logins stop at once.
 * The temporary password is returned to the caller exactly once and never
 * stored or logged.
 */
export async function resetMailboxPassword(
  address: string
): Promise<Result & { temporaryPassword?: string }> {
  const a = norm(address)
  if (!isValidAddress(a)) return { success: false, error: 'Invalid address' }
  const password = generateTemporaryPassword()
  const res = envelopeOk(
    await mailcowRequest('/edit/mailbox', {
      method: 'POST',
      body: JSON.stringify({
        items: [a],
        attr: { password, password2: password, force_pw_update: '1' },
      }),
    })
  )
  if (!res.success) return res
  await flushDovecotAuthCache(a)
  return { success: true, temporaryPassword: password }
}
