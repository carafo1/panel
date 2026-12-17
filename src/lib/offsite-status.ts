/**
 * Off-site backup status for Admin → Backups.
 *
 * The panel used to read only `.offsite-status.json`, written by the Google
 * Drive script (deploy/scripts/offsite-backup.sh). The platform's real
 * off-site copy is a nightly restic backup to Bunny storage
 * (/usr/local/sbin/apsamo-restic-daily, 04:15), which never wrote that file —
 * so the page said replication "never reported a result" while it ran fine
 * every night.
 *
 * Sources, newest successful one wins:
 *   1. `.offsite-restic-status.json` in BACKUP_DIR — written by
 *      deploy/scripts/apsamo-restic-status-hook.sh at the end of every restic
 *      run (success or failure);
 *   2. the restic log's last `===== RESTIC BACKUP SUCCESS: <iso> =====` line
 *      (OFFSITE_RESTIC_LOG, default /var/log/apsamo-backup/restic-daily.log),
 *      when the panel can read it — works before the hook is installed;
 *   3. `.offsite-status.json` from the Drive script.
 * A success older than OFFSITE_STALE_HOURS is reported as stale, not ok.
 */
import { promises as fs } from 'fs'
import path from 'path'

export const OFFSITE_STALE_HOURS = 36 // nightly job: more than a day and a half without one is broken
export const DEFAULT_RESTIC_LOG = '/var/log/apsamo-backup/restic-daily.log'
const LOG_TAIL_BYTES = 256 * 1024

export interface OffsiteStatus {
  state: string
  detail: string
  archive?: string
  remoteBytes?: number
  at?: string
  source?: 'restic-hook' | 'restic-log' | 'drive' | 'none'
}

const SUCCESS_LINE = /=====\s*RESTIC BACKUP SUCCESS:\s*(\S+)\s*=====/g

/** The time of the last SUCCESS marker in a restic log excerpt, or null. */
export function lastResticSuccess(logText: string): Date | null {
  let last: string | null = null
  for (const m of logText.matchAll(SUCCESS_LINE)) last = m[1]!
  if (!last) return null
  const d = new Date(last)
  return Number.isNaN(d.getTime()) ? null : d
}

async function readJson(file: string): Promise<OffsiteStatus | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && typeof parsed.state === 'string' ? (parsed as OffsiteStatus) : null
  } catch {
    return null
  }
}

async function readTail(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(file, 'r')
    const { size } = await handle.stat()
    const start = Math.max(0, size - LOG_TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    await handle.read(buf, 0, buf.length, start)
    return buf.toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

function ageHours(at: string | undefined, now: number): number | null {
  if (!at) return null
  const t = new Date(at).getTime()
  return Number.isNaN(t) ? null : (now - t) / 3_600_000
}

/** Combine the sources into one honest status. */
export function combineOffsiteStatus(
  candidates: OffsiteStatus[],
  now = Date.now()
): OffsiteStatus {
  // A job that says it is switched off (the Drive script with no Drive
  // connected) is not news when another off-site job is reporting.
  const active = candidates.filter((c) => c.state !== 'not_configured' && c.state !== 'disabled')
  const pool = active.length ? active : candidates
  const dated = pool.filter((c) => ageHours(c.at, now) !== null)
  if (dated.length === 0) {
    return (
      pool[0] ?? {
        state: 'unknown',
        detail:
          'No off-site job has reported a result yet. The nightly server-config backup (/usr/local/sbin/apsamo-config-backup, 04:15) reports here after its first run.',
        source: 'none',
      }
    )
  }
  // Newest report first; an older success does not hide a newer failure.
  dated.sort((a, b) => new Date(b.at!).getTime() - new Date(a.at!).getTime())
  const newest = dated[0]!
  const age = ageHours(newest.at, now)!
  if (newest.state === 'ok' && age > OFFSITE_STALE_HOURS) {
    return {
      ...newest,
      state: 'stale',
      detail: `The last successful off-site backup was ${Math.floor(age)}h ago — the nightly job may have stopped.`,
    }
  }
  return newest
}

export async function readOffsiteStatus(backupDir: string, now = Date.now()): Promise<OffsiteStatus> {
  const candidates: OffsiteStatus[] = []

  const hook = await readJson(path.join(backupDir, '.offsite-restic-status.json'))
  if (hook) candidates.push({ ...hook, source: 'restic-hook' })

  const log = await readTail(process.env.OFFSITE_RESTIC_LOG || DEFAULT_RESTIC_LOG)
  const success = log ? lastResticSuccess(log) : null
  if (success) {
    candidates.push({
      state: 'ok',
      detail: 'restic backup to off-site storage completed (from the restic log).',
      at: success.toISOString(),
      source: 'restic-log',
    })
  }

  const drive = await readJson(path.join(backupDir, '.offsite-status.json'))
  if (drive) candidates.push({ ...drive, source: 'drive' })

  return combineOffsiteStatus(candidates, now)
}
