/**
 * Daily automatic website backups.
 *
 * Customer websites had no automatic backups at all: every WebsiteBackup row
 * was a manual one, and "Scheduled" in the create dialog only labelled a
 * one-off. This takes one backup per running website per day, through the
 * same createBackup() as a manual backup (type 'scheduled'), so the archive,
 * database dumps, retention (pruneBackups) and copies to the customer's own
 * destinations all behave exactly as they do for a manual backup.
 *
 * When: a quiet window in SERVER-LOCAL time. Each site gets a stable slot
 * between 02:00 and 03:59 derived from its id, so backups are spread out
 * rather than all starting at 02:00, and finish before the host's own
 * off-site job (04:15). A site whose slot has passed is still taken up to
 * 05:00, so a worker restart inside the window does not lose the night.
 *
 * Which sites: status 'running', deployed (deployPath set), production (not
 * a staging copy), on a server, owned by an active account. Stopped,
 * suspended, errored and closed-account sites are skipped.
 *
 * Failures: the failed WebsiteBackup row is what the customer sees; an
 * AutomationLog row (eventType 'scheduled_backup', status 'failed') and the
 * reconcile report's `failedBackups` are what an admin sees. A failed backup
 * is retried once, 45 minutes later, while still inside the window.
 *
 * Disk safety (in createBackup): a scheduled backup is skipped, and recorded
 * as a failed row "Skipped: not enough disk space …", when free space after
 * it would fall below max(10 GB, 15% of the filesystem). Retention keeps at
 * most 7 dailies plus one per week up to the plan's days (scheduledKeepSet).
 *
 * Plan limits: plans cap backups only through retention (backupRetentionDays,
 * maxBackups), which pruneBackups applies after every backup. There is no
 * "backups not included" plan flag, so no site is excluded by plan.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { createBackup, isBackupRunning, type BackupResult } from './backups'

export const BACKUP_WINDOW_START_HOUR = 2
/** Slots are spread over this many minutes after the window opens. */
export const BACKUP_SLOT_SPREAD_MIN = 120
/** Nothing new starts at or after this hour. */
export const BACKUP_WINDOW_END_HOUR = 5
export const BACKUP_MAX_ATTEMPTS_PER_DAY = 2
export const BACKUP_RETRY_DELAY_MS = 45 * 60 * 1000

/** Stable minute offset (0 … spread-1) for a site within the window. */
export function backupSlotMinute(projectId: string): number {
  const h = crypto.createHash('sha256').update(projectId).digest()
  return h.readUInt32BE(0) % BACKUP_SLOT_SPREAD_MIN
}

/** Today's slot for this site, in server-local time. */
export function backupSlotFor(projectId: string, now: Date): Date {
  const slot = new Date(now)
  slot.setHours(BACKUP_WINDOW_START_HOUR, 0, 0, 0)
  slot.setMinutes(backupSlotMinute(projectId))
  return slot
}

export type ScheduleReason =
  | 'outside_window'
  | 'before_slot'
  | 'done_today'
  | 'retry_wait'
  | 'max_attempts'
  | 'due'
  | 'retry'

export interface ScheduleInput {
  projectId: string
  now: Date
  /** Scheduled-backup attempts since today's slot, newest first. */
  attemptsSinceSlot: Array<{ createdAt: Date; status: string }>
}

/** Pure scheduling decision: should this site's daily backup run now? */
export function scheduledBackupDecision(input: ScheduleInput): { due: boolean; reason: ScheduleReason } {
  const { now, attemptsSinceSlot } = input
  const hour = now.getHours()
  if (hour < BACKUP_WINDOW_START_HOUR || hour >= BACKUP_WINDOW_END_HOUR) {
    return { due: false, reason: 'outside_window' }
  }
  const slot = backupSlotFor(input.projectId, now)
  if (now.getTime() < slot.getTime()) return { due: false, reason: 'before_slot' }

  const attempts = attemptsSinceSlot.filter((a) => a.createdAt.getTime() >= slot.getTime())
  if (attempts.length === 0) return { due: true, reason: 'due' }
  const latest = attempts.reduce((a, b) => (a.createdAt > b.createdAt ? a : b))
  if (latest.status !== 'failed') return { due: false, reason: 'done_today' }
  if (attempts.length >= BACKUP_MAX_ATTEMPTS_PER_DAY) return { due: false, reason: 'max_attempts' }
  if (now.getTime() - latest.createdAt.getTime() < BACKUP_RETRY_DELAY_MS) {
    return { due: false, reason: 'retry_wait' }
  }
  return { due: true, reason: 'retry' }
}

export interface ScheduledBackupSummary {
  eligible: number
  due: number
  completed: string[]
  partial: string[]
  failed: Array<{ projectId: string; message: string }>
  busy: string[]
  /** Skipped by the disk guard (also counted in failed). */
  noSpace: string[]
}

export interface ScheduledBackupDeps {
  now?: Date
  /** Upper bound on backups started by one run (each is minutes of I/O). */
  maxPerRun?: number
  createBackup?: (projectId: string, opts: { type: 'scheduled'; note: string }) => Promise<BackupResult>
}

/** Sites that get a daily backup. */
export async function eligibleProjects() {
  return db.project.findMany({
    where: {
      status: 'running',
      environment: 'production',
      deployPath: { not: null },
      serverId: { not: null },
      user: { status: 'active' },
    },
    select: { id: true, userId: true, name: true },
    orderBy: { createdAt: 'asc' },
  })
}

/**
 * One pass: back up every eligible site whose slot has come, one at a time.
 * Called from the worker sweep every few minutes during the night; outside
 * the window it returns after one cheap check.
 */
export async function runScheduledBackups(deps: ScheduledBackupDeps = {}): Promise<ScheduledBackupSummary> {
  const now = deps.now ?? new Date()
  const maxPerRun = deps.maxPerRun ?? 10
  const run = deps.createBackup ?? ((id, o) => createBackup(id, o))
  const summary: ScheduledBackupSummary = { eligible: 0, due: 0, completed: [], partial: [], failed: [], busy: [], noSpace: [] }

  const hour = now.getHours()
  if (hour < BACKUP_WINDOW_START_HOUR || hour >= BACKUP_WINDOW_END_HOUR) return summary

  const projects = await eligibleProjects()
  summary.eligible = projects.length
  if (projects.length === 0) return summary

  // Every scheduled attempt since the window opened today, in one query.
  const windowStart = new Date(now)
  windowStart.setHours(BACKUP_WINDOW_START_HOUR, 0, 0, 0)
  const recent = await db.websiteBackup.findMany({
    where: { type: 'scheduled', createdAt: { gte: windowStart }, projectId: { in: projects.map((p) => p.id) } },
    select: { projectId: true, createdAt: true, status: true },
  })
  const byProject = new Map<string, Array<{ createdAt: Date; status: string }>>()
  for (const r of recent) {
    const list = byProject.get(r.projectId) ?? []
    list.push({ createdAt: r.createdAt, status: r.status })
    byProject.set(r.projectId, list)
  }

  const due = projects.filter(
    (p) => scheduledBackupDecision({ projectId: p.id, now, attemptsSinceSlot: byProject.get(p.id) ?? [] }).due
  )
  summary.due = due.length

  for (const p of due.slice(0, maxPerRun)) {
    // Cheap pre-check; createBackup's own lock is what actually guarantees it.
    if (await isBackupRunning(p.id)) {
      summary.busy.push(p.id)
      continue
    }
    let result: BackupResult
    try {
      result = await run(p.id, { type: 'scheduled', note: 'Daily automatic backup' })
    } catch (err) {
      result = {
        id: '',
        filename: '',
        sizeBytes: 0,
        status: 'failed',
        message: err instanceof Error ? err.message : String(err),
      }
      // createBackup throws before writing a row only for "not deployed" /
      // "project not found"; write one so the retry rule sees the attempt.
      await db.websiteBackup
        .create({
          data: {
            projectId: p.id,
            filename: `${now.toISOString().replace(/[:.]/g, '-')}-scheduled-failed`,
            sizeBytes: 0,
            status: 'failed',
            type: 'scheduled',
            note: 'Daily automatic backup',
          },
        })
        .catch(() => {})
    }

    if (result.busy) {
      summary.busy.push(p.id)
    } else if (result.status === 'completed') {
      summary.completed.push(p.id)
    } else if (result.status === 'partial') {
      summary.partial.push(p.id)
      await recordFailure(p, `Partial backup: ${result.message}`)
    } else {
      summary.failed.push({ projectId: p.id, message: result.message })
      if (result.insufficientSpace) summary.noSpace.push(p.id)
      await recordFailure(p, result.message)
    }
  }

  if (summary.due > 0) {
    console.log(
      `[backups] scheduled: due=${summary.due} completed=${summary.completed.length} ` +
        `partial=${summary.partial.length} failed=${summary.failed.length} no_space=${summary.noSpace.length} busy=${summary.busy.length}`
    )
  }
  return summary
}

/** Make a failed nightly backup visible to an admin, not just in the site's list. */
async function recordFailure(p: { id: string; userId: string; name: string }, message: string) {
  console.error(`[backups] scheduled backup of ${p.name} (${p.id}) did not complete: ${message.slice(0, 300)}`)
  await db.automationLog
    .create({
      data: {
        userId: p.userId,
        projectId: p.id,
        eventType: 'scheduled_backup',
        action: 'create_backup',
        status: 'failed',
        error: message.slice(0, 1000),
      },
    })
    .catch(() => {})
}
