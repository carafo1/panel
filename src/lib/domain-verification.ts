/**
 * Domain ownership verification
 * =============================
 *
 * Selling email hosting for a domain means accepting that domain's mail. Doing
 * that on the buyer's say-so alone lets anyone claim a domain they don't own:
 * they can't intercept mail without also controlling its MX, but they CAN take
 * the domain in our system and lock the rightful owner out of ever buying it
 * (`EmailService.domain` is globally unique).
 *
 * Proof is a DNS TXT record only the domain's real operator can publish. The
 * token is a keyed hash of (user, domain), so it is:
 *   - specific to one buyer — publishing it does not let anyone else claim it
 *   - stateless, needing no pending-verification table or expiry sweep
 *   - stable, so a customer can publish it once and retry whenever
 *
 * A domain already registered to the buyer inside the panel is accepted
 * without DNS: we are its registrar, which is stronger proof than a TXT record.
 */
import crypto from 'crypto'
import { promises as dns } from 'dns'
import { db } from '@/lib/db'
import { isRegistrarManaged } from '@/lib/domain-ownership'

/** Subdomain the TXT record is published at. */
const VERIFY_HOST_PREFIX = '_apsamo-verify'
const VALUE_PREFIX = 'apsamo-domain-verification='

function secret(): string {
  // JWT_SECRET is required at boot, so it is always present. This is a
  // low-value token (it proves DNS control, not identity) and a rotation
  // simply means customers republish, so no separate secret is warranted.
  return process.env.JWT_SECRET || 'apsamo-dev-verification-secret'
}

export function normaliseDomainName(value: string): string {
  return value.toLowerCase().trim().replace(/\.+$/, '')
}

/** The token a given user must publish for a given domain. */
export function verificationToken(userId: string, domain: string): string {
  return crypto
    .createHmac('sha256', secret())
    .update(`${userId}:${normaliseDomainName(domain)}`)
    .digest('hex')
    .slice(0, 40)
}

export interface VerificationRecord {
  type: 'TXT'
  host: string
  /** Host as most DNS panels want it — relative to the zone. */
  name: string
  value: string
}

export function verificationRecord(
  userId: string,
  domain: string
): VerificationRecord {
  const d = normaliseDomainName(domain)
  return {
    type: 'TXT',
    host: `${VERIFY_HOST_PREFIX}.${d}`,
    name: VERIFY_HOST_PREFIX,
    value: `${VALUE_PREFIX}${verificationToken(userId, d)}`,
  }
}

/**
 * Domain statuses that prove the user controls the domain: registered through
 * us, or a custom domain whose DNS verification passed (the verify route only
 * then moves it to `active`). `pending_verification` is just a claim anyone
 * can make by typing the name in; `pending` / `transferring` are orders that
 * have not completed.
 */
export const OWNED_DOMAIN_STATUSES = ['active'] as const

/** True when the panel already knows this domain belongs to this user. */
export async function isDomainOwnedInPanel(
  userId: string,
  domain: string
): Promise<boolean> {
  const d = normaliseDomainName(domain)
  const [row, service] = await Promise.all([
    db.domain.findFirst({
      where: { name: d, userId, status: { in: [...OWNED_DOMAIN_STATUSES] } },
      select: {
        id: true, userId: true, name: true, status: true, provider: true, registrar: true, externalId: true,
        verification: { select: { verified: true } },
      },
    }),
    db.emailService.findFirst({
      where: { domain: d, userId },
      select: { id: true },
    }),
  ])
  if (service) return true
  // An active row is proof only when the registrar holds it for us or its
  // claim was verified; a legacy row needs platform evidence.
  return row ? rowProvesOwnership(row) : false
}

export interface OwnershipCheck {
  verified: boolean
  /** Why it failed, safe to show the customer. */
  reason?: string
  record: VerificationRecord
}

/**
 * Look up the TXT record and compare it to the expected token.
 *
 * DNS failures are reported as "not verified yet" rather than as errors:
 * NXDOMAIN simply means the record has not been published (or hasn't
 * propagated), which is the normal state while a customer is setting up.
 */
export async function checkDomainOwnership(
  userId: string,
  domain: string
): Promise<OwnershipCheck> {
  const record = verificationRecord(userId, domain)

  let records: string[][]
  try {
    records = await dns.resolveTxt(record.host)
  } catch (err) {
    const code = (err as { code?: string })?.code
    return {
      verified: false,
      reason:
        code === 'ENOTFOUND' || code === 'ENODATA'
          ? 'No verification record found yet. DNS changes can take a few minutes to appear.'
          : 'Could not read DNS for this domain yet. Please try again shortly.',
      record,
    }
  }

  // Each answer is an array of strings that must be concatenated: long TXT
  // values are split into 255-byte chunks by the protocol.
  const found = records.map((chunks) => chunks.join('').trim())
  const expected = record.value.trim()
  if (found.some((v) => v === expected)) {
    return { verified: true, record }
  }

  return {
    verified: false,
    reason: found.length
      ? 'A verification record exists but does not match. Check it was copied exactly.'
      : 'No verification record found yet.',
    record,
  }
}

/**
 * The single gate used before selling or provisioning email for a domain:
 * either the panel already knows it is theirs, or DNS proves it.
 */
export async function assertDomainControl(
  userId: string,
  domain: string
): Promise<OwnershipCheck> {
  if (await isDomainOwnedInPanel(userId, domain)) {
    return { verified: true, record: verificationRecord(userId, domain) }
  }
  return checkDomainOwnership(userId, domain)
}

// ─── Domain-row claims (Domains → "Connect a domain you own") ───────────────
//
// A Domain row for a name registered elsewhere is a CLAIM until proven.
// Connecting creates it as `pending_verification` with a DomainVerification
// row; it becomes `active` only once DNS proves control (TXT challenge or
// delegation to our nameservers) or existing platform evidence does (a
// verified website domain / issued certificate of the same account). Only
// registrar-managed or verified rows count as owned anywhere in the panel,
// and an unverified claim never blocks another account: it can be taken over
// by a claimant who proves control, by a buyer, and it expires on its own.


/** Providers a "registered elsewhere" claim row carries. */
export const CLAIM_PROVIDERS = ['external', 'custom']

/** Unverified claims are removed after this long. */
export const CLAIM_TTL_DAYS = 7
/** Per-account caps on external (registered elsewhere) connections. */
export const MAX_EXTERNAL_DOMAINS = 100
export const MAX_PENDING_CLAIMS = 10

export interface ClaimRow {
  id: string
  userId: string
  name: string
  status: string
  provider?: string | null
  registrar?: string | null
  externalId?: string | null
  emailHosted?: boolean | null
  verification?: { verified: boolean; createdAt?: Date } | null
}

/** Proof categories, recorded in DomainLog metadata. */
// 'operator' = marked verified by a super admin for a support case (audited).
export type ControlMethod = 'registrar' | 'dns-txt' | 'nameservers' | 'website' | 'email-service' | 'operator'

/**
 * Platform evidence that `userId` already controls `name` (or a hostname
 * under it), without asking DNS: a VERIFIED website domain or an issued
 * certificate on one of their projects, a website's primary domain (it is
 * what the proxy serves, so it was verified to get there), or an email
 * service they already run on it. This is the backfill rule for rows that
 * were connected before claims had to be proven.
 */
export async function platformEvidence(userId: string, rawName: string): Promise<ControlMethod | null> {
  const name = normaliseDomainName(rawName)
  const site = await db.websiteDomain.findFirst({
    where: {
      OR: [{ domain: name }, { domain: { endsWith: `.${name}` } }],
      project: { userId },
      AND: [{ OR: [{ verified: true }, { sslStatus: 'issued' }] }],
    },
    select: { id: true },
  })
  if (site) return 'website'
  const primary = await db.project.findFirst({
    where: { userId, OR: [{ customDomain: name }, { customDomain: { endsWith: `.${name}` } }] },
    select: { id: true, websiteDomains: { select: { domain: true, verified: true } } },
  })
  // A customDomain is only trusted when no unverified WebsiteDomain row says
  // otherwise (newer flows always create one; legacy rows have none).
  if (primary && !primary.websiteDomains.some((w) => !w.verified && (w.domain === name || w.domain.endsWith(`.${name}`)))) {
    return 'website'
  }
  const service = await db.emailService.findFirst({ where: { userId, domain: name }, select: { id: true } })
  if (service) return 'email-service'
  return null
}

/** Does any OTHER account reference this zone (website or domain row)? */
export async function zoneReferencedByOtherAccount(userId: string, rawName: string): Promise<boolean> {
  const name = normaliseDomainName(rawName)
  const [site, row] = await Promise.all([
    db.websiteDomain.findFirst({
      where: {
        OR: [{ domain: name }, { domain: { endsWith: `.${name}` } }],
        project: { userId: { not: userId } },
      },
      select: { id: true },
    }),
    db.domain.findFirst({
      where: { name, userId: { not: userId }, status: { not: 'deleted' } },
      select: { id: true },
    }),
  ])
  return Boolean(site || row)
}

/** True when the row is registrar-managed or its claim was proven. */
export function isVerifiedRow(row: ClaimRow): boolean {
  if (row.status === 'deleted') return false
  if (isRegistrarManaged(row)) return true
  return Boolean(row.verification?.verified) && row.status === 'active'
}

/**
 * Whether the row is ownership in the panel's eyes. Legacy external rows
 * (active, no verification row: connected before claims were proven) count
 * only with platform evidence; the sweep backfills or downgrades them.
 */
export async function rowProvesOwnership(row: ClaimRow): Promise<boolean> {
  if (isVerifiedRow(row)) return true
  if (row.status !== 'active' || row.verification) return false
  return (await platformEvidence(row.userId, row.name)) !== null
}

/**
 * An unverified claim another account (or a buyer) may displace. Rows that
 * carry mail (mailboxes cascade with the row) are never displaced here.
 */
export async function isDisplaceableClaim(row: ClaimRow & { emailHosted?: boolean | null }): Promise<boolean> {
  if (row.status === 'deleted') return true
  if (isRegistrarManaged(row)) return false
  // Only claims made as "registered elsewhere" are displaceable; a row that
  // says it came from the registrar is left to reconciliation, never here.
  if (!CLAIM_PROVIDERS.includes((row.provider || '').toLowerCase())) return false
  if (row.emailHosted) return false
  if (await rowProvesOwnership(row)) return false
  const mailboxes = await db.emailMailbox.count({ where: { domainId: row.id } }).catch(() => 0)
  return mailboxes === 0
}

export interface DnsProbe {
  /** TXT values (chunks joined) at `host`; [] when none. */
  resolveTxt: (host: string) => Promise<string[]>
  /** True when the domain's parent delegation points at our nameservers. */
  delegatedToUs: (domain: string) => Promise<boolean>
}

const resolver = new dns.Resolver({ timeout: 3000, tries: 1 })

/** Tests set DOMAIN_VERIFY_DNS=off so no lookup leaves the machine. */
const dnsOff = () => process.env.DOMAIN_VERIFY_DNS === 'off'

export const liveDnsProbe: DnsProbe = {
  resolveTxt: async (host) => {
    if (dnsOff()) return []
    try {
      const rows = await resolver.resolveTxt(host)
      return rows.map((chunks) => chunks.join('').trim())
    } catch {
      return []
    }
  },
  delegatedToUs: async (domain) => {
    if (dnsOff()) return false
    try {
      const { checkNameserverDelegation } = await import('@/lib/dns-zones')
      return (await checkNameserverDelegation(domain)).delegated
    } catch {
      return false
    }
  },
}

export interface ControlProof {
  verified: boolean
  method?: ControlMethod
  reason?: string
}

/**
 * Prove `userId` controls `name` right now: the TXT challenge (at
 * _apsamo-verify.<name>, or the legacy apex form), platform evidence, or
 * delegation to our nameservers. Delegation only proves that SOMEONE on the
 * platform controls the zone, so it is accepted only while no other account
 * references it.
 */
export async function proveDomainControl(
  userId: string,
  rawName: string,
  opts: { code?: string | null; probe?: DnsProbe } = {}
): Promise<ControlProof> {
  const name = normaliseDomainName(rawName)
  const probe = opts.probe ?? liveDnsProbe
  const record = verificationRecord(userId, name)
  const accepted = new Set([record.value, ...(opts.code ? [opts.code.trim()] : [])])

  const evidence = await platformEvidence(userId, name)
  if (evidence) return { verified: true, method: evidence }

  const [atHost, atApex] = await Promise.all([probe.resolveTxt(record.host), probe.resolveTxt(name)])
  if (atHost.some((v) => accepted.has(v)) || atApex.some((v) => accepted.has(v))) {
    return { verified: true, method: 'dns-txt' }
  }

  if (await probe.delegatedToUs(name)) {
    if (!(await zoneReferencedByOtherAccount(userId, name))) return { verified: true, method: 'nameservers' }
    return {
      verified: false,
      reason: 'This domain points at our nameservers, but another account also references it. Add the TXT record to prove it is yours.',
    }
  }
  return {
    verified: false,
    reason: atHost.length
      ? 'A verification record exists but does not match. Check it was copied exactly.'
      : 'No verification record found yet. DNS changes can take a few minutes to appear.',
  }
}

/** Mark a claim verified (status active + verification row), idempotently. */
export async function markClaimVerified(domainId: string, userId: string, name: string, method: ControlMethod): Promise<void> {
  const code = verificationRecord(userId, name).value
  await db.$transaction([
    db.domain.update({ where: { id: domainId }, data: { status: 'active' } }),
    db.domainVerification.upsert({
      where: { domainId },
      create: { domainId, verificationCode: code, verified: true, verifiedAt: new Date() },
      update: { verified: true, verifiedAt: new Date() },
    }),
    db.domainLog.create({
      data: {
        domainId,
        userId,
        action: 'verify',
        status: 'success',
        message: `Ownership of ${name} verified (${method})`,
        metadata: JSON.stringify({ method }),
      },
    }),
  ])
}

export interface ClaimSweepResult {
  backfilled: number
  downgraded: number
  verified: number
  expired: number
}

/**
 * Keep claims honest. Safe and idempotent, never touches registrar-managed
 * rows, never deletes anything that carries mail:
 *   1. legacy active external rows with no verification row: platform
 *      evidence or our nameservers → verified; otherwise → pending_verification
 *      (with a challenge, so the owner can prove it);
 *   2. pending claims: re-checked (auto-verify once DNS is published);
 *   3. pending claims older than CLAIM_TTL_DAYS that still fail: removed.
 */
export async function sweepDomainClaims(
  opts: { now?: Date; probe?: DnsProbe; batch?: number } = {}
): Promise<ClaimSweepResult> {
  const now = opts.now ?? new Date()
  const probe = opts.probe ?? liveDnsProbe
  const batch = opts.batch ?? 25
  const out: ClaimSweepResult = { backfilled: 0, downgraded: 0, verified: 0, expired: 0 }

  const legacy = await db.domain.findMany({
    where: { status: 'active', verification: null, provider: { in: CLAIM_PROVIDERS } },
    select: { id: true, userId: true, name: true, status: true, provider: true, externalId: true },
    take: batch,
  })
  for (const row of legacy) {
    if (isRegistrarManaged(row)) continue
    const proof = await proveDomainControl(row.userId, row.name, { probe })
    if (proof.verified && proof.method) {
      await markClaimVerified(row.id, row.userId, row.name, proof.method)
      out.backfilled++
      continue
    }
    await db.$transaction([
      db.domain.update({ where: { id: row.id }, data: { status: 'pending_verification' } }),
      db.domainVerification.create({
        data: { domainId: row.id, verificationCode: verificationRecord(row.userId, row.name).value, verified: false },
      }),
      db.domainLog.create({
        data: {
          domainId: row.id,
          userId: row.userId,
          action: 'verify',
          status: 'pending',
          message: `Ownership of ${row.name} was never proven; verification is now required`,
        },
      }),
    ])
    out.downgraded++
  }

  const pending = await db.domain.findMany({
    where: { status: 'pending_verification', provider: { in: CLAIM_PROVIDERS }, verification: { verified: false } },
    select: {
      id: true, userId: true, name: true, status: true, provider: true, externalId: true, emailHosted: true,
      verification: { select: { verified: true, createdAt: true, verificationCode: true } },
    },
    orderBy: { updatedAt: 'asc' },
    take: batch,
  })
  const ttlMs = CLAIM_TTL_DAYS * 24 * 60 * 60 * 1000
  for (const row of pending) {
    if (isRegistrarManaged(row)) continue
    const proof = await proveDomainControl(row.userId, row.name, { probe, code: row.verification?.verificationCode })
    if (proof.verified && proof.method) {
      await markClaimVerified(row.id, row.userId, row.name, proof.method)
      out.verified++
      continue
    }
    const startedAt = row.verification?.createdAt ?? now
    if (now.getTime() - startedAt.getTime() > ttlMs && (await isDisplaceableClaim(row))) {
      await db.domain.delete({ where: { id: row.id } }).catch(() => {})
      out.expired++
    } else {
      // Rotate to the back of the queue.
      await db.domain.update({ where: { id: row.id }, data: { updatedAt: now } }).catch(() => {})
    }
  }
  return out
}
