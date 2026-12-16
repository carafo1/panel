/**
 * WordPress management for WordPress websites
 * ===========================================
 *
 * Runs WP-CLI against the site's files exactly the way the installer does
 * (deployer.ts): a throwaway `wordpress:cli` container on the `deployhub`
 * network with the site mounted at /var/www/html, as uid 33 (www-data — the
 * user the apache image serves as, so files WP-CLI writes stay writable by
 * WordPress itself).
 *
 * Only a fixed set of actions exists, every name the customer supplies is
 * validated against a strict pattern and shell-quoted, and secrets are
 * scrubbed from anything returned. Arbitrary commands belong to the Terminal
 * tab, not here.
 *
 * In DEMO MODE (development only — production refuses to simulate servers)
 * the site is an in-memory model so the UI can be exercised end to end.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { encrypt } from '@/lib/encryption'
import { withConnection, exec, isServerInDemoMode, shellQuote } from './ssh'
import { getServerCredentials } from './provisioner'
import type { ProjectPermission } from '@/lib/project-access'
import { siteHostname, isPlatformHostname } from '@/lib/site-address'

/** WordPress's own siteurl, unless it is a retired platform address. */
export function publicSiteUrl(raw: string | undefined, host: string | null): string | null {
  const v = (raw || '').trim()
  if (v) {
    try {
      if (!isPlatformHostname(new URL(v).hostname)) return v
    } catch {
      /* not a URL — fall through */
    }
  }
  return host ? `https://${host}` : null
}

/** A refusal the customer can act on (bad input, not a WordPress site, …). */
export class SiteToolError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 402 | 404 | 409 | 422 | 502 = 400
  ) {
    super(message)
    this.name = 'SiteToolError'
  }
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface WpExtension {
  name: string
  title: string
  status: string // active | inactive | must-use | dropin | parent
  version: string
  update: string // available | none
  update_version: string
  /** Switched off when the site moved here (folder renamed); never offered for update. */
  switchedOffByMove?: boolean
}

/**
 * Plugins the migration switched off by renaming their folder to
 * `<slug>.apsamo-disabled` (lib/migration/wordpress disableCaching: caching
 * plugins of the old host). They must never be updated: an update installs
 * the plugin back under its original folder name, and because WordPress still
 * lists it as active, it switches itself on again.
 */
export const MOVE_DISABLED_SUFFIX = '.apsamo-disabled'

export function isSwitchedOffByMove(name: string): boolean {
  return name.endsWith(MOVE_DISABLED_SUFFIX)
}

/** Plugins as listed by WP-CLI, with the switched-off ones marked and their updates hidden. */
export function markSwitchedOffByMove(plugins: WpExtension[]): WpExtension[] {
  return plugins.map((p) => (isSwitchedOffByMove(p.name) ? { ...p, update: 'none', update_version: '', switchedOffByMove: true } : p))
}

/**
 * "Update all plugins", leaving out the ones switched off by the move. Pure
 * (unit-tested). The names come from WP-CLI on the site at run time.
 */
export function buildUpdateAllPluginsScript(): string {
  return [
    `ex=$(wp plugin list --field=name --skip-plugins --skip-themes 2>/dev/null | grep -F ${shellQuote(MOVE_DISABLED_SUFFIX)} | tr '\\n' ',' | sed 's/,$//')`,
    'if [ -n "$ex" ]; then wp plugin update --all --exclude="$ex"; else wp plugin update --all; fi',
  ].join('\n')
}

export interface WpOverview {
  demo: boolean
  coreVersion: string | null
  coreUpdate: string | null
  siteUrl: string | null
  adminUrl: string | null
  maintenance: boolean
  debug: boolean
  plugins: WpExtension[]
  themes: WpExtension[]
  admins: Array<{ user_login: string; user_email: string }>
  /** Set when WordPress didn't answer (e.g. database unreachable). */
  problem: string | null
}

export const WP_ACTIONS = [
  'plugin_activate',
  'plugin_deactivate',
  'plugin_update',
  'plugin_delete',
  'plugin_install',
  'plugins_update_all',
  'theme_activate',
  'theme_update',
  'theme_delete',
  'theme_install',
  'core_update',
  'maintenance_on',
  'maintenance_off',
  'debug_on',
  'debug_off',
  'cache_flush',
  'rewrite_flush',
  'search_replace',
  'reset_admin_password',
] as const
export type WpAction = (typeof WP_ACTIONS)[number]

export interface WpActionInput {
  action: WpAction
  slug?: string
  activate?: boolean
  from?: string
  to?: string
  dryRun?: boolean
  user?: string
}

export interface WpActionResult {
  ok: true
  demo: boolean
  message: string
  output?: string
  /** reset_admin_password only — shown to the customer once. */
  password?: string
  /** search_replace only. */
  replacements?: number
}

/** WordPress user management (lib/vps/wordpress-users.ts). */
export const WP_USER_ACTIONS = ['user_create', 'user_set_role', 'user_set_password', 'user_update', 'user_delete', 'user_sign_in'] as const
export type WpUserAction = (typeof WP_USER_ACTIONS)[number]

/**
 * Who may do what (lib/project-access permission ladder).
 *
 * WordPress users are accounts with credentials on the site, like FTP
 * accounts, mailboxes and the phpMyAdmin sign-in, so changing them (and the
 * one-click wp-admin sign-in) needs 'data', as those do. Listing them is
 * read-only and needs 'view' (the overview already shows administrators).
 */
export function wpActionPermission(action: WpAction | WpUserAction | 'user_list'): ProjectPermission {
  if (action === 'user_list') return 'view'
  if (action === 'reset_admin_password') return 'owner'
  if (action === 'search_replace') return 'data'
  if ((WP_USER_ACTIONS as readonly string[]).includes(action)) return 'data'
  return 'configure'
}

// ─── Validation ────────────────────────────────────────────────────────────

const SLUG = /^[a-z0-9][a-z0-9_-]{0,99}$/
const LOGIN = /^[A-Za-z0-9._@-]{1,60}$/

/**
 * The folder name of an installed plugin, as WP-CLI lists it. Wider than a
 * wordpress.org slug: folders may contain dots (e.g. a plugin switched off by
 * the move, "litespeed-cache.apsamo-disabled"). Never "..", never a path.
 */
const PLUGIN_NAME = /^[a-z0-9][a-z0-9_.-]{0,119}$/

function needInstalledPlugin(name: string | undefined): string {
  const s = (name || '').trim().toLowerCase()
  if (!PLUGIN_NAME.test(s) || s.includes('..')) throw new SiteToolError('Choose a plugin from the list.')
  return s
}

function needSlug(slug: string | undefined, what: 'plugin' | 'theme'): string {
  const s = (slug || '').trim().toLowerCase()
  if (!SLUG.test(s)) {
    throw new SiteToolError(`Enter a ${what} slug — lowercase letters, numbers and dashes, e.g. ${what === 'plugin' ? 'woocommerce' : 'twentytwentyfour'}.`)
  }
  return s
}

function needText(value: string | undefined, label: string): string {
  const v = (value ?? '').trim()
  if (!v) throw new SiteToolError(`${label} is required.`)
  if (v.length > 500) throw new SiteToolError(`${label} is too long (500 characters max).`)
  if (/[\r\n\0]/.test(v)) throw new SiteToolError(`${label} must be a single line.`)
  return v
}

// ─── Project lookup ────────────────────────────────────────────────────────

export async function loadSite(projectId: string) {
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) throw new SiteToolError('Website not found', 404)
  const isWp =
    project.deploymentMethod === 'wordpress' || project.stack === 'wordpress' || project.framework === 'wordpress'
  if (!isWp) throw new SiteToolError('This website is not a WordPress site.', 409)
  if (project.status === 'suspended') {
    throw new SiteToolError('This website is suspended. Pay the outstanding invoice from Billing to restore it.', 402)
  }
  const demo = !project.serverId || !project.server || isServerInDemoMode(project.server)
  if (!demo && (!project.deployPath || !project.containerName)) {
    throw new SiteToolError('This website has not been deployed yet.', 409)
  }
  return { project, demo }
}

export type Site = Awaited<ReturnType<typeof loadSite>>['project']

/** Exit code of runWp's container check when the site's container is not running. */
export const WP_NOT_RUNNING_EXIT = 97

/**
 * Run a WP-CLI shell script against the site. Throws SiteToolError on failure.
 *
 * `requireRunning` first checks that the site's own container is running and
 * refuses with an honest message when it is not (WP-CLI would otherwise run
 * against the files of a stopped site and fail with a database error).
 */
export async function runWp(
  site: Site,
  script: string,
  timeoutMs = 120_000,
  secrets: string[] = [],
  opts: { requireRunning?: boolean } = {}
) {
  const running = opts.requireRunning
    ? `[ "$(docker inspect -f '{{.State.Running}}' ${shellQuote(site.containerName!)} 2>/dev/null)" = true ] || exit ${WP_NOT_RUNNING_EXIT}; `
    : ''
  const cmd =
    running +
    `docker run --rm --network deployhub --user 33:33 ` +
    // The site container's volumes: WordPress core lives in its own
    // /var/www/html volume. Mounting only deployPath (wp-content + config)
    // left WP-CLI without core files, so every plugin, theme and user action
    // failed with "This does not seem to be a WordPress installation".
    `--volumes-from ${shellQuote(site.containerName!)} -w /var/www/html ` +
    // WordPress reads $_SERVER['HTTP_HOST'], which a CLI run lacks: PHP then
    // printed a warning into the output and the plugin/theme/admin lists
    // failed to parse (the tab showed them empty). PHP CLI takes $_SERVER
    // from the environment, so pass the site's host. Internal to this CLI run
    // only (a site without a domain falls back to its internal name, which
    // is never served).
    `-e HTTP_HOST=${shellQuote(site.customDomain || site.subdomain)} ` +
    `wordpress:cli sh -c ${shellQuote(script)}`
  let result: { stdout: string; stderr: string; exitCode: number | null }
  try {
    const creds = await getServerCredentials(site.serverId!)
    result = await withConnection(creds, (client) => exec(client, `${cmd} 2>&1`, { timeoutMs }))
  } catch (err) {
    console.error('[wordpress] could not reach the server:', (err as Error).message)
    throw new SiteToolError('The server could not be reached. Please try again.', 502)
  }
  if (opts.requireRunning && result.exitCode === WP_NOT_RUNNING_EXIT) {
    throw new SiteToolError('This website is not running, so WordPress cannot be reached. Start it from the Container tab and try again.', 409)
  }
  return { output: redactSecrets(`${result.stdout}${result.stderr}`, secrets).trim(), exitCode: result.exitCode }
}

/** Replace every secret in `text` with ***. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) if (s) out = out.split(s).join('***')
  return out
}

/** The last meaningful line of WP-CLI output, for an error message. */
export function lastLine(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean)
  const err = [...lines].reverse().find((l) => /^(Error|Warning):/i.test(l))
  return (err || lines[lines.length - 1] || 'WordPress reported an error').slice(0, 300)
}

/**
 * The JSON array in a WP-CLI section. Other output can precede it (PHP
 * notices start with a "[date]" bracket too), so each line that opens an
 * array is tried, not just the first "[" in the text.
 */
export function parseJsonArray<T>(text: string): T[] {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trimStart().startsWith('[')) continue
    try {
      const v = JSON.parse(lines.slice(i).join(String.fromCharCode(10)).trim())
      if (Array.isArray(v)) return v as T[]
    } catch {
      /* not this line: keep looking */
    }
  }
  return []
}

// ─── Demo-mode model (development only) ────────────────────────────────────

interface DemoWp {
  coreVersion: string
  maintenance: boolean
  debug: boolean
  plugins: WpExtension[]
  themes: WpExtension[]
}
const demoSites = new Map<string, DemoWp>()

export function demoState(projectId: string): DemoWp {
  let s = demoSites.get(projectId)
  if (!s) {
    const ext = (name: string, title: string, status: string, version: string, upd?: string): WpExtension => ({
      name,
      title,
      status,
      version,
      update: upd ? 'available' : 'none',
      update_version: upd || '',
    })
    s = {
      coreVersion: '6.6.2',
      maintenance: false,
      debug: false,
      plugins: [
        ext('akismet', 'Akismet Anti-spam', 'active', '5.3.3', '5.3.5'),
        ext('contact-form-7', 'Contact Form 7', 'active', '5.9.8'),
        ext('hello-dolly', 'Hello Dolly', 'inactive', '1.7.2'),
      ],
      themes: [
        ext('twentytwentyfour', 'Twenty Twenty-Four', 'active', '1.2'),
        ext('twentytwentythree', 'Twenty Twenty-Three', 'inactive', '1.4', '1.5'),
      ],
    }
    demoSites.set(projectId, s)
  }
  return s
}

// ─── Overview ──────────────────────────────────────────────────────────────

/**
 * Run shell sections in parallel waves of `wave`, printing their output in
 * the original order (each into its own temp file, then concatenated).
 */
export function buildParallelWpScript(sections: string[], wave = 4): string {
  const lines = ['D=$(mktemp -d 2>/dev/null || echo /tmp/apsamo-wp-$$); mkdir -p "$D"']
  sections.forEach((cmd, i) => {
    lines.push(`( ${cmd} ) > "$D/${i}" 2>/dev/null &`)
    if ((i + 1) % wave === 0 || i === sections.length - 1) lines.push('wait')
  })
  lines.push(`for i in ${sections.map((_, i) => i).join(' ')}; do cat "$D/$i"; done`)
  lines.push('rm -rf "$D"')
  return lines.join('\n')
}

export async function getWordPressOverview(projectId: string): Promise<WpOverview> {
  const { project, demo } = await loadSite(projectId)
  // The site's real domain only; null when none is connected.
  const host = siteHostname(project)

  if (demo) {
    const s = demoState(projectId)
    return {
      demo: true,
      coreVersion: s.coreVersion,
      coreUpdate: s.coreVersion === '6.7.1' ? null : '6.7.1',
      siteUrl: host ? `https://${host}` : null,
      adminUrl: host ? `https://${host}/wp-admin/` : null,
      maintenance: s.maintenance,
      debug: s.debug,
      plugins: markSwitchedOffByMove(s.plugins),
      themes: s.themes,
      admins: [{ user_login: project.wpAdminUser || 'admin', user_email: project.wpAdminEmail || 'admin@example.com' }],
      problem: null,
    }
  }

  // One container run for everything: sections are separated by @@markers.
  // Each marker is preceded by a bare `echo`: WP-CLI's --format=json output
  // has no trailing newline, so without it the next marker was glued to the
  // JSON ("…}]@@themes") and plugins, themes and admins all parsed as empty.
  //
  // Faster: sections run in two waves of four in parallel (every WP-CLI call
  // boots WordPress, and the update check waits on wordpress.org), and
  // read-only calls skip loading plugins and themes. Four at a time, not
  // eight, so a small container is not pushed towards its memory limit.
  const S = '--skip-plugins --skip-themes'
  const script = buildParallelWpScript(
    [
      "echo; echo '@@core'; wp core version 2>/dev/null",
      `echo; echo '@@update'; wp core check-update --format=json ${S} 2>/dev/null`,
      `echo; echo '@@siteurl'; wp option get siteurl ${S} 2>/dev/null`,
      "echo; echo '@@maint'; if wp maintenance-mode is-active >/dev/null 2>&1; then echo on; else echo off; fi",
      "echo; echo '@@debug'; wp config get WP_DEBUG --type=constant 2>/dev/null",
      `echo; echo '@@plugins'; wp plugin list --fields=name,title,status,version,update,update_version --format=json ${S} 2>/dev/null`,
      `echo; echo '@@themes'; wp theme list --fields=name,title,status,version,update,update_version --format=json ${S} 2>/dev/null`,
      `echo; echo '@@admins'; wp user list --role=administrator --fields=user_login,user_email --format=json ${S} 2>/dev/null`,
    ],
    4
  )
  const { output } = await runWp(project, script, 90_000)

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
  const updates = parseJsonArray<{ version: string }>(sections.update || '')
  const siteUrl = publicSiteUrl(sections.siteurl, host)
  const plugins = markSwitchedOffByMove(parseJsonArray<WpExtension>(sections.plugins || ''))
  const coreVersion = (sections.core || '').trim() || null

  return {
    demo: false,
    coreVersion,
    coreUpdate: updates[0]?.version || null,
    siteUrl,
    adminUrl: siteUrl ? `${siteUrl.replace(/\/+$/, '')}/wp-admin/` : null,
    maintenance: (sections.maint || '').trim() === 'on',
    debug: /^(1|true)$/i.test((sections.debug || '').trim()),
    plugins,
    themes: parseJsonArray<WpExtension>(sections.themes || ''),
    admins: parseJsonArray<{ user_login: string; user_email: string }>(sections.admins || ''),
    problem: !coreVersion
      ? 'WordPress files were not found in this website.'
      : !(sections.plugins || '').includes('[')
        ? 'WordPress did not respond — its database may be unreachable. Check the Databases and Container tabs.'
        : null,
  }
}

// ─── Remembered overview ──────────────────────────────────────────────────
//
// Reading the overview boots WordPress several times and asks wordpress.org
// for updates: 10–60 s. The last good reading is kept (per site, in this
// process) so the WordPress tab can show it at once and refresh behind it.
// Any change made through the panel forgets it; a generation counter keeps a
// reading that started before a change from being stored after it.

export const WP_OVERVIEW_MAX_AGE_MS = 30 * 60_000

export interface WpOverviewReading extends WpOverview {
  /** When WordPress was read (ISO). */
  checkedAt: string
  /** true: a remembered reading; the caller may ask for a fresh one. */
  cached: boolean
}

type OverviewStore = {
  readings: Map<string, { data: WpOverview; at: number }>
  inflight: Map<string, { gen: number; promise: Promise<{ data: WpOverview; at: number }> }>
  gen: Map<string, number>
}
const overviewStore: OverviewStore = ((globalThis as unknown as { __apsamoWpOverview?: OverviewStore }).__apsamoWpOverview ??= {
  readings: new Map(),
  inflight: new Map(),
  gen: new Map(),
})

/** Forget the remembered overview of a site (after anything that changes it). */
export function forgetWordPressOverview(projectId: string): void {
  overviewStore.gen.set(projectId, (overviewStore.gen.get(projectId) ?? 0) + 1)
  overviewStore.readings.delete(projectId)
  overviewStore.inflight.delete(projectId)
}

/**
 * The overview, remembered unless `fresh`. Simultaneous fresh reads of one
 * site share a single WP-CLI run. Readings that report a problem are not kept.
 */
export async function readWordPressOverview(projectId: string, opts: { fresh?: boolean } = {}): Promise<WpOverviewReading> {
  if (!opts.fresh) {
    const kept = overviewStore.readings.get(projectId)
    if (kept && Date.now() - kept.at < WP_OVERVIEW_MAX_AGE_MS) {
      return { ...kept.data, checkedAt: new Date(kept.at).toISOString(), cached: true }
    }
  }
  const gen = overviewStore.gen.get(projectId) ?? 0
  let run = overviewStore.inflight.get(projectId)
  if (!run || run.gen !== gen) {
    const promise = getWordPressOverview(projectId).then((data) => {
      const reading = { data, at: Date.now() }
      if ((overviewStore.gen.get(projectId) ?? 0) === gen) {
        if (data.problem) overviewStore.readings.delete(projectId)
        else overviewStore.readings.set(projectId, reading)
      }
      return reading
    })
    const entry = { gen, promise }
    run = entry
    overviewStore.inflight.set(projectId, entry)
    promise
      .finally(() => {
        if (overviewStore.inflight.get(projectId) === entry) overviewStore.inflight.delete(projectId)
      })
      .catch(() => {})
  }
  const { data, at } = await run.promise
  return { ...data, checkedAt: new Date(at).toISOString(), cached: false }
}

// ─── Actions ───────────────────────────────────────────────────────────────

export async function runWordPressAction(projectId: string, input: WpActionInput): Promise<WpActionResult> {
  if (!WP_ACTIONS.includes(input.action)) throw new SiteToolError('Unknown action.')
  try {
    return await runWordPressActionUncached(projectId, input)
  } finally {
    // Whatever happened, the next look at the tab reads WordPress again.
    if (!(input.action === 'search_replace' && input.dryRun)) forgetWordPressOverview(projectId)
  }
}

async function runWordPressActionUncached(projectId: string, input: WpActionInput): Promise<WpActionResult> {
  const { project, demo } = await loadSite(projectId)
  const a = input.action

  // Build the command (validates input) — also used to describe demo runs.
  let script = ''
  let message = ''
  let password: string | undefined
  let secrets: string[] = []
  switch (a) {
    case 'plugin_activate':
    case 'plugin_deactivate':
    case 'plugin_update': {
      const s = needInstalledPlugin(input.slug)
      const op = a.split('_')[1]
      if (op === 'update' && isSwitchedOffByMove(s)) {
        throw new SiteToolError(
          'This plugin was switched off when the site moved to Apsamo and is not updated: an update would switch it back on. Delete it if you no longer need it.',
          409
        )
      }
      script = `wp plugin ${op} ${shellQuote(s)}`
      message = `Plugin ${s} ${op === 'update' ? 'updated' : op + 'd'}.`
      break
    }
    case 'plugin_delete': {
      const s = needInstalledPlugin(input.slug)
      script = `wp plugin deactivate ${shellQuote(s)} >/dev/null 2>&1; wp plugin delete ${shellQuote(s)}`
      message = `Plugin ${s} deleted.`
      break
    }
    case 'plugin_install': {
      const s = needSlug(input.slug, 'plugin')
      script = `wp plugin install ${shellQuote(s)}${input.activate ? ' --activate' : ''}`
      message = `Plugin ${s} installed${input.activate ? ' and activated' : ''}.`
      break
    }
    case 'plugins_update_all':
      script = buildUpdateAllPluginsScript()
      message = 'All plugins updated.'
      break
    case 'theme_activate':
    case 'theme_update': {
      const s = needSlug(input.slug, 'theme')
      const op = a.split('_')[1]
      script = `wp theme ${op} ${shellQuote(s)}`
      message = `Theme ${s} ${op === 'update' ? 'updated' : 'activated'}.`
      break
    }
    case 'theme_delete': {
      const s = needSlug(input.slug, 'theme')
      script = `wp theme delete ${shellQuote(s)}`
      message = `Theme ${s} deleted.`
      break
    }
    case 'theme_install': {
      const s = needSlug(input.slug, 'theme')
      script = `wp theme install ${shellQuote(s)}${input.activate ? ' --activate' : ''}`
      message = `Theme ${s} installed${input.activate ? ' and activated' : ''}.`
      break
    }
    case 'core_update':
      script = 'wp core update && wp core update-db'
      message = 'WordPress updated.'
      break
    case 'maintenance_on':
    case 'maintenance_off':
      script = `wp maintenance-mode ${a === 'maintenance_on' ? 'activate' : 'deactivate'}`
      message = a === 'maintenance_on' ? 'Maintenance mode is on — visitors see a "briefly unavailable" page.' : 'Maintenance mode is off.'
      break
    case 'debug_on':
    case 'debug_off':
      script = `wp config set WP_DEBUG ${a === 'debug_on' ? 'true' : 'false'} --raw --type=constant`
      message = a === 'debug_on' ? 'Debug mode is on. Turn it off again when you are done — it can show errors to visitors.' : 'Debug mode is off.'
      break
    case 'cache_flush':
      script = 'wp cache flush && wp transient delete --expired'
      message = 'Cache cleared.'
      break
    case 'rewrite_flush':
      script = 'wp rewrite flush --hard'
      message = 'Permalinks regenerated.'
      break
    case 'search_replace': {
      const from = needText(input.from, 'Text to find')
      const to = needText(input.to, 'Replacement')
      if (from === to) throw new SiteToolError('The text to find and its replacement are the same.')
      // A value starting with "-" would be read by WP-CLI as an option
      // (e.g. --require=/path/to/file.php runs that PHP file).
      if (from.startsWith('-') || to.startsWith('-')) {
        throw new SiteToolError('The text to find and its replacement cannot start with "-".')
      }
      script =
        `wp search-replace ${shellQuote(from)} ${shellQuote(to)} --all-tables-with-prefix --skip-columns=guid ` +
        `--format=count${input.dryRun ? ' --dry-run' : ''}`
      message = input.dryRun ? 'Preview only — nothing was changed.' : 'Replaced.'
      break
    }
    case 'reset_admin_password': {
      const login = (input.user || project.wpAdminUser || 'admin').trim()
      if (!LOGIN.test(login)) throw new SiteToolError('Invalid WordPress username.')
      password = crypto.randomBytes(18).toString('base64url')
      secrets = [password]
      script = `wp user update ${shellQuote(login)} --user_pass=${shellQuote(password)} --skip-email`
      message = `New password set for ${login}. Copy it now — it is not shown again.`
      break
    }
  }

  if (demo) {
    const r = applyDemo(projectId, input)
    if (a === 'reset_admin_password') {
      await db.project.update({ where: { id: projectId }, data: { wpAdminPassword: encrypt(password!) } })
    }
    return { ok: true, demo: true, message: `${message} (demo)`, output: `[demo] wp: ${script.replace(password || '\0', '***')}`, password, ...r }
  }

  const { output, exitCode } = await runWp(project, script, a === 'core_update' || a === 'plugins_update_all' ? 300_000 : 120_000, secrets)
  if (exitCode !== 0) throw new SiteToolError(`WordPress said: ${lastLine(output)}`, 422)

  if (a === 'reset_admin_password') {
    await db.project.update({ where: { id: projectId }, data: { wpAdminPassword: encrypt(password!) } })
  }
  let replacements: number | undefined
  if (a === 'search_replace') {
    replacements = Number(output.split('\n').map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).pop() ?? 0)
    message = input.dryRun ? `${replacements} change(s) would be made. Nothing was changed yet.` : `${replacements} change(s) made.`
  }
  return { ok: true, demo: false, message, output: output.slice(-4000), password, replacements }
}

function applyDemo(projectId: string, input: WpActionInput): { replacements?: number } {
  const s = demoState(projectId)
  const list = input.action.startsWith('theme') ? s.themes : s.plugins
  const find = () => list.find((x) => x.name === input.slug)
  const missing = () => {
    throw new SiteToolError(`WordPress said: Error: The '${input.slug}' ${input.action.startsWith('theme') ? 'theme' : 'plugin'} could not be found.`, 422)
  }
  switch (input.action) {
    case 'plugin_activate':
      ;(find() || missing())!.status = 'active'
      break
    case 'plugin_deactivate':
      ;(find() || missing())!.status = 'inactive'
      break
    case 'plugin_update':
    case 'theme_update': {
      const x = find() || missing()!
      if (x.update === 'available') {
        x.version = x.update_version
        x.update = 'none'
        x.update_version = ''
      }
      break
    }
    case 'plugins_update_all':
      for (const x of s.plugins) if (x.update === 'available' && !isSwitchedOffByMove(x.name)) Object.assign(x, { version: x.update_version, update: 'none', update_version: '' })
      break
    case 'plugin_delete':
    case 'theme_delete': {
      const x = find() || missing()!
      if (input.action === 'theme_delete' && x.status === 'active') {
        throw new SiteToolError("WordPress said: Error: Can't delete the currently active theme.", 422)
      }
      list.splice(list.indexOf(x), 1)
      break
    }
    case 'plugin_install':
    case 'theme_install':
      if (!find()) {
        list.push({
          name: input.slug!,
          title: input.slug!.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          status: 'inactive',
          version: '1.0.0',
          update: 'none',
          update_version: '',
        })
      }
      if (input.activate) {
        if (input.action === 'theme_install') for (const t of s.themes) t.status = 'inactive'
        find()!.status = 'active'
      }
      break
    case 'theme_activate':
      find() || missing()
      for (const t of s.themes) t.status = t.name === input.slug ? 'active' : 'inactive'
      break
    case 'core_update':
      s.coreVersion = '6.7.1'
      break
    case 'maintenance_on':
    case 'maintenance_off':
      s.maintenance = input.action === 'maintenance_on'
      break
    case 'debug_on':
    case 'debug_off':
      s.debug = input.action === 'debug_on'
      break
    case 'search_replace':
      return { replacements: 3 }
  }
  return {}
}
