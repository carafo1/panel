/**
 * Read a website's PHP error log from its server (see lib/php-error-log for
 * where the errors are and how lines are shaped).
 *
 * Isolation: everything is derived from the one Project row the route has
 * already authorised — its own deploy folder and its own container name.
 * Nothing the customer sends becomes part of a path or a command except the
 * line count (an integer). The log file sits in a folder the site's
 * container can write, so it is read through the symlink-aware confinement
 * guard (a planted link to another site's files, or the host's, is refused).
 */
import { db } from '@/lib/db'
import { phpSiteKind } from '@/lib/php-settings'
import {
  MAX_DOWNLOAD_LINES,
  demoPhpErrorLines,
  filterLines,
  isPhpErrorLine,
  lastLines,
  splitLogLines,
  type PhpLogSource,
} from '@/lib/php-error-log'
import { exec, withConnection, isServerInDemoMode } from './ssh'
import { getServerCredentials } from './provisioner'
import { confinementGuardScript, guardFailureMessage } from './path-confine'

export class PhpErrorLogError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'PhpErrorLogError'
  }
}

export interface PhpErrorLog {
  source: PhpLogSource
  lines: string[]
  /** Lines that matched the search (before the line limit). */
  matched: number
  lineLimit: number
  query: string | null
  fetchedAt: string
  /** A short explanation for the customer (empty state, where errors come from). */
  note: string | null
}

const SCAN_LINES = 5000
const SCAN_LINES_SEARCH = 20000
const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

function q(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

/**
 * Over 10 MB the log is renamed to php-errors.log.1 (one generation kept).
 * Renames and removes only: neither follows a link the container planted.
 */
function rotateCommand(file: string): string {
  return `if [ -f ${q(file)} ] && [ ! -L ${q(file)} ] && [ "$(stat -c %s ${q(file)})" -gt 10485760 ]; then rm -f -- ${q(file + '.1')}; mv -f -- ${q(file)} ${q(file + '.1')}; fi`
}

export async function readPhpErrorLog(
  projectId: string,
  opts: { lines: number; query: string | null }
): Promise<PhpErrorLog> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      deploymentMethod: true,
      stack: true,
      framework: true,
      deployPath: true,
      containerName: true,
      serverId: true,
      server: { select: { sshHost: true, sshPrivateKey: true, sshPassword: true } },
    },
  })
  if (!project) throw new PhpErrorLogError('Website not found.', 404)
  const kind = phpSiteKind(project)
  if (!kind) throw new PhpErrorLogError('This website does not run PHP, so it has no PHP error log.', 409)

  const lineLimit = Math.min(MAX_DOWNLOAD_LINES, Math.max(1, Math.trunc(opts.lines)))
  const shape = (source: PhpLogSource, all: string[], note: string | null): PhpErrorLog => {
    const matched = filterLines(all, opts.query)
    return {
      source,
      lines: lastLines(matched, lineLimit),
      matched: matched.length,
      lineLimit,
      query: opts.query,
      fetchedAt: new Date().toISOString(),
      note,
    }
  }

  if (isServerInDemoMode(project.server)) {
    return shape('demo', demoPhpErrorLines(), 'Sample errors: this website runs in demo mode, without a real server.')
  }
  if (!project.serverId || !project.deployPath || !project.containerName) {
    return shape('none', [], 'This website is not running on a server yet, so there is no PHP error log to show.')
  }
  if (!CONTAINER_NAME_RE.test(project.containerName)) {
    throw new PhpErrorLogError('The PHP error log could not be read for this website.', 500)
  }

  const scan = opts.query ? SCAN_LINES_SEARCH : Math.max(lineLimit, 500)
  const deployPath = project.deployPath.replace(/\/+$/, '')
  const containerName = project.containerName
  const creds = await getServerCredentials(project.serverId)

  try {
    return await withConnection(creds, async (client) => {
      if (kind === 'wordpress') {
        const file = `${deployPath}/logs/php-errors.log`
        const r = await exec(
          client,
          [
            confinementGuardScript(deployPath, file, 'read'),
            `if [ -f ${q(file)} ]; then echo APSAMO_FILE; tail -n ${scan} -- ${q(file)}; else echo APSAMO_NOFILE; fi`,
            rotateCommand(file),
          ].join('\n'),
          { timeoutMs: 30000 }
        )
        if (guardFailureMessage(r.exitCode)) {
          throw new PhpErrorLogError('The PHP error log could not be read safely (it is a link). Apply settings to recreate it.', 409)
        }
        if (r.stdout.startsWith('APSAMO_FILE')) {
          const lines = splitLogLines(r.stdout.slice(r.stdout.indexOf('\n') + 1))
          return shape('file', lines, lines.length ? null : 'No PHP errors have been logged. Good news.')
        }
      }
      // The container's stderr: Apache's error log (PHP sites, WordPress
      // before its log file exists) or PHP-FPM's (Laravel).
      const r = await exec(client, `docker logs --tail ${Math.max(scan, SCAN_LINES)} ${q(containerName)} 2>&1 >/dev/null`, {
        timeoutMs: 30000,
      })
      if (r.exitCode !== 0 && /No such container/i.test(r.stdout + r.stderr)) {
        return shape('none', [], 'The website is not running right now, so its PHP errors cannot be read. Start it, then refresh.')
      }
      const lines = splitLogLines(r.stdout).filter(isPhpErrorLine)
      const note =
        kind === 'wordpress'
          ? 'Showing PHP errors since the website last started. Apply settings once to keep a lasting error log.'
          : kind === 'laravel'
            ? 'Showing PHP errors since the website last started. Laravel’s own error log is storage/logs/laravel.log (open it in Files).'
            : 'Showing PHP errors since the website last started.'
      const empty = `No PHP errors since the website last started. ${note.replace(/^Showing PHP errors since the website last started\.\s*/, '')}`.trim()
      return shape('container', lines, lines.length ? note : empty)
    })
  } catch (err) {
    if (err instanceof PhpErrorLogError) throw err
    console.error(`[php-error-log ${projectId.slice(0, 8)}]`, err instanceof Error ? err.message : err)
    throw new PhpErrorLogError('The server could not be reached to read the PHP error log. Try again in a minute.', 502)
  }
}
