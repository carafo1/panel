/**
 * Settings → Platform: the parts of the platform an operator can change at
 * runtime (stored as AppSetting rows, additive keys), and a read-only view of
 * what is fixed by the environment.
 *
 *   platform.identity     brand name, support / billing email, legal company
 *                         details printed on invoices. Each empty field falls
 *                         back to the env value (lib/brand-config).
 *   platform.maintenance  { enabled, message, blockOrders, blockSignups }: a
 *                         banner for customers and, optionally, a stop on new
 *                         orders and sign-ups. Operators are never blocked.
 *
 * Nothing here returns a secret: integrations report configured / not
 * configured / unhealthy only.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isOperator } from '@/lib/roles'
import { BILLING_EMAIL, BRAND_DOMAIN, FROM_NAME, SUPPORT_EMAIL } from '@/lib/brand-config'
import { isValidEmail } from '@/lib/password-policy'

const IDENTITY_KEY = 'platform.identity'
const MAINTENANCE_KEY = 'platform.maintenance'
/** Read-through cache; writes in this process clear it at once. */
const CACHE_MS = 5_000

// ── Identity ──────────────────────────────────────────────────────────────

export interface PlatformIdentity {
  brandName: string
  supportEmail: string
  billingEmail: string
  legalName: string
  legalAddress: string
  taxId: string
}

export const IDENTITY_FIELDS: Array<{ key: keyof PlatformIdentity; max: number; email?: boolean; multiline?: boolean }> = [
  { key: 'brandName', max: 80 },
  { key: 'supportEmail', max: 120, email: true },
  { key: 'billingEmail', max: 120, email: true },
  { key: 'legalName', max: 120 },
  { key: 'legalAddress', max: 300, multiline: true },
  { key: 'taxId', max: 60 },
]

const EMPTY_IDENTITY: PlatformIdentity = { brandName: '', supportEmail: '', billingEmail: '', legalName: '', legalAddress: '', taxId: '' }

/** The env-driven defaults each identity field falls back to. */
export function identityDefaults(): PlatformIdentity {
  return { brandName: FROM_NAME, supportEmail: SUPPORT_EMAIL, billingEmail: BILLING_EMAIL, legalName: '', legalAddress: '', taxId: '' }
}

let identityCache: { at: number; value: PlatformIdentity } | null = null

async function readJson(key: string): Promise<Record<string, unknown> | null> {
  const row = await db.appSetting.findUnique({ where: { key } }).catch(() => null)
  if (!row?.value) return null
  try {
    const v = JSON.parse(row.value)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Only what an operator saved (empty strings = use the default). */
export async function savedIdentity(): Promise<PlatformIdentity> {
  if (identityCache && Date.now() - identityCache.at < CACHE_MS) return identityCache.value
  const raw = (await readJson(IDENTITY_KEY)) ?? {}
  const value = { ...EMPTY_IDENTITY }
  for (const f of IDENTITY_FIELDS) if (typeof raw[f.key] === 'string') value[f.key] = raw[f.key] as string
  identityCache = { at: Date.now(), value }
  return value
}

/** What the platform actually uses: saved values over env defaults. */
export async function effectiveIdentity(): Promise<PlatformIdentity> {
  const saved = await savedIdentity()
  const defaults = identityDefaults()
  const out = { ...defaults }
  for (const f of IDENTITY_FIELDS) if (saved[f.key]) out[f.key] = saved[f.key]
  return out
}

export class PlatformSettingsError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

export async function saveIdentity(input: unknown, userId: string): Promise<PlatformIdentity> {
  if (!input || typeof input !== 'object') throw new PlatformSettingsError('identity must be an object')
  const body = input as Record<string, unknown>
  const next = { ...EMPTY_IDENTITY }
  for (const f of IDENTITY_FIELDS) {
    const v = body[f.key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') throw new PlatformSettingsError(`${f.key} must be text`)
    // Control characters (but newlines in the address) have no place here.
    const clean = v.replace(f.multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, '').trim()
    if (clean.length > f.max) throw new PlatformSettingsError(`${f.key} must be at most ${f.max} characters`)
    if (clean && f.email && !isValidEmail(clean.toLowerCase())) throw new PlatformSettingsError(`${f.key} must be a valid email address`)
    next[f.key] = f.email ? clean.toLowerCase() : clean
  }
  await db.appSetting.upsert({
    where: { key: IDENTITY_KEY },
    create: { key: IDENTITY_KEY, value: JSON.stringify(next), updatedBy: userId },
    update: { value: JSON.stringify(next), updatedBy: userId },
  })
  identityCache = null
  return next
}

/** Seller block for invoice PDFs: legal name first, then the address and tax id lines. */
export async function invoiceSeller(): Promise<{ name: string; domain: string; email: string; lines: string[] }> {
  const id = await effectiveIdentity()
  const lines = [
    ...(id.legalName && id.legalName !== id.brandName ? [id.brandName] : []),
    ...id.legalAddress.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 4),
    ...(id.taxId ? [`Tax ID: ${id.taxId}`] : []),
  ]
  return { name: id.legalName || id.brandName, domain: BRAND_DOMAIN, email: id.billingEmail, lines }
}

// ── Maintenance mode ──────────────────────────────────────────────────────

export interface MaintenanceState {
  enabled: boolean
  message: string
  blockOrders: boolean
  blockSignups: boolean
  updatedAt: string | null
}

const MAINTENANCE_OFF: MaintenanceState = { enabled: false, message: '', blockOrders: false, blockSignups: false, updatedAt: null }
export const DEFAULT_MAINTENANCE_MESSAGE = 'We are doing scheduled maintenance. Your websites and email keep running.'

let maintenanceCache: { at: number; value: MaintenanceState } | null = null

export async function getMaintenance(): Promise<MaintenanceState> {
  if (maintenanceCache && Date.now() - maintenanceCache.at < CACHE_MS) return maintenanceCache.value
  const raw = await readJson(MAINTENANCE_KEY)
  const value: MaintenanceState = raw
    ? {
        enabled: raw.enabled === true,
        message: typeof raw.message === 'string' ? raw.message : '',
        blockOrders: raw.blockOrders === true,
        blockSignups: raw.blockSignups === true,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      }
    : MAINTENANCE_OFF
  maintenanceCache = { at: Date.now(), value }
  return value
}

export async function saveMaintenance(input: unknown, userId: string): Promise<MaintenanceState> {
  if (!input || typeof input !== 'object') throw new PlatformSettingsError('maintenance must be an object')
  const b = input as Record<string, unknown>
  const bool = (k: string) => {
    if (b[k] === undefined) return false
    if (typeof b[k] !== 'boolean') throw new PlatformSettingsError(`${k} must be true or false`)
    return b[k] as boolean
  }
  const message = typeof b.message === 'string' ? b.message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''
  if (message.length > 300) throw new PlatformSettingsError('message must be at most 300 characters')
  const enabled = bool('enabled')
  const next: MaintenanceState = {
    enabled,
    message,
    // Blocking only means something while maintenance is on.
    blockOrders: enabled && bool('blockOrders'),
    blockSignups: enabled && bool('blockSignups'),
    updatedAt: new Date().toISOString(),
  }
  await db.appSetting.upsert({
    where: { key: MAINTENANCE_KEY },
    create: { key: MAINTENANCE_KEY, value: JSON.stringify(next), updatedBy: userId },
    update: { value: JSON.stringify(next), updatedBy: userId },
  })
  maintenanceCache = null
  return next
}

/** Drop the in-process caches (tests, and after a write from another route). */
export function clearPlatformSettingsCache() {
  identityCache = null
  maintenanceCache = null
}

/** What customers see (public): never more than the banner needs. */
export async function publicNotice() {
  const m = await getMaintenance()
  if (!m.enabled) return { maintenance: null }
  const id = await effectiveIdentity()
  return {
    maintenance: {
      message: m.message || DEFAULT_MAINTENANCE_MESSAGE,
      ordersPaused: m.blockOrders,
      signupsPaused: m.blockSignups,
      supportEmail: id.supportEmail,
    },
  }
}

/**
 * The maintenance stop for checkout and registration. Returns a 503 to send
 * back, or null to carry on. Operators are never blocked.
 */
export async function maintenanceBlock(kind: 'orders' | 'signups', role?: string | null): Promise<NextResponse | null> {
  if (isOperator(role)) return null
  const m = await getMaintenance()
  if (!m.enabled) return null
  if (kind === 'orders' && !m.blockOrders) return null
  if (kind === 'signups' && !m.blockSignups) return null
  const what = kind === 'orders' ? 'New orders are paused' : 'New sign-ups are paused'
  const detail = m.message || DEFAULT_MAINTENANCE_MESSAGE
  return NextResponse.json(
    { error: `${what} during maintenance. ${detail} Please try again later.`, code: 'MAINTENANCE' },
    { status: 503, headers: { 'Retry-After': '900' } }
  )
}
