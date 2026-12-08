/**
 * Import leftovers
 * ================
 *
 * An imported site often carries files that must not stay in a public web
 * root: the old host's wp-config.php, backup archives and SQL dumps lying in
 * the top folder, and must-use plugins the previous host installed for its
 * own platform (Hostinger, Kinsta, GoDaddy, WP Engine, Bluehost …) that break
 * or phone home on another host. These helpers decide what to move aside and
 * build the shell to do it. Pure, so they can be unit tested.
 */

/** Archive and dump names that are leftovers when found in the web root's top folder. */
const TOP_LEVEL_LEFTOVER_RE =
  /\.(zip|tar|tgz|tar\.gz|tar\.bz2|tar\.xz|gz|bz2|xz|7z|rar|sql|sql\.gz|wpress|daf|bak|bk|imported)$/i

/** Copies of wp-config.php (wp-config.php.bak, wp-config.php.old, wp-config.php.imported …). */
const WP_CONFIG_COPY_RE = /^wp-config\.php\..+$/i

export function isTopLevelLeftover(name: string): boolean {
  if (!name || name.includes('/')) return false
  return TOP_LEVEL_LEFTOVER_RE.test(name) || WP_CONFIG_COPY_RE.test(name)
}

/**
 * Must-use plugins that belong to a previous hosting platform. Matched on the
 * file or folder name inside wp-content/mu-plugins.
 */
const HOST_MU_PLUGIN_RES: readonly RegExp[] = [
  /^hostinger[-_]/i, // Hostinger: hostinger-auto-updates.php, hostinger-preview-domain.php …
  /^hostinger(\.php)?$/i,
  /^kinsta-mu-plugins(\.php)?$/i, // Kinsta
  /^gd-system-plugin(\.php)?$/i, // GoDaddy
  /^wpengine-common$/i, // WP Engine
  /^wpe-/i,
  /^endurance-/i, // Bluehost / HostGator (Endurance)
  /^sso\.php$/i, // Bluehost single sign-on
  /^wp-stack-cache\.php$/i, // Pagely
  /^bluehost-/i,
]

export function isHostMuPlugin(name: string): boolean {
  return HOST_MU_PLUGIN_RES.some((re) => re.test(name))
}

/** Files other hosts drop into a site that must never be served. */
export const HOST_SCANNER_FILES: readonly string[] = ['monarx-analyzer.php']

/** Where reference copies of an import are kept, outside every web root. */
export function importReferenceDir(migrationRoot: string, migrationId: string): string {
  return `${migrationRoot.replace(/\/+$/, '')}/reference/${migrationId}`
}
