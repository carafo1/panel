/**
 * WordPress users for WordPress websites
 * ======================================
 *
 * List, add, change the role of, set the password of and remove the users of
 * a customer's WordPress site, plus one-click sign-in to wp-admin as one of
 * its administrators. Runs WP-CLI exactly like lib/vps/wordpress.ts (runWp).
 *
 * Every change is checked here, on the server, twice:
 *   1. before anything runs, against the site's current roles and users
 *      (role must exist, ids must exist, the last administrator stays, the
 *      user receiving the content is not the one removed), and
 *   2. inside the WP-CLI script itself, right before the change (the last
 *      administrator and the reassign target are checked again), so two
 *      changes racing each other cannot remove the last administrator.
 *
 * Passwords: generated ones are returned once to the caller; typed ones are
 * never returned. Neither is logged or audited, and both are scrubbed from
 * any WP-CLI output (runWp secrets). Users are addressed by numeric id, so no
 * customer text reaches WP-CLI as a positional argument except the new
 * user's login and email, which are validated not to start with "-".
 *
 * In DEMO MODE (development only) the users live in memory.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { encrypt } from '@/lib/encryption'
import { isProduction } from '@/lib/demo-mode'
import { siteHostname } from '@/lib/site-address'
import { shellQuote, isVpsDemoMode } from './ssh'
import {
  loadSite,
  runWp,
  lastLine,
  parseJsonArray,
  publicSiteUrl,
  demoState,
  redactSecrets,
  buildParallelWpScript,
  SiteToolError,
  WP_USER_ACTIONS,
  forgetWordPressOverview,
  type WpUserAction,
  type Site,
} from './wordpress'
import {
  WP_SSO_PLUGIN,
  WP_SSO_PLUGIN_PATH,
  WP_SSO_QUERY_ARG,
  WP_SSO_TTL_SECONDS,
  WP_SSO_TRANSIENT_PREFIX,
} from './wordpress-sso-plugin'

// ─── Types ─────────────────────────────────────────────────────────────────

export interface WpUser {
  id: number
  login: string
  displayName: string
  email: string
  roles: string[]
  registered: string
  /** Multisite only: a network super admin (managed in Network Admin). */
  superAdmin?: boolean
}

export interface WpRole {
  role: string
  name: string
}

export interface WpUserList {
  demo: boolean
  users: WpUser[]
  total: number
  page: number
  perPage: number
  pages: number
  roles: WpRole[]
  /** Administrators on the whole site (not just this page). */
  adminCount: number
  /** The site is a WordPress multisite network (its main site's users are listed). */
  multisite: boolean
  /** One-click sign-in needs the site to have its own domain (HTTPS). */
  signInAvailable: boolean
}

export interface WpUserListQuery {
  page?: unknown
  perPage?: unknown
  role?: unknown
  search?: unknown
}

export interface WpUserActionInput {
  action: WpUserAction
  userId?: unknown
  login?: unknown
  email?: unknown
  role?: unknown
  displayName?: unknown
  /** Typed by the customer. Omitted: the panel generates one. */
  password?: unknown
  sendEmail?: unknown
  reassignTo?: unknown
}

export interface WpUserActionResult {
  ok: true
  demo: boolean
  message: string
  /** The WordPress user acted on. */
  user?: { id: number; login: string }
  /** Generated passwords only — shown once, never stored by the panel. */
  password?: string
  /** user_sign_in only: single-use, expires after `expiresInSeconds`. */
  signInUrl?: string
  expiresInSeconds?: number
  /** For the audit log: facts about the change, never a secret. */
  audit: Record<string, string | number | boolean | undefined>
}

// ─── Validation ────────────────────────────────────────────────────────────

/** New usernames: what WordPress accepts, and never starting with "-" (WP-CLI would read it as an option). */
export const NEW_LOGIN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,59}$/
/** Role keys as WordPress stores them (sanitize_key). */
export const ROLE_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/
const EMAIL = /^[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/
const CONTROL = /[\u0000-\u001f\u007f]/
export const PASSWORD_MIN = 12
export const PASSWORD_MAX = 128
export const PER_PAGE_DEFAULT = 50
const PER_PAGE_MAX = 100

export function needUserId(value: unknown, label = 'User'): number {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  if (!/^[1-9][0-9]{0,9}$/.test(s)) throw new SiteToolError(`${label} must be chosen from the list.`)
  const n = Number(s)
  if (!Number.isSafeInteger(n) || n > 2_147_483_647) throw new SiteToolError(`${label} must be chosen from the list.`)
  return n
}

export function needNewLogin(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (!NEW_LOGIN.test(v)) {
    throw new SiteToolError('Usernames are 1–60 characters: letters, numbers, dots, dashes, underscores or @, starting with a letter or number.')
  }
  return v
}

export function needEmail(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (!v || v.length > 100 || v.startsWith('-') || !EMAIL.test(v)) throw new SiteToolError('Enter a valid email address.')
  return v
}

/** A role key in the right shape. Whether the site has it is checked against `wp role list`. */
export function needRoleKey(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (!ROLE_KEY.test(v)) throw new SiteToolError('Choose a role from the list.')
  return v
}

export function needExistingRole(value: unknown, roles: WpRole[]): string {
  const v = needRoleKey(value)
  if (!roles.some((r) => r.role === v)) throw new SiteToolError(`The role “${v}” does not exist on this site.`)
  return v
}

export function needDisplayName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new SiteToolError('Display name must be text.')
  const v = value.trim()
  if (!v) return undefined
  if (v.length > 100) throw new SiteToolError('Display name is too long (100 characters max).')
  if (CONTROL.test(v) || /[<>]/.test(v)) throw new SiteToolError('Display name contains characters that are not allowed.')
  return v
}

/**
 * A password the customer typed. Quotes and backslashes are refused:
 * WordPress's sign-in form adds slashes before them, so a password stored
 * through WP-CLI with one of them would not work in wp-login.php.
 */
export function needTypedPassword(value: unknown): string {
  if (typeof value !== 'string') throw new SiteToolError('Enter a password.')
  if (value.length < PASSWORD_MIN) throw new SiteToolError(`Passwords must be at least ${PASSWORD_MIN} characters.`)
  if (value.length > PASSWORD_MAX) throw new SiteToolError(`Passwords must be at most ${PASSWORD_MAX} characters.`)
  if (CONTROL.test(value)) throw new SiteToolError('Passwords cannot contain line breaks or control characters.')
  if (value !== value.trim()) throw new SiteToolError('Passwords cannot start or end with a space.')
  if (/['"\\]/.test(value)) throw new SiteToolError('Passwords cannot contain quotes or backslashes — WordPress’s sign-in form changes them.')
  return value
}

/** 24 characters from 18 random bytes, URL-safe (same as reset_admin_password). */
export function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url')
}

export function normaliseListQuery(q: WpUserListQuery): { page: number; perPage: number; role: string | null; search: string | null } {
  const int = (v: unknown, def: number) => {
    const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
    return /^[0-9]{1,6}$/.test(s) ? Number(s) : def
  }
  const page = Math.max(1, Math.min(int(q.page, 1), 100_000))
  const perPage = Math.max(10, Math.min(int(q.perPage, PER_PAGE_DEFAULT), PER_PAGE_MAX))
  const roleRaw = typeof q.role === 'string' ? q.role.trim() : ''
  const role = roleRaw ? needRoleKey(roleRaw) : null
  const searchRaw = typeof q.search === 'string' ? q.search.trim() : ''
  if (searchRaw.length > 60) throw new SiteToolError('Search is too long (60 characters max).')
  if (searchRaw && (CONTROL.test(searchRaw) || /[*\\"]/.test(searchRaw))) throw new SiteToolError('Search contains characters that are not allowed.')
  return { page, perPage, role, search: searchRaw || null }
}

// ─── Rules (pure) ──────────────────────────────────────────────────────────

export interface UserSnapshot {
  id: number
  login: string
  roles: string[]
}

const isAdmin = (u: { roles: string[] }) => u.roles.includes('administrator')

/** Changing `target` to `newRole` must leave at least one administrator. */
export function checkRoleChange(target: UserSnapshot, newRole: string, adminIds: number[]): void {
  if (newRole === 'administrator' || !isAdmin(target)) return
  if (!adminIds.some((id) => id !== target.id)) {
    throw new SiteToolError(`${target.login} is the only administrator. Make another user an administrator first.`, 409)
  }
}

/** Removing `target` needs another existing user to receive its content, and must leave an administrator. */
export function checkDelete(target: UserSnapshot, reassign: UserSnapshot | null, adminIds: number[]): void {
  if (!reassign) throw new SiteToolError('Choose an existing user to receive this user’s posts and pages.', 400)
  if (reassign.id === target.id) throw new SiteToolError('The user receiving the content cannot be the user being removed.', 400)
  if (isAdmin(target) && !adminIds.some((id) => id !== target.id)) {
    throw new SiteToolError(`${target.login} is the only administrator and cannot be removed. Make another user an administrator first.`, 409)
  }
}

// ─── Scripts (WP-CLI) ──────────────────────────────────────────────────────

/** Read-only calls skip plugins and themes: faster and no plugin output in the JSON. */
const S = '--skip-plugins --skip-themes'

/** Exit codes the scripts use for refusals found on the server. */
export const EXIT = {
  lastAdmin: 93,
  noUser: 94,
  noReassign: 92,
  notAdmin: 89,
  link: 91,
  plugin: 90,
  token: 88,
} as const

/**
 * Fails (exit noUser) when user `id` does not exist; exits lastAdmin when it
 * is an administrator and no other administrator exists. Fails closed: if the
 * administrator count cannot be read, it counts as zero.
 */
export function lastAdminGuard(id: number): string {
  return [
    `r=$(wp user get ${id} --field=roles ${S} 2>/dev/null) || { echo APSAMO_NO_USER; exit ${EXIT.noUser}; }`,
    `if printf '%s\\n' "$r" | tr ',' '\\n' | tr -d ' ' | grep -qx administrator; then`,
    `  n=$(wp user list --role=administrator --format=count ${S} 2>/dev/null)`,
    `  case "$n" in ''|*[!0-9]*) n=0;; esac`,
    `  if [ "$n" -le 1 ]; then echo APSAMO_LAST_ADMIN; exit ${EXIT.lastAdmin}; fi`,
    `fi`,
  ].join('\n')
}

/**
 * Multisite or not, and the network's super admins. A single site prints
 * "single"; a network prints the super admins as JSON. (Checked on a real
 * network: the super admin is also an administrator of the main site, and
 * `wp user delete` there only removes a user from that site.)
 */
export const NETWORK_SECTION = `echo; echo '@@network'; if wp core is-installed --network ${S} 2>/dev/null; then wp super-admin list --format=json ${S} 2>/dev/null; else echo single; fi`

export interface NetworkInfo {
  multisite: boolean
  superAdmins: Set<string>
}

export function parseNetwork(text: string | undefined): NetworkInfo {
  const t = (text || '').trim()
  if (!t || t === 'single' || !t.includes('[')) return { multisite: false, superAdmins: new Set() }
  const logins = parseJsonArray<{ user_login?: unknown }>(t)
    .map((r) => String(r.user_login ?? ''))
    .filter(Boolean)
  return { multisite: true, superAdmins: new Set(logins) }
}

export function buildListScript(q: { page: number; perPage: number; role: string | null; search: string | null }): string {
  const filters = [q.role ? `--role=${shellQuote(q.role)}` : '', q.search ? `--search=${shellQuote(`*${q.search}*`)}` : '']
    .filter(Boolean)
    .join(' ')
  const f = filters ? ` ${filters}` : ''
  return buildParallelWpScript(
    [
      `echo; echo '@@roles'; wp role list --fields=role,name --format=json ${S} 2>/dev/null`,
      `echo; echo '@@users'; wp user list${f} --fields=ID,user_login,display_name,user_email,user_registered,roles --orderby=ID --order=ASC --number=${q.perPage} --paged=${q.page} --format=json ${S} 2>/dev/null`,
      `echo; echo '@@total'; wp user list${f} --format=count ${S} 2>/dev/null`,
      `echo; echo '@@admins'; wp user list --role=administrator --format=count ${S} 2>/dev/null`,
      NETWORK_SECTION,
    ],
    5
  )
}

/** Roles, the given users and the administrator ids, for the checks before a change. */
export function buildInspectScript(ids: number[]): string {
  const parts = [`echo '@@roles'; wp role list --fields=role,name --format=json ${S} 2>/dev/null`]
  if (ids.length) {
    parts.push(`echo; echo '@@users'; wp user list --include=${ids.join(',')} --fields=ID,user_login,roles --format=json ${S} 2>/dev/null`)
  }
  parts.push(`echo; echo '@@admins'; wp user list --role=administrator --field=ID ${S} 2>/dev/null`)
  parts.push(NETWORK_SECTION)
  return parts.join('\n')
}

export function buildCreateScript(u: {
  login: string
  email: string
  role: string
  password: string
  displayName?: string
  sendEmail?: boolean
}): string {
  return (
    `wp user create ${shellQuote(u.login)} ${shellQuote(u.email)} --role=${shellQuote(u.role)} --user_pass=${shellQuote(u.password)}` +
    (u.displayName ? ` --display_name=${shellQuote(u.displayName)}` : '') +
    (u.sendEmail ? ' --send-email' : '') +
    ' --porcelain'
  )
}

export function buildSetRoleScript(id: number, role: string): string {
  const change = `wp user set-role ${id} ${shellQuote(role)}`
  return role === 'administrator' ? change : `${lastAdminGuard(id)}\n${change}`
}

export function buildSetPasswordScript(id: number, password: string): string {
  return `wp user update ${id} --user_pass=${shellQuote(password)} --skip-email`
}

/** Name and / or email of an existing user. --skip-email: WordPress does not mail the old address. */
export function buildUpdateDetailsScript(id: number, d: { email?: string; displayName?: string }): string {
  if (!d.email && !d.displayName) throw new SiteToolError('Change the name or the email address first.')
  return (
    `wp user update ${id}` +
    (d.email ? ` --user_email=${shellQuote(d.email)}` : '') +
    (d.displayName ? ` --display_name=${shellQuote(d.displayName)}` : '') +
    ' --skip-email'
  )
}

export function buildDeleteScript(id: number, reassignTo: number): string {
  if (id === reassignTo) throw new SiteToolError('The user receiving the content cannot be the user being removed.')
  return [
    `wp user get ${reassignTo} --field=ID ${S} >/dev/null 2>&1 || { echo APSAMO_NO_REASSIGN; exit ${EXIT.noReassign}; }`,
    lastAdminGuard(id),
    `wp user delete ${id} --reassign=${reassignTo} --yes`,
  ].join('\n')
}

/**
 * Install/refresh the sign-in plugin (only rewritten when it changed), check
 * that the user is an administrator, store the token's hash for 60 seconds and
 * print the site address.
 */
export function buildSignInScript(id: number, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('bad token hash')
  const key = WP_SSO_TRANSIENT_PREFIX + hash.slice(0, 32)
  const b64 = Buffer.from(WP_SSO_PLUGIN, 'utf8').toString('base64')
  const dir = 'wp-content/mu-plugins'
  const php =
    `set_transient("${key}", array("h" => "${hash}", "u" => ${id}, "e" => time() + ${WP_SSO_TTL_SECONDS}), ${WP_SSO_TTL_SECONDS}); echo "APSAMO_TOKEN_SET";`
  return [
    // A link planted in wp-content would redirect the write elsewhere.
    `if [ -L wp-content ] || [ -L ${dir} ] || [ -L ${WP_SSO_PLUGIN_PATH} ]; then echo APSAMO_LINK; exit ${EXIT.link}; fi`,
    `mkdir -p ${dir} || exit ${EXIT.plugin}`,
    `t=${dir}/.apsamo-sso.tmp.$$`,
    `printf '%s' '${b64}' | base64 -d > "$t" || { rm -f "$t"; exit ${EXIT.plugin}; }`,
    `if cmp -s "$t" ${WP_SSO_PLUGIN_PATH}; then rm -f "$t"; else mv -f "$t" ${WP_SSO_PLUGIN_PATH} || { rm -f "$t"; exit ${EXIT.plugin}; }; fi`,
    `r=$(wp user get ${id} --field=roles ${S} 2>/dev/null) || { echo APSAMO_NO_USER; exit ${EXIT.noUser}; }`,
    `printf '%s\\n' "$r" | tr ',' '\\n' | tr -d ' ' | grep -qx administrator || { echo APSAMO_NOT_ADMIN; exit ${EXIT.notAdmin}; }`,
    `wp eval ${shellQuote(php)} ${S} | grep -q APSAMO_TOKEN_SET || exit ${EXIT.token}`,
    `echo; echo '@@siteurl'; wp option get siteurl ${S} 2>/dev/null`,
  ].join('\n')
}

// ─── Parsing ───────────────────────────────────────────────────────────────

export function parseSections(output: string): Record<string, string> {
  const sections: Record<string, string> = {}
  let current = ''
  for (const line of output.split('\n')) {
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) {
      current = m[1]
      sections[current] = ''
    } else if (current) {
      sections[current] += line + '\n'
    }
  }
  return sections
}

const splitRoles = (v: unknown) =>
  String(v ?? '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)

export function toWpUser(raw: Record<string, unknown>): WpUser {
  return {
    id: Number(raw.ID),
    login: String(raw.user_login ?? ''),
    displayName: String(raw.display_name ?? ''),
    email: String(raw.user_email ?? ''),
    roles: splitRoles(raw.roles),
    registered: String(raw.user_registered ?? ''),
  }
}

function parseRoles(text: string): WpRole[] {
  return parseJsonArray<{ role?: unknown; name?: unknown }>(text)
    .map((r) => ({ role: String(r.role ?? ''), name: String(r.name ?? r.role ?? '') }))
    .filter((r) => ROLE_KEY.test(r.role))
}

const intOf = (s: string | undefined) => {
  const m = /(\d+)\s*$/.exec((s || '').trim())
  return m ? Number(m[1]) : 0
}

// ─── Site lookup ───────────────────────────────────────────────────────────

/**
 * The site, refusing honestly when there is no running WordPress to talk
 * to. Production never simulates a site without a server.
 */
async function loadUserSite(projectId: string) {
  const { project, demo } = await loadSite(projectId)
  if (demo && isProduction() && !isVpsDemoMode()) {
    throw new SiteToolError('This website has no running container yet, so its WordPress users cannot be managed.', 409)
  }
  if (project.status === 'stopped' || project.status === 'creating' || (demo && project.status !== 'running')) {
    throw new SiteToolError('This website is not running, so WordPress cannot be reached. Start it from the Container tab and try again.', 409)
  }
  return { project, demo }
}

// ─── Demo-mode model (development only) ────────────────────────────────────

interface DemoUsers {
  users: WpUser[]
  nextId: number
  /** As the mu-plugin stores it: first 32 hex of sha256(token) → full hash, user id, expiry (ms). */
  sso: Map<string, { h: string; u: number; e: number }>
}
const demoUserSites = new Map<string, DemoUsers>()

const BASE_ROLES: WpRole[] = [
  { role: 'administrator', name: 'Administrator' },
  { role: 'editor', name: 'Editor' },
  { role: 'author', name: 'Author' },
  { role: 'contributor', name: 'Contributor' },
  { role: 'subscriber', name: 'Subscriber' },
]
const WOO_ROLES: WpRole[] = [
  { role: 'customer', name: 'Customer' },
  { role: 'shop_manager', name: 'Shop manager' },
]

function demoRoles(projectId: string): WpRole[] {
  // WooCommerce adds its roles when installed, as on a real site.
  const woo = demoState(projectId).plugins.some((p) => p.name === 'woocommerce')
  return woo ? [...BASE_ROLES, ...WOO_ROLES] : BASE_ROLES
}

function demoUsers(project: Site): DemoUsers {
  let s = demoUserSites.get(project.id)
  if (!s) {
    const u = (id: number, login: string, displayName: string, email: string, role: string, registered: string): WpUser => ({
      id,
      login,
      displayName,
      email,
      roles: [role],
      registered,
    })
    s = {
      users: [
        u(1, project.wpAdminUser || 'admin', project.wpAdminUser || 'admin', project.wpAdminEmail || 'admin@example.com', 'administrator', '2025-01-10 09:12:00'),
        u(2, 'maria.editor', 'Maria Lopez', 'maria@example.com', 'editor', '2025-03-02 14:40:11'),
        u(3, 'sam', 'Sam Carter', 'sam@example.com', 'author', '2025-06-18 08:05:47'),
        u(4, 'newsletter-fan', 'Lee Park', 'lee@example.com', 'subscriber', '2025-11-29 19:21:03'),
      ],
      nextId: 5,
      sso: new Map(),
    }
    demoUserSites.set(project.id, s)
  }
  return s
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

/**
 * Demo mode only: what the mu-plugin does when a sign-in link is opened
 * (single use, hash compared in constant time, expiry, administrator only).
 * Returns the signed-in user, or null when the link is refused.
 */
export function consumeDemoSignInToken(projectId: string, token: string, now = Date.now()): WpUser | null {
  const s = demoUserSites.get(projectId)
  if (!s || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
  const hash = sha256(token)
  const key = hash.slice(0, 32)
  const rec = s.sso.get(key)
  // Deleted before it is trusted, as in the plugin: a link works once.
  if (!rec || !s.sso.delete(key)) return null
  if (rec.h.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(rec.h), Buffer.from(hash)) || rec.e < now) return null
  const user = s.users.find((u) => u.id === rec.u)
  return user && isAdmin(user) ? user : null
}

// ─── List ──────────────────────────────────────────────────────────────────

export async function listWordPressUsers(projectId: string, query: WpUserListQuery = {}): Promise<WpUserList> {
  const q = normaliseListQuery(query)
  const { project, demo } = await loadUserSite(projectId)
  const signInAvailable = !!siteHostname(project)

  if (demo) {
    const s = demoUsers(project)
    const needle = q.search?.toLowerCase()
    const matching = s.users.filter(
      (u) =>
        (!q.role || u.roles.includes(q.role)) &&
        (!needle || [u.login, u.email, u.displayName].some((v) => v.toLowerCase().includes(needle)))
    )
    const total = matching.length
    return {
      demo: true,
      users: matching.slice((q.page - 1) * q.perPage, q.page * q.perPage),
      total,
      page: q.page,
      perPage: q.perPage,
      pages: Math.max(1, Math.ceil(total / q.perPage)),
      roles: demoRoles(projectId),
      adminCount: s.users.filter(isAdmin).length,
      multisite: false,
      signInAvailable,
    }
  }

  const { output } = await runWp(project, buildListScript(q), 90_000, [], { requireRunning: true })
  const sec = parseSections(output)
  if (!(sec.users || '').includes('[')) {
    throw new SiteToolError('WordPress did not respond — its database may be unreachable. Check the Databases and Container tabs.', 502)
  }
  const total = intOf(sec.total)
  const network = parseNetwork(sec.network)
  return {
    demo: false,
    users: parseJsonArray<Record<string, unknown>>(sec.users || '')
      .map(toWpUser)
      .map((u) => (network.superAdmins.has(u.login) ? { ...u, superAdmin: true } : u)),
    total,
    page: q.page,
    perPage: q.perPage,
    pages: Math.max(1, Math.ceil(total / q.perPage)),
    roles: parseRoles(sec.roles || ''),
    adminCount: intOf(sec.admins),
    multisite: network.multisite,
    signInAvailable,
  }
}

// ─── Actions ───────────────────────────────────────────────────────────────

interface SiteState {
  roles: WpRole[]
  users: Map<number, UserSnapshot>
  adminIds: number[]
  network: NetworkInfo
}

async function readState(project: Site, demo: boolean, ids: number[]): Promise<SiteState> {
  if (demo) {
    const s = demoUsers(project)
    return {
      roles: demoRoles(project.id),
      users: new Map(s.users.filter((u) => ids.includes(u.id)).map((u) => [u.id, { id: u.id, login: u.login, roles: [...u.roles] }])),
      adminIds: s.users.filter(isAdmin).map((u) => u.id),
      network: { multisite: false, superAdmins: new Set() },
    }
  }
  const { output } = await runWp(project, buildInspectScript(ids), 90_000, [], { requireRunning: true })
  const sec = parseSections(output)
  const roles = parseRoles(sec.roles || '')
  if (!roles.length) {
    throw new SiteToolError('WordPress did not respond — its database may be unreachable. Check the Databases and Container tabs.', 502)
  }
  const users = new Map<number, UserSnapshot>()
  for (const u of parseJsonArray<Record<string, unknown>>(sec.users || '').map(toWpUser)) {
    if (ids.includes(u.id)) users.set(u.id, { id: u.id, login: u.login, roles: u.roles })
  }
  const adminIds = (sec.admins || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+$/.test(l))
    .map(Number)
  return { roles, users, adminIds, network: parseNetwork(sec.network) }
}

/** Super admins are changed in WordPress Network Admin, not per site. */
function refuseSuperAdmin(state: SiteState, target: UserSnapshot, doing: string): void {
  if (state.network.multisite && state.network.superAdmins.has(target.login)) {
    throw new SiteToolError(
      `${target.login} is a super admin of this WordPress network, so ${doing} here would not take away their access. Change super admins in WordPress: My Sites → Network Admin → Users.`,
      409
    )
  }
}

function needUser(state: SiteState, id: number, label = 'This user'): UserSnapshot {
  const u = state.users.get(id)
  if (!u) throw new SiteToolError(`${label} no longer exists on this site. Refresh the list.`, 404)
  return u
}

/** WP-CLI refusals found by the scripts' own guards, as customer messages. */
function scriptRefusal(exitCode: number | null, output: string, target?: UserSnapshot): SiteToolError {
  switch (exitCode) {
    case EXIT.lastAdmin:
      return new SiteToolError(`${target?.login ?? 'This user'} is the only administrator. Make another user an administrator first.`, 409)
    case EXIT.noUser:
      return new SiteToolError('This user no longer exists on this site. Refresh the list.', 404)
    case EXIT.noReassign:
      return new SiteToolError('The user chosen to receive the content no longer exists. Refresh the list.', 409)
    case EXIT.notAdmin:
      return new SiteToolError('One-click sign-in is only for administrators.', 409)
    case EXIT.link:
      return new SiteToolError('The sign-in helper could not be installed: wp-content or wp-content/mu-plugins is a link.', 409)
    case EXIT.plugin:
      return new SiteToolError('The sign-in helper could not be installed in wp-content/mu-plugins. Check the folder’s permissions in the Files tab.', 422)
    case EXIT.token:
      return new SiteToolError('WordPress could not store the sign-in link. Try again.', 422)
    default:
      return new SiteToolError(`WordPress said: ${lastLine(output)}`, 422)
  }
}

export async function runWordPressUserAction(projectId: string, input: WpUserActionInput): Promise<WpUserActionResult> {
  if (!(WP_USER_ACTIONS as readonly string[]).includes(input.action)) throw new SiteToolError('Unknown action.')
  const a = input.action

  // Validate everything that does not need the site before touching it.
  const userId = a === 'user_create' ? 0 : needUserId(input.userId)
  const reassignTo = a === 'user_delete' ? needUserId(input.reassignTo, 'The user receiving the content') : 0
  if (a === 'user_delete' && reassignTo === userId) {
    throw new SiteToolError('The user receiving the content cannot be the user being removed.')
  }
  const login = a === 'user_create' ? needNewLogin(input.login) : ''
  const updateEmail = a === 'user_update' && input.email !== undefined && input.email !== null && input.email !== ''
  const email = a === 'user_create' || updateEmail ? needEmail(input.email) : ''
  const displayName = a === 'user_create' || a === 'user_update' ? needDisplayName(input.displayName) : undefined
  if (a === 'user_update' && !email && !displayName) throw new SiteToolError('Change the name or the email address first.')
  const roleKey = a === 'user_create' || a === 'user_set_role' ? needRoleKey(input.role) : ''
  const wantsPassword = a === 'user_create' || a === 'user_set_password'
  const typed = wantsPassword && input.password !== undefined && input.password !== null && input.password !== ''
  const password = wantsPassword ? (typed ? needTypedPassword(input.password) : generatePassword()) : ''
  const secrets = password ? [password] : []
  const sendEmail = a === 'user_create' && input.sendEmail === true

  const { project, demo } = await loadUserSite(projectId)
  const state = await readState(project, demo, [userId, reassignTo].filter(Boolean))

  let script = ''
  let message = ''
  let target: UserSnapshot | undefined
  const audit: WpUserActionResult['audit'] = {}
  let signIn: { token: string; hash: string } | undefined

  switch (a) {
    case 'user_create': {
      const role = needExistingRole(roleKey, state.roles)
      script = buildCreateScript({ login, email, role, password, displayName, sendEmail })
      message = `User ${login} added as ${role}.${sendEmail ? ' WordPress emailed them their sign-in details.' : ''}`
      Object.assign(audit, { login, role, sendEmail, passwordSource: typed ? 'typed' : 'generated' })
      break
    }
    case 'user_set_role': {
      target = needUser(state, userId)
      const role = needExistingRole(roleKey, state.roles)
      refuseSuperAdmin(state, target, 'changing their role')
      checkRoleChange(target, role, state.adminIds)
      script = buildSetRoleScript(userId, role)
      message = `${target.login} is now ${role}.`
      Object.assign(audit, { wpUserId: userId, login: target.login, from: target.roles.join(','), role })
      break
    }
    case 'user_set_password': {
      target = needUser(state, userId)
      script = buildSetPasswordScript(userId, password)
      message = typed ? `New password set for ${target.login}.` : `New password set for ${target.login}. Copy it now — it is not shown again.`
      Object.assign(audit, { wpUserId: userId, login: target.login, passwordSource: typed ? 'typed' : 'generated' })
      break
    }
    case 'user_update': {
      target = needUser(state, userId)
      script = buildUpdateDetailsScript(userId, { email: email || undefined, displayName })
      message = `Details of ${target.login} saved.`
      Object.assign(audit, { wpUserId: userId, login: target.login, emailChanged: !!email, nameChanged: !!displayName })
      break
    }
    case 'user_delete': {
      target = needUser(state, userId)
      const receiver = state.users.get(reassignTo) ?? null
      refuseSuperAdmin(state, target, 'removing them')
      checkDelete(target, receiver, state.adminIds)
      script = buildDeleteScript(userId, reassignTo)
      message = state.network.multisite
        ? `${target.login} removed from this site. Their content now belongs to ${receiver!.login}. Their network account stays; remove it in Network Admin if they should lose access to the network's other sites.`
        : `${target.login} removed. Their content now belongs to ${receiver!.login}.`
      Object.assign(audit, { wpUserId: userId, login: target.login, reassignTo, reassignLogin: receiver!.login })
      break
    }
    case 'user_sign_in': {
      target = needUser(state, userId)
      if (!isAdmin(target)) throw new SiteToolError('One-click sign-in is only for administrators.', 409)
      if (!siteHostname(project)) {
        throw new SiteToolError('One-click sign-in needs the website to have its own domain with HTTPS. Connect a domain first.', 409)
      }
      const token = crypto.randomBytes(32).toString('base64url')
      signIn = { token, hash: sha256(token) }
      secrets.push(token)
      script = buildSignInScript(userId, signIn.hash)
      message = `Signing you in to wp-admin as ${target.login}. The link works once, within ${WP_SSO_TTL_SECONDS} seconds.`
      Object.assign(audit, { wpUserId: userId, login: target.login })
      break
    }
  }

  let newId: number | undefined
  // WP-CLI output is never returned to the customer (it can list other users' data).
  let output = ''
  if (demo) {
    newId = applyDemo(project, a, { userId, reassignTo, login, email, displayName, role: roleKey, signInHash: signIn?.hash })
    output = redactSecrets(`[demo] ${script}`, secrets)
  } else {
    const r = await runWp(project, script, 120_000, secrets, { requireRunning: true })
    if (r.exitCode !== 0) throw scriptRefusal(r.exitCode, r.output, target)
    output = r.output
    if (a === 'user_create') newId = intOf(output.split('\n').filter((l) => /^\d+$/.test(l.trim())).pop())
  }

  // Keep the panel's copy of the site's admin password in step.
  if (a === 'user_set_password' && target && project.wpAdminUser && target.login === project.wpAdminUser) {
    await db.project.update({ where: { id: projectId }, data: { wpAdminPassword: encrypt(password) } })
  }
  // ...and of its admin email, shown on the site's overview.
  if (a === 'user_update' && email && target && project.wpAdminUser && target.login === project.wpAdminUser) {
    await db.project.update({ where: { id: projectId }, data: { wpAdminEmail: email } })
  }

  let signInUrl: string | undefined
  if (signIn) {
    const host = siteHostname(project)
    const base = demo ? (host ? `https://${host}` : null) : publicSiteUrl(parseSections(output).siteurl, host)
    if (!base || !/^https:\/\//i.test(base)) {
      throw new SiteToolError('One-click sign-in needs the website to use HTTPS. Its WordPress address does not start with https://.', 409)
    }
    signInUrl = `${base.replace(/\/+$/, '')}/wp-login.php?${WP_SSO_QUERY_ARG}=${signIn.token}`
  }

  // The WordPress tab lists the administrators: read them again next time.
  if (a !== 'user_sign_in') forgetWordPressOverview(projectId)

  return {
    ok: true,
    demo,
    message: demo ? `${message} (demo)` : message,
    user: target ? { id: target.id, login: target.login } : newId ? { id: newId, login } : undefined,
    password: wantsPassword && !typed ? password : undefined,
    signInUrl,
    expiresInSeconds: signIn ? WP_SSO_TTL_SECONDS : undefined,
    audit,
  }
}

function applyDemo(
  project: Site,
  a: WpUserAction,
  v: { userId: number; reassignTo: number; login: string; email: string; displayName?: string; role: string; signInHash?: string }
): number | undefined {
  const s = demoUsers(project)
  const find = (id: number) => s.users.find((u) => u.id === id)
  switch (a) {
    case 'user_create': {
      if (s.users.some((u) => u.login.toLowerCase() === v.login.toLowerCase())) {
        throw new SiteToolError('WordPress said: Error: Sorry, that username already exists!', 422)
      }
      if (s.users.some((u) => u.email.toLowerCase() === v.email.toLowerCase())) {
        throw new SiteToolError('WordPress said: Error: Sorry, that email address is already used!', 422)
      }
      const id = s.nextId++
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
      s.users.push({ id, login: v.login, displayName: v.displayName || v.login, email: v.email, roles: [v.role], registered: now })
      return id
    }
    case 'user_set_role':
      find(v.userId)!.roles = [v.role]
      return undefined
    case 'user_set_password':
      return undefined
    case 'user_update': {
      const u = find(v.userId)!
      if (v.email && s.users.some((o) => o.id !== u.id && o.email.toLowerCase() === v.email.toLowerCase())) {
        throw new SiteToolError('WordPress said: Error: Sorry, that email address is already used!', 422)
      }
      if (v.email) u.email = v.email
      if (v.displayName) u.displayName = v.displayName
      return undefined
    }
    case 'user_delete':
      s.users.splice(s.users.indexOf(find(v.userId)!), 1)
      return undefined
    case 'user_sign_in':
      s.sso.set(v.signInHash!.slice(0, 32), { h: v.signInHash!, u: v.userId, e: Date.now() + WP_SSO_TTL_SECONDS * 1000 })
      return undefined
  }
}
