/**
 * Cron Jobs Module  (REAL in-process scheduler)
 * =============================================
 *
 * Manages scheduled tasks (cron jobs) for a project. Each cron job is stored
 * in the CronJob Prisma table. An in-process `node-cron` scheduler runs every
 * enabled job's command on its cron schedule — no Docker daemon required for
 * localhost servers.
 *
 * Execution model
 * ---------------
 *   - EVERY server type, localhost included: the command runs INSIDE the
 *       project's container via `docker exec` (lib/vps/terminal.ts
 *       buildContainerExecCommand: minimal environment for the docker CLI,
 *       refuses when the container is not running). A customer command never
 *       runs on the host. Localhost jobs are fired by the in-process
 *       scheduler; no host crontab is written.
 *
 *   - ONE place runs jobs: the panel's in-process scheduler, on every
 *       server type. Remote jobs used to be written into the container's
 *       crontab AND registered here, so a job whose container ran a cron
 *       daemon ran twice. A crontab the panel wrote earlier is now removed
 *       (clearManagedCrontab), and a per-minute lease in CronLock keeps two
 *       panel processes from firing the same job.
 *
 *   - No usable execution path (no serverId, or server in demo mode but not
 *       localhost): `executeJobOnce` throws a clear error so the API returns
 *       500 with an actionable message.
 *
 * Lifecycle
 * ---------
 *   - createCronJob  → DB insert + register with in-process scheduler +
 *                      (remote+container only) sync container crontab
 *   - updateCronJob  → DB update + unregister/re-register scheduler +
 *                      (remote+container only) re-sync container crontab
 *   - deleteCronJob  → unregister scheduler + (remote+container only) re-sync
 *                      crontab + DB delete
 *   - runCronJobNow  → docker exec into the project container (all servers)
 *
 * `startCronScheduler()` is called lazily on first use (create / update /
 * run / list) so SSR cold-starts stay fast and we don't schedule twice during
 * dev hot-reload. It loads ALL enabled cron jobs from the DB and registers
 * them with node-cron.
 *
 * Cron expressions: standard 5-field or @yearly/@annually/@monthly/@weekly/
 * @daily/@midnight/@hourly/@reboot. Validated by BOTH our regex (for friendly
 * error messages) AND `node-cron.validate()` (for scheduler safety). @reboot
 * is accepted by our validator but node-cron will skip scheduling it (the
 * process already booted); the DB row is still kept.
 */
import cron, { type ScheduledTask } from 'node-cron'
import { db } from '@/lib/db'
import {
  withConnection,
  exec,
  isServerInDemoMode,
  isLocalHost,
} from './ssh'
import { type LocalClient } from './local-exec'
import { getServerCredentials } from './provisioner'
import {
  buildContainerExecCommand,
  isSafeContainerName,
  CONTAINER_NOT_RUNNING_MARKER,
} from './terminal'

/** Runs inside the container: $1 is the job's command (stderr folded into stdout). */
const CRON_SCRIPT = 'eval "$1" 2>&1'

// ─── Types ───────────────────────────────────────────────────────────────

export interface CronJobRow {
  id: string
  projectId: string
  expression: string
  command: string
  description: string | null
  enabled: boolean
  lastRunAt: string | null
  lastStatus: string | null // success | failed | running
  lastOutput: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateCronJobInput {
  expression: string
  command: string
  description?: string | null
}

export interface UpdateCronJobPatch {
  expression?: string
  command?: string
  description?: string | null
  enabled?: boolean
}

export interface RunCronJobResult {
  ok: boolean
  status: 'success' | 'failed'
  output: string
  exitCode: number | null
  durationMs: number
}

// ─── Validation ──────────────────────────────────────────────────────────

const SPECIAL_STRINGS = new Set([
  '@yearly',
  '@annually',
  '@monthly',
  '@weekly',
  '@daily',
  '@midnight',
  '@hourly',
  '@reboot',
])

// Each field is one of: * , a-b , a/n , a,b,c , or a number in range.
const FIELD_RE =
  /^(?:\*|(?:\d{1,2}|\d{1,2}-\d{1,2}|\*\/\d{1,2}|\d{1,2}\/\d{1,2})(?:,\s*(?:\d{1,2}|\d{1,2}-\d{1,2}|\*\/\d{1,2}|\d{1,2}\/\d{1,2}))*)$/

/**
 * Validate a cron expression. Accepts the 5-field form or a @-special string.
 * Returns `{ ok, message }` with a human-friendly error for the API layer.
 * (The in-process scheduler additionally double-checks with `cron.validate()`.)
 */
export function validateCronExpression(expr: string): {
  ok: boolean
  message: string
} {
  const trimmed = (expr || '').trim()
  if (!trimmed) {
    return { ok: false, message: 'Cron expression is required' }
  }
  if (trimmed.startsWith('@')) {
    if (SPECIAL_STRINGS.has(trimmed.toLowerCase())) {
      return { ok: true, message: 'Valid special string' }
    }
    return {
      ok: false,
      message: `Unknown @-string. Valid: ${[...SPECIAL_STRINGS].join(', ')}`,
    }
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return {
      ok: false,
      message: 'Cron expression must have exactly 5 fields (min hour day month weekday)',
    }
  }
  for (const f of fields) {
    if (!FIELD_RE.test(f)) {
      return {
        ok: false,
        message: `Invalid cron field: "${f}"`,
      }
    }
  }
  return { ok: true, message: 'Valid cron expression' }
}

/** Allowed values per field: minute, hour, day of month, month, day of week. */
const FIELD_RANGES: ReadonlyArray<readonly [number, number, string]> = [
  [0, 59, 'minute'],
  [0, 23, 'hour'],
  [1, 31, 'day of month'],
  [1, 12, 'month'],
  [0, 7, 'day of week'],
]

/** Limits for customer cron jobs. */
export const CRON_COMMAND_MAX_BYTES = 2048
export const CRON_DESCRIPTION_MAX = 200
/** Jobs may not run more often than this. */
export const CRON_MIN_INTERVAL_MINUTES = 5

/** Thrown for invalid customer input; the routes turn it into a 400. */
export class CronInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CronInputError'
  }
}

/** Expand one field into its values; null when a value is out of range. */
function expandField(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>()
  for (const part of field.split(',')) {
    const p = part.trim()
    const [rangePart, stepPart] = p.split('/')
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1 || step > max + 1) return null
    let lo: number
    let hi: number
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number)
      if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) return null
      lo = a
      hi = b
    } else {
      const n = Number(rangePart)
      if (!Number.isInteger(n)) return null
      lo = n
      // "5/15" means 5, 20, 35, 50 (from 5 to the end).
      hi = stepPart === undefined ? n : max
    }
    if (lo < min || hi > max) return null
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return [...out].sort((x, y) => x - y)
}

/**
 * Shortest gap in minutes between two runs, judged on the minute field
 * (the hour and day fields can only make runs rarer). Special strings run
 * hourly or less often. Null when the expression is not valid.
 */
export function cronMinimumIntervalMinutes(expr: string): number | null {
  const t = (expr || '').trim()
  if (t.startsWith('@')) return SPECIAL_STRINGS.has(t.toLowerCase()) ? 60 : null
  const fields = t.split(/\s+/)
  if (fields.length !== 5) return null
  const minutes = expandField(fields[0], 0, 59)
  if (!minutes || minutes.length === 0) return null
  if (minutes.length === 1) return 60
  let gap = 60 - minutes[minutes.length - 1] + minutes[0]
  for (let i = 1; i < minutes.length; i++) gap = Math.min(gap, minutes[i] - minutes[i - 1])
  return gap
}

/**
 * Full check of a schedule for a customer job: syntax, value ranges
 * (minute 0-59, hour 0-23, day 1-31, month 1-12, weekday 0-7), node-cron's
 * own parser, and the minimum interval.
 */
export function validateCronSchedule(expr: string): { ok: boolean; message: string } {
  const basic = validateCronExpression(expr)
  if (!basic.ok) return basic
  const t = expr.trim()
  if (!t.startsWith('@')) {
    const fields = t.split(/\s+/)
    for (let i = 0; i < 5; i++) {
      const [min, max, name] = FIELD_RANGES[i]
      if (!expandField(fields[i], min, max)) {
        return { ok: false, message: `The ${name} field "${fields[i]}" is out of range (${min}-${max}).` }
      }
    }
    let parsed = false
    try {
      parsed = cron.validate(t)
    } catch {
      parsed = false
    }
    if (!parsed) return { ok: false, message: 'This schedule is not valid.' }
  }
  const every = cronMinimumIntervalMinutes(t)
  if (every !== null && every < CRON_MIN_INTERVAL_MINUTES) {
    return {
      ok: false,
      message: `Jobs can run at most every ${CRON_MIN_INTERVAL_MINUTES} minutes (for example "*/${CRON_MIN_INTERVAL_MINUTES} * * * *").`,
    }
  }
  return { ok: true, message: 'Valid cron expression' }
}

// Control characters other than tab: a newline would start a second command
// (and, in a crontab, a second job).
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/

/** Validate a job's command; returns the trimmed command or throws CronInputError. */
export function validateCronCommand(raw: unknown): string {
  if (typeof raw !== 'string') throw new CronInputError('Command is required')
  const cmd = raw.trim()
  if (!cmd) throw new CronInputError('Command is required')
  if (CONTROL_RE.test(cmd)) throw new CronInputError('The command must be a single line without control characters.')
  if (Buffer.byteLength(cmd, 'utf8') > CRON_COMMAND_MAX_BYTES) {
    throw new CronInputError(`The command is too long (at most ${CRON_COMMAND_MAX_BYTES} bytes).`)
  }
  return cmd
}

/** Validate a description; returns it trimmed (or null) or throws CronInputError. */
export function validateCronDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') throw new CronInputError('The description must be text.')
  const d = raw.trim()
  if (!d) return null
  if (CONTROL_RE.test(d)) throw new CronInputError('The description must be a single line.')
  if (d.length > CRON_DESCRIPTION_MAX) {
    throw new CronInputError(`The description is too long (at most ${CRON_DESCRIPTION_MAX} characters).`)
  }
  return d
}

/** Validate a schedule; returns it trimmed or throws CronInputError. */
export function validateCronScheduleInput(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new CronInputError('Cron expression is required')
  if (raw.length > 100) throw new CronInputError('The schedule is too long.')
  const v = validateCronSchedule(raw)
  if (!v.ok) throw new CronInputError(v.message)
  return raw.trim()
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function shellQuoteLocal(s: string): string {
  if (s === '') return "''"
  if (/^[A-Za-z0-9_\-=/.,:@+]+$/.test(s)) return s
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

function toRow(r: {
  id: string
  projectId: string
  expression: string
  command: string
  description: string | null
  enabled: boolean
  lastRunAt: Date | null
  lastStatus: string | null
  lastOutput: string | null
  createdAt: Date
  updatedAt: Date
}): CronJobRow {
  return {
    id: r.id,
    projectId: r.projectId,
    expression: r.expression,
    command: r.command,
    description: r.description,
    enabled: r.enabled,
    lastRunAt: r.lastRunAt ? r.lastRunAt.toISOString() : null,
    lastStatus: r.lastStatus,
    lastOutput: r.lastOutput,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }
}

function truncateOutput(s: string, max = 5000): string {
  if (!s) return ''
  if (s.length <= max) return s
  return s.slice(0, max) + `\n... [truncated, ${s.length - max} more chars]`
}

// ─── In-process scheduler state (module-level) ───────────────────────────

/**
 * Map of jobId → active ScheduledTask. Kept so we can destroy/recreate a
 * task when its expression or enabled flag changes, and tear it down on delete.
 */
const scheduledTasks = new Map<string, ScheduledTask>()

/** True once the initial DB sweep has completed. */
let schedulerStarted = false

/** In-flight boot promise so concurrent callers share one sweep. */
let schedulerStartPromise: Promise<void> | null = null

/**
 * Lazily boot the in-process cron scheduler. Loads ALL enabled CronJob rows
 * from the DB (with their project.server) and registers each with node-cron.
 *
 * Safe to call multiple times — idempotent. Does NOT throw (failures are
 * logged) so callers in hot request paths don't break. Should be called on
 * first use of any cron operation (create/update/run/list) rather than at
 * module load, to keep SSR cold-starts fast.
 */
export async function startCronScheduler(): Promise<void> {
  if (schedulerStarted) return
  if (schedulerStartPromise) return schedulerStartPromise

  schedulerStartPromise = (async () => {
    try {
      const jobs = await db.cronJob.findMany({
        where: { enabled: true },
        include: { project: { include: { server: true } } },
      })
      let registered = 0
      for (const job of jobs) {
        try {
          registerScheduledTask(
            {
              id: job.id,
              expression: job.expression,
              command: job.command,
              enabled: job.enabled,
            },
            job.project?.server?.sshHost
          )
          if (scheduledTasks.has(job.id)) registered++
        } catch (err) {
          console.error(
            `[vps-cron] failed to schedule job ${job.id} on startup:`,
            err
          )
        }
      }
      schedulerStarted = true
      console.log(
        `[vps-cron] scheduler started — ${registered}/${jobs.length} enabled job(s) registered`
      )
      // Jobs run only from here now: remove crontabs earlier versions put
      // into remote containers, once per project, in the background.
      const seen = new Set<string>()
      for (const job of jobs) {
        const p = job.project
        if (!p?.serverId || !p.containerName || !p.server || seen.has(p.id)) continue
        if (isLocalHost(p.server.sshHost) || isServerInDemoMode(p.server)) continue
        seen.add(p.id)
        const containerName = p.containerName
        void getServerCredentials(p.serverId)
          .then((creds) => withConnection(creds, (client) => clearManagedCrontab(client, containerName)))
          .catch((err) => console.error(`[vps-cron] could not clear the old crontab of ${p.id}:`, err))
      }
    } catch (err) {
      console.error('[vps-cron] failed to start scheduler:', err)
      // Leave schedulerStarted=false so a later call can retry.
    } finally {
      schedulerStartPromise = null
    }
  })()

  return schedulerStartPromise
}

/**
 * Register a single job with node-cron. Replaces any existing registration
 * for the same jobId (so expression/enabled changes take effect immediately).
 * The callback runs the job command via `executeJobOnce` and records the
 * result in the DB; failures are caught so a single bad job can't crash the
 * scheduler.
 */
function registerScheduledTask(
  job: { id: string; expression: string; command: string; enabled: boolean },
  sshHost?: string | null
): void {
  // Always unschedule first to avoid duplicates after expression/enabled changes.
  unregisterScheduledTask(job.id)

  if (!job.enabled) return

  // Double-check the expression with node-cron's own validator. @reboot and
  // other strings our regex accepts may not be schedulable by node-cron —
  // log and skip (the DB row is still kept for the UI).
  let valid = false
  try {
    valid = cron.validate(job.expression)
  } catch {
    valid = false
  }
  if (!valid) {
    console.error(
      `[vps-cron] node-cron rejected expression "${job.expression}" for job ${job.id} — not scheduling (DB row kept)`
    )
    return
  }

  const task = cron.schedule(
    job.expression,
    async () => {
      try {
        // One run per job per minute across every panel process.
        if (!(await claimScheduledRun(job.id))) return
        await executeJobOnce(job.id)
      } catch (err) {
        // A failing scheduled run must NEVER crash the scheduler.
        console.error(
          `[vps-cron] scheduled run failed for job ${job.id}:`,
          err
        )
      }
    },
    {
      // Prevent overlapping executions of the same job if a run takes longer
      // than the schedule interval.
      noOverlap: true,
      name: `cron-${job.id}`,
    }
  )

  scheduledTasks.set(job.id, task)
}

/**
 * Lease one scheduled run of a job (CronLock row `cronrun:<jobId>`, held
 * for 55 s). Returns false when another panel process already fired it.
 */
async function claimScheduledRun(jobId: string): Promise<boolean> {
  const name = `cronrun:${jobId}`
  const now = new Date()
  const until = new Date(now.getTime() + 55_000)
  const holder = `${process.pid}-${now.getTime().toString(36)}`
  try {
    const taken = await db.cronLock.updateMany({
      where: { name, lockedUntil: { lte: now } },
      data: { holder, lockedUntil: until },
    })
    if (taken.count === 1) return true
    if (await db.cronLock.findUnique({ where: { name }, select: { name: true } })) return false
    await db.cronLock.create({ data: { name, holder, lockedUntil: until } })
    return true
  } catch {
    return false
  }
}

/**
 * Unregister (stop + remove) a scheduled task. Safe to call when no task is
 * registered for the jobId. Uses `stop()` (node-cron's documented destroy
 * method) and falls back to `destroy()` if available, then removes from our
 * map.
 */
function unregisterScheduledTask(jobId: string): void {
  const existing = scheduledTasks.get(jobId)
  if (!existing) return
  // The ScheduledTask surface exposes both `stop()` (pause) and `destroy()`
  // (full removal). Call both so the task is fully torn down regardless of
  // which node-cron version is installed — the spec calls out `.stop()` as the
  // destroy method; `destroy()` is the v4 "remove from registry" call.
  for (const fn of [existing.stop, existing.destroy]) {
    try {
      const ret = fn.call(existing)
      if (ret && typeof (ret as Promise<void>).then === 'function') {
        void (ret as Promise<void>).catch(() => {})
      }
    } catch {
      /* noop */
    }
  }
  scheduledTasks.delete(jobId)
}

// ─── Core execution (shared by scheduler + runCronJobNow) ────────────────

/**
 * Execute a cron job ONCE and record the result in the DB.
 *
 *   - Any server with a container → `docker exec` into it (never the host).
 *   - REMOTE server + container → run via `docker exec` over SSH.
 *   - Neither path available → throw a clear, actionable error.
 *
 * Updates `lastStatus` → 'running' before execution, then 'success'/'failed'
 * with `lastRunAt` + truncated `lastOutput` after. Never swallows the
 * "no execution path" error — that propagates to the caller (and the API
 * route turns it into a 500 with a helpful message).
 */
async function executeJobOnce(jobId: string): Promise<RunCronJobResult> {
  const job = await db.cronJob.findUnique({
    where: { id: jobId },
    include: { project: { include: { server: true } } },
  })
  if (!job) throw new Error('Cron job not found')
  if (!job.project) throw new Error('Project not found for cron job')

  const project = job.project
  const server = project.server

  // Customer commands run ONLY inside the project's own container, on every
  // server type including localhost. (Localhost used to run them straight on
  // the panel host as root, with the panel's secrets in the environment.)
  const containerPath =
    !!project.serverId &&
    isSafeContainerName(project.containerName) &&
    !!server &&
    (isLocalHost(server.sshHost) || !isServerInDemoMode(server))

  // No usable execution path → clear, actionable error.
  if (!containerPath) {
    throw new Error(
      `Cron job ${jobId} cannot run: the website has no container yet. ` +
        `Deploy and start the website; cron jobs run inside its container.`
    )
  }

  await db.cronJob.update({
    where: { id: jobId },
    data: { lastStatus: 'running' },
  })

  const start = Date.now()
  let output = ''
  let exitCode: number | null = null
  let status: 'success' | 'failed' = 'failed'

  // ── docker exec into the project's container (localhost or remote) ──
  // The command reaches the container as an argument of a fixed script; the
  // docker CLI runs with a minimal environment; a stopped container fails the
  // run instead of falling back to the host.
  try {
    const creds = await getServerCredentials(project.serverId!)
    const result = await withConnection(creds, async (client) => {
      return await exec(
        client,
        buildContainerExecCommand(project.containerName!, CRON_SCRIPT, [job.command]),
        { timeoutMs: 60000 }
      )
    })
    if ((result.stderr || '').includes(CONTAINER_NOT_RUNNING_MARKER)) {
      output = "The website's container is not running — the job was not run."
      exitCode = -1
      status = 'failed'
    } else {
      output =
        (result.stdout || '') +
        (result.stderr ? `\n[stderr]\n${result.stderr}` : '')
      exitCode = result.exitCode
      status = result.exitCode === 0 ? 'success' : 'failed'
    }
  } catch (err) {
    output = err instanceof Error ? err.message : String(err)
    exitCode = -1
    status = 'failed'
  }

  const durationMs = Date.now() - start
  await db.cronJob.update({
    where: { id: jobId },
    data: {
      lastRunAt: new Date(),
      lastStatus: status,
      lastOutput: truncateOutput(output),
    },
  })

  return {
    ok: status === 'success',
    status,
    output: truncateOutput(output),
    exitCode,
    durationMs,
  }
}

// ─── List ────────────────────────────────────────────────────────────────

export async function listCronJobs(projectId: string): Promise<CronJobRow[]> {
  // Boot the scheduler opportunistically when the cron tab is viewed.
  void startCronScheduler()
  const rows = await db.cronJob.findMany({
    where: { projectId },
    orderBy: [{ createdAt: 'asc' }],
  })
  return rows.map(toRow)
}

// ─── Create ──────────────────────────────────────────────────────────────

export async function createCronJob(
  projectId: string,
  opts: CreateCronJobInput
): Promise<CronJobRow> {
  const expression = validateCronScheduleInput(opts.expression)
  const command = validateCronCommand(opts.command)
  const description = validateCronDescription(opts.description)

  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) throw new Error('Project not found')

  const row = await db.cronJob.create({
    data: {
      projectId,
      expression,
      command,
      description,
      enabled: true,
    },
  })

  // The in-process scheduler is the only place jobs run.
  await startCronScheduler()
  registerScheduledTask(row, project.server?.sshHost)

  // Remove a crontab an earlier version wrote into the container, so the
  // container's cron daemon cannot run the same jobs a second time.
  if (
    project.serverId &&
    project.containerName &&
    project.server &&
    !isLocalHost(project.server.sshHost) &&
    !isServerInDemoMode(project.server)
  ) {
    try {
      const creds = await getServerCredentials(project.serverId)
      await withConnection(creds, async (client) => {
        await clearManagedCrontab(client, project.containerName!)
      })
    } catch (err) {
      console.error('[vps-cron] failed to clear the container crontab on create:', err)
    }
  }

  return toRow(row)
}

// ─── Update ──────────────────────────────────────────────────────────────

export async function updateCronJob(
  jobId: string,
  patch: UpdateCronJobPatch
): Promise<CronJobRow> {
  const existing = await db.cronJob.findUnique({ where: { id: jobId } })
  if (!existing) throw new Error('Cron job not found')

  const data: Record<string, unknown> = {}
  if (patch.expression !== undefined) data.expression = validateCronScheduleInput(patch.expression)
  if (patch.command !== undefined) data.command = validateCronCommand(patch.command)
  if (patch.description !== undefined) data.description = validateCronDescription(patch.description)
  if (patch.enabled !== undefined) {
    data.enabled = !!patch.enabled
  }

  const updated = await db.cronJob.update({
    where: { id: jobId },
    data,
  })

  const project = await db.project.findUnique({
    where: { id: existing.projectId },
    include: { server: true },
  })

  // ALWAYS re-register with the in-process scheduler so expression/enabled
  // changes take effect immediately (unregister-then-register is handled
  // inside registerScheduledTask).
  await startCronScheduler()
  registerScheduledTask(updated, project?.server?.sshHost)

  // ONLY re-sync the container crontab for remote servers with a container.
  if (
    project?.serverId &&
    project.containerName &&
    project.server &&
    !isLocalHost(project.server.sshHost) &&
    !isServerInDemoMode(project.server)
  ) {
    try {
      const creds = await getServerCredentials(project.serverId)
      await withConnection(creds, async (client) => {
        await clearManagedCrontab(client, project.containerName!)
      })
    } catch (err) {
      console.error('[vps-cron] failed to clear the container crontab on update:', err)
    }
  }

  return toRow(updated)
}

// ─── Delete ──────────────────────────────────────────────────────────────

export async function deleteCronJob(jobId: string): Promise<{ ok: boolean }> {
  const existing = await db.cronJob.findUnique({ where: { id: jobId } })
  if (!existing) return { ok: false }

  const project = await db.project.findUnique({
    where: { id: existing.projectId },
    include: { server: true },
  })

  // ALWAYS unregister from the in-process scheduler.
  unregisterScheduledTask(jobId)

  // ONLY re-sync the container crontab (excluding this job) for remote
  // servers with a container.
  if (
    project?.serverId &&
    project.containerName &&
    project.server &&
    !isLocalHost(project.server.sshHost) &&
    !isServerInDemoMode(project.server)
  ) {
    try {
      const creds = await getServerCredentials(project.serverId)
      await withConnection(creds, async (client) => {
        await clearManagedCrontab(client, project.containerName!)
      })
    } catch (err) {
      console.error('[vps-cron] failed to clear the container crontab on delete:', err)
    }
  }

  await db.cronJob.delete({ where: { id: jobId } })
  return { ok: true }
}

// ─── Run Now ─────────────────────────────────────────────────────────────

/**
 * Run a cron job immediately (ignoring its schedule). Boots the scheduler
 * opportunistically so existing DB jobs get registered, then delegates to
 * `executeJobOnce` which picks the right execution path:
 *   - any server → `docker exec` into the project container (never the host)
 *   - remote+container → `docker exec` over SSH
 * Throws a clear error if no execution path is available.
 */
export async function runCronJobNow(jobId: string): Promise<RunCronJobResult> {
  // Opportunistic boot — don't block on it (executeJobOnce runs directly).
  void startCronScheduler()
  return executeJobOnce(jobId)
}

// ─── Internal: remove the crontab earlier versions wrote ─────────────────

/**
 * Earlier versions copied every job into the container's root crontab as
 * well as scheduling it here, so a container running a cron daemon ran each
 * job twice (and a command with a newline could add crontab lines). Jobs now
 * run only from the panel's scheduler; this removes that crontab, and only
 * when its first line shows the panel wrote it. Idempotent.
 */
async function clearManagedCrontab(
  client: import('ssh2').Client | LocalClient,
  containerName: string
): Promise<void> {
  if (!isSafeContainerName(containerName)) return
  const inner =
    'f=/var/spool/cron/crontabs/root; ' +
    '[ -f "$f" ] && head -1 "$f" | grep -q "Managed by Apsamo Panel" && rm -f "$f"; true'
  await exec(
    client,
    `docker exec ${shellQuoteLocal(containerName)} sh -c ${shellQuoteLocal(inner)} 2>/dev/null; true`,
    { timeoutMs: 20000 }
  )
}
