/**
 * WP-CLI inside managed WordPress containers.
 *
 * The site runs the stock `wordpress:php*-apache` image, which has PHP but no
 * `wp` command, so customers could not use WP-CLI in the site's Terminal or in
 * cron jobs. Rather than build a custom image, the panel:
 *   1. downloads the official WP-CLI phar ONCE per server, pinned to a version
 *      and checked against its published SHA-512 (WP_CLI_SHA512 below);
 *   2. copies it into each running WordPress container with `docker cp`
 *      (no restart, no downtime), with a `wp` wrapper in /usr/local/bin.
 * A recreated container loses the copy; the server health sweep (every 10
 * minutes) and every WordPress deploy put it back.
 *
 * The wrapper runs WP-CLI as www-data — the user Apache runs WordPress as —
 * so files it writes (plugins, uploads, cache) keep the right owner, and
 * nobody needs --allow-root. It defaults --path to the WordPress root.
 */
import { db } from '@/lib/db'
import { exec, shellQuote, withConnection, isServerInDemoMode } from './ssh'
import { getServerCredentials } from './provisioner'
import { isWordPressSite } from '@/lib/site-type'

export const WP_CLI_VERSION = '3.0.1'
/** SHA-512 of wp-cli-3.0.1.phar, as published with the release. */
export const WP_CLI_SHA512 =
  '1483f4d6e463633adf961044b8dee3d231e74a5b44351cc37705ae42d48314262bd8f026218347211fab8b515d270f678d9665b97359de90c050403c70b6b66d'
export const WP_CLI_URL = `https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar`

/** Where the verified phar is kept on each server. */
export const HOST_TOOLS_DIR = '/opt/deployhub/tools/wp-cli'
export const HOST_PHAR = `${HOST_TOOLS_DIR}/wp-cli-${WP_CLI_VERSION}.phar`
const HOST_WRAPPER = `${HOST_TOOLS_DIR}/wp`

/** Inside the container. The version in the file name tells an old copy apart. */
export const CONTAINER_PHAR = `/usr/local/lib/wp-cli-${WP_CLI_VERSION}.phar`
export const CONTAINER_WRAPPER = '/usr/local/bin/wp'

/**
 * The `wp` command in the container. As root (Terminal, cron) it re-runs
 * itself as www-data; arguments pass through untouched ("$@", never
 * re-split). --path is added unless the caller gave one.
 */
export function wpWrapperScript(): string {
  return [
    '#!/bin/sh',
    '# WP-CLI, installed by Apsamo Panel. Runs as the web server user.',
    `PHAR=${CONTAINER_PHAR}`,
    'export WP_CLI_CACHE_DIR="${WP_CLI_CACHE_DIR:-/tmp/wp-cli-cache}"',
    'if [ "$(id -u)" = "0" ]; then',
    '  exec su -s /bin/sh www-data -c \'exec /usr/local/bin/wp "$@"\' -- wp "$@"',
    'fi',
    'case " $* " in',
    '  *" --path="*) exec php "$PHAR" "$@" ;;',
    '  *) exec php "$PHAR" --path=/var/www/html "$@" ;;',
    'esac',
    '',
  ].join('\n')
}

/**
 * Shell that makes sure the verified phar and the wrapper exist on the host.
 * Downloads to a temporary name and only moves it into place when the
 * checksum matches, so a bad download is never used.
 */
export function hostInstallScript(): string {
  const dir = shellQuote(HOST_TOOLS_DIR)
  const phar = shellQuote(HOST_PHAR)
  const wrapper = shellQuote(HOST_WRAPPER)
  const tmp = shellQuote(`${HOST_PHAR}.download`)
  // printf '%s' keeps the wrapper byte-for-byte (no escapes interpreted).
  return [
    `mkdir -p ${dir}`,
    `if ! echo ${shellQuote(`${WP_CLI_SHA512}  ${HOST_PHAR}`)} | sha512sum -c --status 2>/dev/null; then`,
    `  curl -fsSL --max-time 120 -o ${tmp} ${shellQuote(WP_CLI_URL)} || { rm -f ${tmp}; echo download-failed; exit 1; }`,
    `  if echo ${shellQuote(`${WP_CLI_SHA512}  ${HOST_PHAR}.download`)} | sha512sum -c --status; then mv -f ${tmp} ${phar}; else rm -f ${tmp}; echo checksum-mismatch; exit 1; fi`,
    `fi`,
    `printf '%s' ${shellQuote(wpWrapperScript())} > ${wrapper}.new && chmod 0755 ${wrapper}.new && mv -f ${wrapper}.new ${wrapper}`,
    `echo ready`,
  ].join('\n')
}

/** Shell that copies WP-CLI into a container unless this version is already there. */
export function containerInstallScript(container: string): string {
  const c = shellQuote(container)
  return [
    `if docker exec ${c} sh -c ${shellQuote(`test -f ${CONTAINER_PHAR} && test -x ${CONTAINER_WRAPPER}`)} 2>/dev/null; then echo present; exit 0; fi`,
    `docker cp ${shellQuote(HOST_PHAR)} ${c}:${CONTAINER_PHAR}`,
    `docker cp ${shellQuote(HOST_WRAPPER)} ${c}:${CONTAINER_WRAPPER}`,
    // Old versions' phars are removed so the copy does not pile up.
    `docker exec ${c} sh -c ${shellQuote(`chmod 0644 ${CONTAINER_PHAR}; chmod 0755 ${CONTAINER_WRAPPER}; for f in /usr/local/lib/wp-cli-*.phar; do [ "$f" = ${CONTAINER_PHAR} ] || rm -f "$f"; done; php ${CONTAINER_PHAR} --version --allow-root`)}`,
  ].join(' && ')
}

type Client = Parameters<typeof exec>[0]

/** Install WP-CLI into one running container. Returns false (never throws) on failure. */
export async function ensureWpCliInContainer(client: Client, container: string): Promise<boolean> {
  try {
    const host = await exec(client, hostInstallScript(), { timeoutMs: 180000 })
    if (host.exitCode !== 0 || !host.stdout.includes('ready')) {
      console.error(`[wp-cli] could not prepare WP-CLI on the server: ${(host.stdout + host.stderr).trim().slice(-200)}`)
      return false
    }
    const r = await exec(client, containerInstallScript(container), { timeoutMs: 60000 })
    if (r.exitCode !== 0) {
      console.error(`[wp-cli] could not add WP-CLI to ${container}: ${(r.stdout + r.stderr).trim().slice(-200)}`)
      return false
    }
    return true
  } catch (err) {
    console.error(`[wp-cli] ${container}: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * Make sure every running WordPress site on a server has WP-CLI. Cheap when
 * nothing is missing (one `test` per container). Never throws.
 */
export async function ensureWpCliOnServer(serverId: string): Promise<{ sites: number; installed: number; failed: number }> {
  const out = { sites: 0, installed: 0, failed: 0 }
  try {
    const server = await db.server.findUnique({ where: { id: serverId } })
    if (!server || isServerInDemoMode(server)) return out
    const projects = await db.project.findMany({
      where: { serverId, status: 'running', containerName: { not: null } },
      select: { containerName: true, deploymentMethod: true, stack: true, framework: true, deploymentSource: true, sourceProvider: true, repoUrl: true },
    })
    const sites = projects.filter((p) => isWordPressSite(p) && p.containerName)
    if (sites.length === 0) return out
    out.sites = sites.length
    const creds = await getServerCredentials(serverId)
    await withConnection(creds, async (client) => {
      for (const s of sites) {
        const ok = await ensureWpCliInContainer(client, s.containerName!)
        if (ok) out.installed++
        else out.failed++
      }
    })
  } catch (err) {
    console.error(`[wp-cli] server ${serverId}: ${err instanceof Error ? err.message : String(err)}`)
  }
  return out
}
