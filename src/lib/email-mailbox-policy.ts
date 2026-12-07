/**
 * Mailbox policy for customer email hosting
 * =========================================
 *
 * Pure rules (no database, no Mailcow) used by /api/email-hosting/** so they
 * can be unit-tested on their own:
 *
 *   - storage warning levels (≥80 % warning, ≥95 % critical)
 *   - last sign-in, read from Mailcow's per-protocol login timestamps
 *   - per-mailbox quota within the plan, including the shared storage pool
 *   - mailbox forwarding (to any address, optionally keeping a copy)
 *   - proving an address from the URL sits on the caller's own domain
 */

// ─── Addresses ─────────────────────────────────────────────────────────────

/**
 * Decode an address from a URL segment and prove it is on `domain`.
 * Returns the normalised address, or null when it is not the caller's.
 */
export function ownMailboxAddress(raw: string, domain: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  const address = decoded.toLowerCase().trim()
  const at = address.lastIndexOf('@')
  if (at <= 0) return null
  if (address.indexOf('@') !== at) return null
  if (address.slice(at + 1) !== domain.toLowerCase().trim()) return null
  return address
}

/**
 * A single destination address for an alias, forwarder or catch-all.
 *
 * No whitespace (so no newlines) and no commas: Mailcow stores destinations
 * joined with ',' in one `goto` field, so a comma or line break inside one
 * entry would smuggle in an extra destination.
 */
export const MAIL_ADDRESS_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/

/** An alias address; an empty local part (`@domain`) is the catch-all. */
export const MAIL_ALIAS_ADDRESS_RE = /^[^\s@,]*@[^\s@,]+\.[^\s@,]+$/

/** Longest address SMTP allows (RFC 5321 path limit). */
export const MAX_MAIL_ADDRESS_LENGTH = 254

export function isMailAddress(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length <= MAX_MAIL_ADDRESS_LENGTH &&
    MAIL_ADDRESS_RE.test(value)
  )
}

/**
 * Would an alias at `address` silently take over delivery for a mailbox?
 *
 * Mailcow lets an alias share a mailbox's address, and the alias's
 * destinations then REPLACE delivery to the mailbox. That is how forwarding
 * works (and is managed from the mailbox's Forwarding tab), but done by
 * accident from the alias form it makes the mailbox stop receiving mail. It is
 * only safe when the mailbox itself is one of the destinations.
 */
export function aliasShadowsMailbox(
  address: string,
  destinations: string[],
  mailboxAddresses: string[]
): boolean {
  const a = norm(address)
  if (!mailboxAddresses.some((m) => norm(m) === a)) return false
  return !destinations.some((d) => norm(d) === a)
}

// ─── Storage warnings ──────────────────────────────────────────────────────

export type StorageLevel = 'ok' | 'warning' | 'critical'

export const STORAGE_WARNING_PERCENT = 80
export const STORAGE_CRITICAL_PERCENT = 95

export interface StorageStatus {
  /** 0–100, one decimal place; 0 when there is no quota to measure against */
  percent: number
  level: StorageLevel
}

export function storageStatus(usedBytes: number, quotaBytes: number): StorageStatus {
  const used = Number(usedBytes) || 0
  const quota = Number(quotaBytes) || 0
  if (quota <= 0) return { percent: 0, level: 'ok' }
  const exact = (used / quota) * 100
  const percent = Math.min(100, Math.round(exact * 10) / 10)
  // Compare against the unrounded value so 94.96 % is not reported critical.
  const level: StorageLevel =
    exact >= STORAGE_CRITICAL_PERCENT
      ? 'critical'
      : exact >= STORAGE_WARNING_PERCENT
        ? 'warning'
        : 'ok'
  return { percent, level }
}

// ─── Sign-in activity ──────────────────────────────────────────────────────

export interface SignInActivity {
  lastImapLogin: string | null
  lastSmtpLogin: string | null
  lastSsoLogin: string | null
  /** the most recent of the above */
  lastLogin: string | null
}

/**
 * Mailcow reports logins as unix seconds (number or numeric string), with 0,
 * "0", null or a missing field meaning "never". Anything else is ignored.
 */
export function loginTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n) || n <= 0) return null
  // Accept milliseconds defensively; Mailcow sends seconds.
  const ms = n > 1e12 ? n : n * 1000
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function signInActivity(raw: Record<string, unknown>): SignInActivity {
  const lastImapLogin = loginTimestamp(raw.last_imap_login)
  const lastSmtpLogin = loginTimestamp(raw.last_smtp_login)
  const lastSsoLogin = loginTimestamp(raw.last_sso_login)
  const all = [lastImapLogin, lastSmtpLogin, lastSsoLogin].filter(
    (v): v is string => v !== null
  )
  // ISO strings from toISOString() sort chronologically.
  const lastLogin = all.length ? all.sort()[all.length - 1] : null
  return { lastImapLogin, lastSmtpLogin, lastSsoLogin, lastLogin }
}

// ─── Quota within the plan ─────────────────────────────────────────────────

const GB = 1024 ** 3

export type QuotaDecision =
  | { ok: true; quotaGB: number }
  | { ok: false; status: number; code: string; error: string }

/**
 * Decide the quota for a new or resized mailbox.
 *
 * - The per-mailbox allowance is a cap: a larger request is clamped to it.
 * - The pool (total storage) is shared: the sum of every mailbox's quota may
 *   not exceed it. Mailcow enforces the same rule, but with an error code a
 *   customer cannot act on, so it is checked here first.
 * - A mailbox cannot be shrunk below what it already stores.
 *
 * `otherQuotasBytes` is the allocated quota of every OTHER mailbox on the
 * domain (Mailcow reports quota in bytes).
 */
export function decideQuota(input: {
  requestedGB?: number
  storagePerMailboxGB: number
  totalStorageGB: number
  otherQuotasBytes: number
  /** bytes the mailbox already holds (resize only) */
  usedBytes?: number
}): QuotaDecision {
  const perMailbox = Math.max(0, Math.floor(input.storagePerMailboxGB))
  const remainingGB = Math.floor(
    (input.totalStorageGB * GB - Math.max(0, input.otherQuotasBytes)) / GB
  )

  if (remainingGB < 1) {
    return {
      ok: false,
      status: 409,
      code: 'STORAGE_POOL_FULL',
      error:
        'All the storage in your plan is already allocated to other mailboxes. Reduce another mailbox or add storage from Buy add-ons.',
    }
  }

  let quotaGB: number
  if (input.requestedGB === undefined) {
    // No explicit size: the full per-mailbox allowance, or what is left.
    quotaGB = Math.min(perMailbox, remainingGB)
  } else {
    quotaGB = Math.min(input.requestedGB, perMailbox)
    if (quotaGB > remainingGB) {
      return {
        ok: false,
        status: 409,
        code: 'STORAGE_POOL_FULL',
        error: `Only ${remainingGB} GB of your plan's storage is unallocated. Choose ${remainingGB} GB or less, or add storage from Buy add-ons.`,
      }
    }
  }

  if (quotaGB < 1) {
    return {
      ok: false,
      status: 409,
      code: 'STORAGE_POOL_FULL',
      error: 'Your plan has no storage left to give this mailbox.',
    }
  }

  if (input.usedBytes !== undefined && input.usedBytes > quotaGB * GB) {
    return {
      ok: false,
      status: 409,
      code: 'QUOTA_BELOW_USAGE',
      error: `This mailbox already stores more than ${quotaGB} GB. Delete some mail first or choose a larger size.`,
    }
  }

  return { ok: true, quotaGB }
}

// ─── Forwarding ────────────────────────────────────────────────────────────

export const MAX_FORWARD_TARGETS = 10

export interface Forwarding {
  /** addresses mail is forwarded to (never includes the mailbox itself) */
  targets: string[]
  /** true when the mailbox also keeps its own copy */
  keepCopy: boolean
  active: boolean
}

const norm = (s: string) => (s || '').trim().toLowerCase()

/**
 * Mailcow forwards a mailbox through an alias with the SAME address as the
 * mailbox. Its destinations replace normal delivery, so "keep a copy" means
 * listing the mailbox itself as one of the destinations.
 */
export function forwardingGoto(
  mailbox: string,
  targets: string[],
  keepCopy: boolean
): string[] {
  const self = norm(mailbox)
  const uniq = Array.from(new Set(targets.map(norm).filter((t) => t && t !== self)))
  return keepCopy ? [self, ...uniq] : uniq
}

export function parseForwarding(
  mailbox: string,
  alias: { destinations: string[]; active: boolean } | null | undefined
): Forwarding {
  if (!alias) return { targets: [], keepCopy: true, active: false }
  const self = norm(mailbox)
  const dests = alias.destinations.map(norm).filter(Boolean)
  return {
    targets: dests.filter((d) => d !== self),
    keepCopy: dests.includes(self),
    active: alias.active,
  }
}
