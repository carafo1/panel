/**
 * Website mailbox rules (pure)
 * ============================
 *
 * Used by /api/hosting/[id]/email: how many mailboxes and how much storage a
 * hosting plan allows, and how a mailbox's state is shown. Kept free of the
 * database so it can be unit tested.
 */

export const MB = 1024 * 1024
export const GB = 1024 * MB

/** Default mailbox size when the customer does not choose one. */
export const DEFAULT_MAILBOX_QUOTA_BYTES = GB

/** Largest mailbox the panel will ever ask for, whatever the plan. */
export const MAX_MAILBOX_QUOTA_BYTES = 50 * GB

/** The plan columns that limit website mailboxes. Null/0 means not limited. */
export interface MailboxPlanLimits {
  name?: string | null
  maxEmailAccounts?: number | null
  emailStoragePerMailboxGB?: number | null
  emailTotalStorageGB?: number | null
  /** Hosting disk allowance; caps total mailbox storage when no email total is set. */
  diskMB?: number | null
}

export type MailboxDecision =
  | { ok: true; quotaBytes: number }
  | { ok: false; status: 400 | 403; code: string; error: string }

function positive(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null
}

function fmtGB(bytes: number): string {
  const gb = bytes / GB
  return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`
}

/**
 * Turn the requested size into a quota in bytes. Accepts a positive number
 * of bytes; anything else falls back to the default. Returns null for a
 * value that is present but invalid.
 */
export function parseQuotaBytes(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAILBOX_QUOTA_BYTES
  const n = typeof raw === 'string' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isFinite(n) || n < MB) return null
  return Math.floor(n)
}

/**
 * May the owner create one more mailbox of `quotaBytes` (or resize one, with
 * `existingCount` excluding it and `allocatedBytes` not counting its old size)?
 */
export function decideWebsiteMailbox(input: {
  plan: MailboxPlanLimits | null
  existingCount: number
  allocatedBytes: number
  quotaBytes: number
  /** true when resizing an existing mailbox (no new mailbox is added). */
  resize?: boolean
}): MailboxDecision {
  const { plan, existingCount, allocatedBytes, quotaBytes } = input
  if (quotaBytes > MAX_MAILBOX_QUOTA_BYTES) {
    return { ok: false, status: 400, code: 'QUOTA_TOO_LARGE', error: `A mailbox can be at most ${fmtGB(MAX_MAILBOX_QUOTA_BYTES)}.` }
  }
  if (!plan) return { ok: true, quotaBytes }
  const planName = plan.name ? `Your ${plan.name} plan` : 'Your plan'

  const maxBoxes = positive(plan.maxEmailAccounts)
  if (!input.resize && maxBoxes !== null && existingCount + 1 > maxBoxes) {
    return {
      ok: false,
      status: 403,
      code: 'plan_limit_reached',
      error: `${planName} includes ${maxBoxes} email account${maxBoxes === 1 ? '' : 's'} and you are using ${existingCount}. Upgrade your plan to add more.`,
    }
  }

  const perBoxGB = positive(plan.emailStoragePerMailboxGB)
  if (perBoxGB !== null && quotaBytes > perBoxGB * GB) {
    return {
      ok: false,
      status: 403,
      code: 'mailbox_too_large',
      error: `${planName} allows mailboxes up to ${perBoxGB} GB. Choose a smaller size.`,
    }
  }

  const totalGB = positive(plan.emailTotalStorageGB)
  const totalBytes = totalGB !== null ? totalGB * GB : positive(plan.diskMB) !== null ? plan.diskMB! * MB : null
  if (totalBytes !== null && allocatedBytes + quotaBytes > totalBytes) {
    const left = Math.max(0, totalBytes - allocatedBytes)
    return {
      ok: false,
      status: 403,
      code: 'storage_limit_reached',
      error: `${planName} has ${fmtGB(totalBytes)} for email and ${fmtGB(left)} is still free. Choose a smaller mailbox or upgrade your plan.`,
    }
  }
  return { ok: true, quotaBytes }
}

/**
 * What the customer sees for a mailbox. A row without a mail-server id was
 * saved while the mail server failed (older versions did that) and does not
 * work yet: it is shown as pending, never as active.
 */
export function mailboxState(row: { mailcowId: string | null; active: boolean }): 'active' | 'disabled' | 'pending' {
  if (!row.mailcowId) return 'pending'
  return row.active ? 'active' : 'disabled'
}

/** Mailcow takes quotas in MB. */
export function quotaBytesToMB(bytes: number | bigint): number {
  return Math.max(1, Math.floor(Number(bytes) / MB))
}

/** Is this Mailcow error only "the domain is already there"? */
export function isDomainAlreadyThere(error: string | undefined | null): boolean {
  return /domain_exists|object_exists|already exists/i.test(error || '')
}
