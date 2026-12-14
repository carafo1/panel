/**
 * Website backups started from a button (customer UI, operator console, bulk
 * actions) run in the background instead of inside the HTTP request.
 *
 * startBackupJob() creates the WebsiteBackup row at once with status
 * 'running' and returns its id; createBackup() then fills in that same row
 * (filename, size, completed | partial | failed) when the archive is done.
 * The UI polls GET /api/hosting/[id]/backups (or the console's website page)
 * and shows the row's progress and result.
 *
 * A row left 'running' by a panel restart is marked failed by the off-site
 * sweep (lib/offsite-backups runOffsiteSweep, after 3 h with no backup lock).
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { createBackup, isBackupRunning, type BackupType } from '@/lib/vps/backups'

export interface StartBackupResult {
  ok: boolean
  status: number
  backupId?: string
  error?: string
  code?: 'backup_running' | 'not_found'
}

/** Tests can await the background work. */
const inflight = new Map<string, Promise<void>>()
export function backupJobPromise(backupId: string): Promise<void> | undefined {
  return inflight.get(backupId)
}

export async function startBackupJob(
  projectId: string,
  opts: { type?: BackupType; note?: string | null; runner?: typeof createBackup } = {}
): Promise<StartBackupResult> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } })
  if (!project) return { ok: false, status: 404, error: 'Website not found', code: 'not_found' }
  const running =
    (await isBackupRunning(projectId)) ||
    (await db.websiteBackup.count({ where: { projectId, status: 'running', createdAt: { gt: new Date(Date.now() - 3 * 60 * 60 * 1000) } } })) > 0
  if (running) {
    return { ok: false, status: 409, error: 'A backup of this website is already running.', code: 'backup_running' }
  }

  const type = opts.type ?? 'manual'
  const note = opts.note ? opts.note.slice(0, 500) : null
  const row = await db.websiteBackup.create({
    data: {
      projectId,
      // Replaced by the real archive name when it is written.
      filename: `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}-running`,
      sizeBytes: 0,
      status: 'running',
      type,
      note,
    },
  })

  const run = opts.runner ?? createBackup
  const work = (async () => {
    try {
      const r = await run(projectId, { type, note: note ?? undefined, rowId: row.id, lockWaitMs: 0 })
      if (r.busy || (r.status === 'failed' && !r.id)) {
        // Nothing wrote the row (busy, disk guard, not deployed): close it.
        await db.websiteBackup.update({
          where: { id: row.id },
          data: { status: 'failed', note: (note ? `${note} — ${r.message}` : r.message).slice(0, 500) },
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'The backup could not be started.'
      await db.websiteBackup
        .update({ where: { id: row.id }, data: { status: 'failed', note: (note ? `${note} — ${msg}` : msg).slice(0, 500) } })
        .catch(() => {})
    }
  })().finally(() => inflight.delete(row.id))
  inflight.set(row.id, work)

  return { ok: true, status: 202, backupId: row.id }
}

/** One backup's state for polling. */
export async function backupJobState(projectId: string, backupId: string) {
  const r = await db.websiteBackup.findFirst({
    where: { id: backupId, projectId },
    select: { id: true, status: true, filename: true, sizeBytes: true, note: true, createdAt: true, offsiteStatus: true },
  })
  return r ? { ...r, sizeBytes: Number(r.sizeBytes) } : null
}
