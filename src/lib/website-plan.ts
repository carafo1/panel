/**
 * Which subscription sets a customer's website limit.
 * =====================================================
 *
 * Plans are not all web hosting: an email plan sells mailboxes on a domain and
 * includes no website. Picking "the newest live subscription" let a customer's
 * new email plan replace their hosting plan's website limit (or, with an email
 * plan alone, read as an unlimited-website plan).
 *
 * The rules, shared by the server's create check (lib/plan-limits), the usage
 * display (lib/usage, /api/usage) and the new-website wizard so they agree:
 *
 *   - Only a website-hosting plan (Plan.planType "hosting") sets website
 *     limits. Email and domain plans never change them.
 *   - Live means active, trialing or past_due, the newest such hosting
 *     subscription wins.
 *   - No live hosting plan means a website limit of 0: the customer cannot add
 *     a website until they buy one. Staff are never limited.
 *   - On a hosting plan, `projects` of 0 or null means unlimited.
 *
 * Pure and dependency-free: imported by client components and the server.
 */

/** Subscription statuses that still entitle the customer to their plan. */
export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ['active', 'trialing', 'past_due']

export type ProductType = 'hosting' | 'email' | 'domain'

/** Known email plan slugs, for rows created before Plan.planType existed. */
const LEGACY_EMAIL_SLUG = /(^email[-_])|([-_]email$)/i

/** The product family a plan belongs to. */
export function productTypeOf(plan: { planType?: string | null; slug?: string | null } | null | undefined): ProductType {
  const t = (plan?.planType || '').toLowerCase()
  if (t === 'email' || t === 'domain') return t
  if (plan?.slug && LEGACY_EMAIL_SLUG.test(plan.slug)) return 'email'
  return 'hosting'
}

/** Does this plan include websites? Only website-hosting plans do. */
export function isWebsitePlan(plan: { planType?: string | null; slug?: string | null } | null | undefined): boolean {
  return !!plan && productTypeOf(plan) === 'hosting'
}

export interface SubscriptionLike {
  status: string
  createdAt?: string | Date | null
  plan?: { planType?: string | null; slug?: string | null } | null
}

/**
 * The subscription that sets the website limit: the newest live one whose plan
 * is a website-hosting plan, or null when there is none.
 */
export function pickWebsiteSubscription<T extends SubscriptionLike>(subs: readonly T[] | null | undefined): T | null {
  const time = (s: T) => (s.createdAt ? new Date(s.createdAt).getTime() : 0)
  const live = (subs ?? []).filter((s) => LIVE_SUBSCRIPTION_STATUSES.includes(s.status) && isWebsitePlan(s.plan))
  if (live.length === 0) return null
  return live.reduce((newest, s) => (time(s) > time(newest) ? s : newest))
}

/**
 * The website limit a plan gives: null = unlimited, 0 = no websites (no
 * website plan at all), otherwise the number of websites.
 */
export function websiteLimitOf(plan: { projects?: number | null } | null | undefined): number | null {
  if (!plan) return 0
  const n = plan.projects
  return typeof n === 'number' && n > 0 ? n : null
}

/** What a customer without a website plan is told where they try to add one. */
export const NO_WEBSITE_PLAN_MESSAGE = "Your plan doesn't include websites. Upgrade to add one."

/** Machine-readable code sent with NO_WEBSITE_PLAN_MESSAGE. */
export const NO_WEBSITE_PLAN_CODE = 'no_website_plan'
