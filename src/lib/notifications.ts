/**
 * In-app notifications, filtered by each customer's preferences
 * (Settings -> Notifications, stored in UserPreference).
 *
 * Categories:
 *   deployment  websites, deployments, backups, migrations
 *   domain      registrations, renewals, DNS, custom domains
 *   billing     invoices, payments, plan changes
 *   monitoring  uptime alerts (site down / back up)
 *   team        team invitations and membership
 *   security    sign-in, password, 2FA, email address — ALWAYS delivered
 *   account     everything else (welcome, support replies, admin notices) — always delivered
 *
 * A caller can name the category; otherwise it is inferred from the link the
 * notification points at. Billing EMAILS (receipts, failed payments,
 * suspension warnings) stay mandatory: they are transactional notices about
 * money; only their in-app copy follows the preference.
 */
import { db } from '@/lib/db'

export type NotificationCategory =
  | 'deployment'
  | 'domain'
  | 'billing'
  | 'monitoring'
  | 'team'
  | 'security'
  | 'account'

export interface NotificationPreferences {
  deploymentInApp: boolean
  deploymentEmail: boolean
  domainInApp: boolean
  billingInApp: boolean
  monitoringInApp: boolean
  monitoringEmail: boolean
  teamInApp: boolean
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  deploymentInApp: true,
  deploymentEmail: true,
  domainInApp: true,
  billingInApp: true,
  monitoringInApp: true,
  monitoringEmail: true,
  teamInApp: true,
}

export const PREFERENCE_KEYS = Object.keys(DEFAULT_NOTIFICATION_PREFERENCES) as (keyof NotificationPreferences)[]

/** Infer a category from the panel link (e.g. "/?tab=billing"). */
export function categoryFromLink(link?: string | null): NotificationCategory {
  if (!link) return 'account'
  let tab = ''
  try {
    tab = new URL(link, 'https://panel.invalid').searchParams.get('tab') || ''
  } catch {
    return 'account'
  }
  switch (tab) {
    case 'billing':
      return 'billing'
    case 'domains':
      return 'domain'
    case 'monitoring':
      return 'monitoring'
    case 'hosting':
    case 'deployments':
    case 'pipelines':
    case 'github':
    case 'email':
      return 'deployment'
    case 'teams':
      return 'team'
    default:
      return 'account'
  }
}

export async function getNotificationPreferences(userId: string): Promise<NotificationPreferences> {
  const row = await db.userPreference.findUnique({ where: { userId } }).catch(() => null)
  if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES }
  const out = { ...DEFAULT_NOTIFICATION_PREFERENCES }
  for (const k of PREFERENCE_KEYS) out[k] = row[k]
  return out
}

/** Pure decision, exported for tests. */
export function allowsInApp(prefs: NotificationPreferences, category: NotificationCategory): boolean {
  switch (category) {
    case 'deployment':
      return prefs.deploymentInApp
    case 'domain':
      return prefs.domainInApp
    case 'billing':
      return prefs.billingInApp
    case 'monitoring':
      return prefs.monitoringInApp
    case 'team':
      return prefs.teamInApp
    default:
      return true // security + account: mandatory
  }
}

/** Pure decision, exported for tests. Billing/security/account email is mandatory. */
export function allowsEmail(prefs: NotificationPreferences, category: NotificationCategory): boolean {
  switch (category) {
    case 'deployment':
      return prefs.deploymentEmail
    case 'monitoring':
      return prefs.monitoringEmail
    default:
      return true
  }
}

/** Should this customer get an email of this category? Fails open (sends) on a DB error. */
export async function wantsEmail(userId: string, category: NotificationCategory): Promise<boolean> {
  try {
    return allowsEmail(await getNotificationPreferences(userId), category)
  } catch {
    return true
  }
}

export async function createNotification(params: {
  userId: string
  title: string
  message: string
  type?: 'info' | 'success' | 'warning' | 'error'
  link?: string
  category?: NotificationCategory
}) {
  const category = params.category ?? categoryFromLink(params.link)
  if (category !== 'security' && category !== 'account') {
    const prefs = await getNotificationPreferences(params.userId)
    if (!allowsInApp(prefs, category)) return null
  }
  return db.notification.create({
    data: {
      userId: params.userId,
      // Bounded: titles/messages are sometimes built from user-chosen names.
      title: params.title.slice(0, 200),
      message: params.message.slice(0, 2000),
      type: params.type || 'info',
      link: params.link,
    },
  })
}
