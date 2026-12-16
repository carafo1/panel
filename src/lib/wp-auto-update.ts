/**
 * Automatic WordPress updates
 * ===========================
 *
 * Per site and OFF by default (no WpAutoUpdateSetting row = off). When on:
 *
 *   - WordPress core: minor / security releases only (x.y.Z of the installed
 *     x.y, `wp core update --minor`). A major release is never automatic.
 *   - Plugins: all, a chosen list, or none. Themes: optional.
 *
 * When: every night, after that site's nightly backup (lib/vps/scheduled-
 * backups, 02:00–05:00 server-local) has COMPLETED. The window opens at
 * 04:00 and nothing new starts at or after 07:00. If no nightly backup was
 * taken by 05:00 the run takes one itself first. If tonight's backup failed
 * (and will not be retried) or was incomplete, nothing is updated. Sites run
 * one at a time (a run lease across panel processes), each within a time
 * budget; suspended, stopped, staging and closed-account sites are skipped.
 *
 * A run:
 *   1. reads what is installed and what updates are on offer (nothing to do
 *      -> "no updates", no backup, no email)
 *   2. checks the site BEFORE updating: GET / and /wp-login.php answer 200
 *      with no PHP fatal error. A site that is already unhealthy is skipped —
 *      its problem is not something an update caused, and judging the result
 *      would be impossible.
 *   3. uses tonight's backup (or takes one); no completed backup, no update
 *   4. applies exactly the planned updates
 *   5. checks the site again (a few attempts). If it fails, the pre-update
 *      backup is RESTORED (files + database, the normal restore path), the run
 *      is marked failed and automatic updates are paused for the site until
 *      the owner turns them on again (so the same broken update is not
 *      installed and undone every night).
 *   6. records what changed (from -> to) in WpAutoUpdateRun, the audit log
 *      (WordPress activity on the dashboard) and, when something was updated
 *      or failed, emails the owner and adds an in-app notification.
 *
 * DEMO MODE (development only): the in-memory WordPress model of
 * lib/vps/wordpress and the simulated backup/restore are used.
 */
import { z } from 'zod'
import { db } from '@/lib/db'
import { acquireCronLease, releaseCronLease } from '@/lib/renewals'
import { logAudit } from '@/lib/audit'
import { scrubInternals } from '@/lib/customer-text'
import { findInFlightDeployment } from '@/lib/deploy-guard'
import { isWordPressSite } from '@/lib/site-type'
import { siteHostname } from '@/lib/site-address'
import { BACKUP_MAX_ATTEMPTS_PER_DAY, BACKUP_WINDOW_END_HOUR, BACKUP_WINDOW_START_HOUR } from '@/lib/vps/scheduled-backups'
import type { BackupResult, BackupType, RestoreResult } from '@/lib/vps/backups'
import { forgetWordPressOverview, isSwitchedOffByMove, loadSite, SiteToolError, type Site } from '@/lib/vps/wordpress'
import {
  applyUpdates as realApplyUpdates,
  checkHealth as realCheckHealth,
  readInventory as realReadInventory,
  HEALTH_PATHS,
  type HealthCheck,
  type UpdatePlan,
  type WpInventory,
} from '@/lib/vps/wordpress-updates'

// ─── Constants ─────────────────────────────────────────────────────────────

export const AUTO_UPDATE_WINDOW_START_HOUR = 4
export const AUTO_UPDATE_WINDOW_END_HOUR = 7
/** A site's whole run (backup, updates, checks, restore) should end within this. */
export const AUTO_UPDATE_SITE_BUDGET_MS = 30 * 60_000
/** One sweep stops starting new sites after this long. */
export const AUTO_UPDATE_SWEEP_BUDGET_MS = 50 * 60_000
export const AUTO_UPDATE_MAX_SITES_PER_SWEEP = 6
/** How often the health check is retried after updating before restoring. */
export const HEALTH_ATTEMPTS = 3
export const HEALTH_RETRY_MS = 10_000
/** Run history kept per site. */
export const KEEP_RUNS = 60
const SITE_LEASE_MS = 45 * 60_000
const STALE_RUN_MS = 2 * 60 * 60_000

const SLUG = /^[a-z0-9][a-z0-9_.-]{0,99}$/

// ─── Settings ──────────────────────────────────────────────────────────────

export const PLUGIN_MODES = ['all', 'selected', 'none'] as const
export type PluginMode = (typeof PLUGIN_MODES)[number]

export interface AutoUpdateSettings {
  enabled: boolean
  core: boolean
  plugins: PluginMode
  pluginList: string[]
  themes: boolean
}

export const DEFAULT_AUTO_UPDATE_SETTINGS: AutoUpdateSettings = {
  enabled: false,
  core: true,
  plugins: 'all',
  pluginList: [],
  themes: false,
}

const settingsSchema = z
  .strictObject({
    enabled: z.boolean({ error: 'enabled must be true or false.' }),
    core: z.boolean({ error: 'core must be true or false.' }),
    plugins: z.enum(PLUGIN_MODES, { error: 'plugins must be "all", "selected" or "none".' }),
    pluginList: z
      .array(z.string({ error: 'Plugin names must be text.' }).max(100), { error: 'pluginList must be a list of plugin slugs.' })
      .max(200, { error: 'Choose at most 200 plugins.' })
      .optional(),
    themes: z.boolean({ error: 'themes must be true or false.' }),
  })

/** Validate a settings body from the client. Slugs are normalised and checked. */
export function parseAutoUpdateSettings(body: unknown): { ok: true; value: AutoUpdateSettings } | { ok: false; error: string } {
  const r = settingsSchema.safeParse(body)
  if (!r.success) {
    const issue = r.error.issues[0]
    const msg = issue?.code === 'unrecognized_keys' ? `Unknown setting: ${(issue as { keys?: string[] }).keys?.join(', ')}.` : issue?.message
    return { ok: false, error: msg || 'Invalid settings.' }
  }
  const list = [...new Set((r.data.pluginList ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))]
  const bad = list.find((s) => !SLUG.test(s))
  if (bad) return { ok: false, error: `"${bad.slice(0, 60)}" is not a plugin slug.` }
  if (r.data.plugins === 'selected' && list.length === 0) {
    return { ok: false, error: 'Choose at least one plugin, or update all plugins.' }
  }
  return {
    ok: true,
    value: {
      enabled: r.data.enabled,
      core: r.data.core,
      plugins: r.data.plugins,
      pluginList: r.data.plugins === 'selected' ? list : [],
      themes: r.data.themes,
    },
  }
}

export interface StoredSettings extends AutoUpdateSettings {
  pausedAt: Date | null
  pausedReason: string | null
}

export function settingsFromRow(
  row: { enabled: boolean; core: boolean; plugins: string; pluginList: string; themes: boolean; pausedAt: Date | null; pausedReason: string | null } | null
): StoredSettings {
  if (!row) return { ...DEFAULT_AUTO_UPDATE_SETTINGS, pausedAt: null, pausedReason: null }
  let list: string[] = []
  try {
    const v = JSON.parse(row.pluginList)
    if (Array.isArray(v)) list = v.map(String).filter((s) => SLUG.test(s))
  } catch {
    list = []
  }
  return {
    enabled: row.enabled,
    core: row.core,
    plugins: (PLUGIN_MODES as readonly string[]).includes(row.plugins) ? (row.plugins as PluginMode) : 'all',
    pluginList: list,
    themes: row.themes,
    pausedAt: row.pausedAt,
    pausedReason: row.pausedReason,
  }
}

// ─── Pure decisions ────────────────────────────────────────────────────────

function versionParts(v: string): number[] {
  return v
    .trim()
    .split(/[.-]/)
    .map((p) => (/^\d+$/.test(p) ? Number(p) : NaN))
}

/** -1 / 0 / 1; non-numeric parts compare as equal. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a)
  const y = versionParts(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = Number.isNaN(x[i]) ? 0 : x[i] ?? 0
    const q = Number.isNaN(y[i]) ? 0 : y[i] ?? 0
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

/**
 * A minor / security core release: same first two parts (6.6.x -> 6.6.y) and
 * newer. WordPress's x.y is its MAJOR version, so 6.6 -> 6.7 is major.
 */
export function isMinorCoreUpdate(from: string | null | undefined, to: string | null | undefined): boolean {
  if (!from || !to) return false
  const a = from.trim().split('.')
  const b = to.trim().split('.')
  if (a.length < 2 || b.length < 2) return false
  if (a[0] !== b[0] || a[1] !== b[1]) return false
  return compareVersions(to, from) > 0
}

/** What a run would update, from the settings and what is on offer. */
export function computeUpdatePlan(settings: AutoUpdateSettings, inv: WpInventory): UpdatePlan {
  const minor = settings.core
    ? inv.coreUpdates.filter((v) => isMinorCoreUpdate(inv.coreVersion, v)).sort((a, b) => compareVersions(b, a))[0] ?? null
    : null
  // Never a plugin switched off by the move: updating it would switch it back on.
  const pluginsWithUpdate = inv.plugins.filter((p) => p.update === 'available' && SLUG.test(p.name) && !isSwitchedOffByMove(p.name))
  const plugins =
    settings.plugins === 'all'
      ? pluginsWithUpdate.map((p) => p.name)
      : settings.plugins === 'selected'
        ? pluginsWithUpdate.filter((p) => settings.pluginList.includes(p.name)).map((p) => p.name)
        : []
  const themes = settings.themes ? inv.themes.filter((t) => t.update === 'available' && SLUG.test(t.name)).map((t) => t.name) : []
  return { core: minor, plugins, themes }
}

export function planIsEmpty(plan: UpdatePlan): boolean {
  return !plan.core && plan.plugins.length === 0 && plan.themes.length === 0
}

export interface UpdateChange {
  kind: 'core' | 'plugin' | 'theme'
  name: string
  title?: string
  from: string
  to: string
}

/** The updates a plan intends (from the inventory it was made from). */
export function plannedChanges(plan: UpdatePlan, before: WpInventory): UpdateChange[] {
  const out: UpdateChange[] = []
  if (plan.core && before.coreVersion) out.push({ kind: 'core', name: 'wordpress', title: 'WordPress', from: before.coreVersion, to: plan.core })
  for (const name of plan.plugins) {
    const p = before.plugins.find((x) => x.name === name)
    if (p) out.push({ kind: 'plugin', name, title: p.title || name, from: p.version, to: p.update_version || '?' })
  }
  for (const name of plan.themes) {
    const t = before.themes.find((x) => x.name === name)
    if (t) out.push({ kind: 'theme', name, title: t.title || name, from: t.version, to: t.update_version || '?' })
  }
  return out
}

/** What actually changed between two inventories (versions only). */
export function diffInventories(before: WpInventory, after: WpInventory): UpdateChange[] {
  const out: UpdateChange[] = []
  if (before.coreVersion && after.coreVersion && before.coreVersion !== after.coreVersion) {
    out.push({ kind: 'core', name: 'wordpress', title: 'WordPress', from: before.coreVersion, to: after.coreVersion })
  }
  for (const [kind, a, b] of [
    ['plugin', before.plugins, after.plugins],
    ['theme', before.themes, after.themes],
  ] as const) {
    for (const x of a) {
      const y = b.find((e) => e.name === x.name)
      if (y && y.version !== x.version) out.push({ kind, name: x.name, title: y.title || x.title || x.name, from: x.version, to: y.version })
    }
  }
  return out
}

const PATH_LABEL: Record<string, string> = { '/': 'the home page', '/wp-login.php': 'the sign-in page (wp-login.php)' }

/** Healthy = every checked path answered 200 without a PHP fatal error. */
export function evaluateHealth(checks: HealthCheck[]): { healthy: boolean; problems: string[] } {
  const problems: string[] = []
  for (const path of HEALTH_PATHS) {
    const label = PATH_LABEL[path] ?? path
    const c = checks.find((x) => x.path === path)
    if (!c) problems.push(`${label} could not be checked`)
    else if (c.status === 0) problems.push(`${label} did not answer`)
    else if (c.markers.length > 0) problems.push(`${label} shows a PHP error`)
    else if (c.status !== 200) problems.push(`${label} answered HTTP ${c.status}`)
  }
  return { healthy: problems.length === 0, problems }
}

/** Tonight's start for the nightly jobs: today 02:00 server-local. */
export function nightStart(now: Date): Date {
  const d = new Date(now)
  d.setHours(BACKUP_WINDOW_START_HOUR, 0, 0, 0)
  return d
}

export type AutoUpdateDecision =
  | { action: 'wait'; reason: 'outside_window' | 'done_tonight' | 'backup_running' | 'backup_retry_pending' | 'waiting_for_backup' }
  | { action: 'run'; reason: 'backup_ok'; backupId: string }
  | { action: 'backup_then_run'; reason: 'no_backup_tonight' }
  | { action: 'skip'; reason: 'backup_failed'; message: string }

/**
 * Pure: should this site's automatic updates run now, and on which backup?
 *
 * @param runsTonight     WpAutoUpdateRun rows since nightStart(now)
 * @param backupsTonight  scheduled WebsiteBackup rows since nightStart(now)
 */
export function autoUpdateDecision(input: {
  now: Date
  runsTonight: Array<{ startedAt: Date; status: string }>
  backupsTonight: Array<{ id: string; createdAt: Date; status: string }>
}): AutoUpdateDecision {
  const { now } = input
  const hour = now.getHours()
  if (hour < AUTO_UPDATE_WINDOW_START_HOUR || hour >= AUTO_UPDATE_WINDOW_END_HOUR) return { action: 'wait', reason: 'outside_window' }
  const since = nightStart(now).getTime()
  if (input.runsTonight.some((r) => r.startedAt.getTime() >= since)) return { action: 'wait', reason: 'done_tonight' }

  const backups = input.backupsTonight.filter((b) => b.createdAt.getTime() >= since)
  if (backups.length === 0) {
    // The nightly scheduler takes sites up to 05:00; after that, take one here.
    return hour < BACKUP_WINDOW_END_HOUR ? { action: 'wait', reason: 'waiting_for_backup' } : { action: 'backup_then_run', reason: 'no_backup_tonight' }
  }
  const latest = backups.reduce((a, b) => (a.createdAt > b.createdAt ? a : b))
  if (latest.status === 'running' || latest.status === 'pending') {
    return now.getTime() - latest.createdAt.getTime() < 3 * 60 * 60_000
      ? { action: 'wait', reason: 'backup_running' }
      : { action: 'skip', reason: 'backup_failed', message: "Tonight's backup did not finish, so nothing was updated." }
  }
  if (latest.status === 'completed') return { action: 'run', reason: 'backup_ok', backupId: latest.id }
  if (latest.status === 'partial') {
    return { action: 'skip', reason: 'backup_failed', message: "Tonight's backup was incomplete, so nothing was updated." }
  }
  // Failed: the nightly scheduler retries once inside its window.
  if (backups.length < BACKUP_MAX_ATTEMPTS_PER_DAY && hour < BACKUP_WINDOW_END_HOUR) return { action: 'wait', reason: 'backup_retry_pending' }
  return { action: 'skip', reason: 'backup_failed', message: "Tonight's backup failed, so nothing was updated." }
}

// ─── Running ───────────────────────────────────────────────────────────────

export type RunStatus = 'running' | 'updated' | 'no_updates' | 'skipped' | 'failed'

export interface AutoUpdateDeps {
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  readInventory?: (site: Site, demo: boolean) => Promise<WpInventory>
  applyUpdates?: (site: Site, demo: boolean, plan: UpdatePlan) => Promise<{ ok: boolean; error?: string; output: string }>
  checkHealth?: (site: Site, demo: boolean, host?: string | null) => Promise<HealthCheck[]>
  createBackup?: (projectId: string, opts: { type: BackupType; note: string }) => Promise<BackupResult>
  restoreBackup?: (projectId: string, backupId: string) => Promise<RestoreResult>
  notifyOwner?: (n: OwnerNotice) => Promise<void>
  alertAdmins?: (title: string, message: string) => Promise<void>
}

export interface OwnerNotice {
  ownerId: string
  projectId: string
  siteName: string
  siteUrl: string | null
  outcome: 'updated' | 'failed'
  changes: UpdateChange[]
  reason: string | null
  restored: boolean | null
  paused: boolean
}

export interface RunOutcome {
  /** busy: another run holds the site; refused: not runnable now (nothing recorded). */
  status: RunStatus | 'busy' | 'refused'
  runId?: string
  message: string
  changes?: UpdateChange[]
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const siteLeaseName = (projectId: string) => `wp-auto-update:${projectId}`

/** Default owner notice: in-app notification + email (if they want website emails). */
async function notifyOwnerReal(n: OwnerNotice): Promise<void> {
  const [{ createNotification, wantsEmail }, { sendWordPressAutoUpdateEmail, wordPressAutoUpdateEmailWords }] = await Promise.all([
    import('@/lib/notifications'),
    import('@/lib/email'),
  ])
  const input = { outcome: n.outcome, changes: n.changes, reason: n.reason, restored: n.restored, paused: n.paused }
  const words = wordPressAutoUpdateEmailWords(n.siteName, input)
  await createNotification({
    userId: n.ownerId,
    title: words.title,
    message: [words.intro, ...words.lines].join(' ').slice(0, 1000),
    type: n.outcome === 'updated' ? 'success' : 'warning',
    link: `/?tab=hosting&project=${n.projectId}#wordpress`,
    category: 'deployment',
  }).catch(() => {})
  if (!(await wantsEmail(n.ownerId, 'deployment'))) return
  const owner = await db.user.findUnique({ where: { id: n.ownerId }, select: { email: true } })
  if (owner?.email) await sendWordPressAutoUpdateEmail(owner.email, n.siteName, input, n.siteUrl).catch(() => {})
}

async function alertAdminsReal(title: string, message: string): Promise<void> {
  const { notifySuperAdmins } = await import('@/lib/admin-alerts')
  await notifySuperAdmins({ title, message })
}

async function createBackupReal(projectId: string, opts: { type: BackupType; note: string }): Promise<BackupResult> {
  const { createBackup } = await import('@/lib/vps/backups')
  return createBackup(projectId, { ...opts, lockWaitMs: 10 * 60_000 })
}

async function restoreBackupReal(projectId: string, backupId: string): Promise<RestoreResult> {
  const { restoreBackup } = await import('@/lib/vps/backups')
  return restoreBackup(projectId, backupId)
}

/** Is a run of this site in progress (lease held, or a recent 'running' row)? */
export async function isAutoUpdateRunning(projectId: string): Promise<boolean> {
  const lock = await db.cronLock.findUnique({ where: { name: siteLeaseName(projectId) } })
  if (lock && lock.lockedUntil.getTime() > Date.now()) return true
  const row = await db.wpAutoUpdateRun.findFirst({
    where: { projectId, status: 'running', startedAt: { gt: new Date(Date.now() - STALE_RUN_MS) } },
    select: { id: true },
  })
  return !!row
}

/** Runs a crashed panel left 'running' are closed as failed. */
export async function closeStaleRuns(projectId?: string): Promise<number> {
  const res = await db.wpAutoUpdateRun.updateMany({
    where: { ...(projectId ? { projectId } : {}), status: 'running', startedAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
    data: { status: 'failed', message: 'The run was interrupted (the panel restarted) before it finished.', finishedAt: new Date() },
  })
  return res.count
}

/**
 * One automatic-update run of one site. Never throws for expected failures:
 * the outcome is recorded on the run row and returned.
 *
 * @param backupId  tonight's completed backup to restore if needed; null/
 *                  undefined = take a fresh backup first
 */
export async function runAutoUpdateForSite(
  projectId: string,
  opts: { trigger: 'scheduled' | 'manual'; backupId?: string | null; actorUserId?: string; deps?: AutoUpdateDeps }
): Promise<RunOutcome> {
  const d = opts.deps ?? {}
  const now = d.now ?? (() => new Date())
  const sleep = d.sleep ?? sleepReal
  const readInventory = d.readInventory ?? realReadInventory
  const applyUpdates = d.applyUpdates ?? realApplyUpdates
  const checkHealth = d.checkHealth ?? realCheckHealth
  const createBackup = d.createBackup ?? createBackupReal
  const restoreBackup = d.restoreBackup ?? restoreBackupReal
  const notifyOwner = d.notifyOwner ?? notifyOwnerReal
  const alertAdmins = d.alertAdmins ?? alertAdminsReal
  const startedAt = now().getTime()

  const holder = await acquireCronLease(siteLeaseName(projectId), SITE_LEASE_MS)
  if (!holder) return { status: 'busy', message: 'Automatic updates are already running for this website.' }
  try {
    let site: Site
    let demo: boolean
    try {
      const loaded = await loadSite(projectId)
      site = loaded.project
      demo = loaded.demo
    } catch (err) {
      if (err instanceof SiteToolError) return { status: 'refused', message: err.message }
      throw err
    }
    if (site.status !== 'running') {
      return { status: 'refused', message: 'This website is not running, so it is not updated. Start it from the Container tab first.' }
    }
    const settings = settingsFromRow(await db.wpAutoUpdateSetting.findUnique({ where: { projectId } }))
    if (!settings.enabled) return { status: 'refused', message: 'Automatic updates are off for this website.' }
    if (settings.pausedAt) {
      return { status: 'refused', message: 'Automatic updates are paused after a failed update. Turn them on again to resume.' }
    }
    if (await findInFlightDeployment(projectId)) {
      return { status: 'refused', message: 'A settings change is running for this website. Try again when it has finished.' }
    }

    const names = { containerName: site.containerName, deployPath: site.deployPath, slug: site.slug, subdomain: site.subdomain }
    const clean = (s: string) => scrubInternals(s, names).slice(0, 1000)
    const domains = await db.websiteDomain.findMany({ where: { projectId }, select: { domain: true, verified: true, isPrimary: true } })
    const host = siteHostname({ customDomain: site.customDomain, websiteDomains: domains })
    const run = await db.wpAutoUpdateRun.create({ data: { projectId, trigger: opts.trigger, status: 'running' } })

    const finish = async (r: {
      status: Exclude<RunStatus, 'running'>
      message: string
      changes?: UpdateChange[]
      health?: HealthCheck[]
      restored?: boolean | null
      backupId?: string | null
      paused?: boolean
    }): Promise<RunOutcome> => {
      forgetWordPressOverview(projectId)
      const message = clean(r.message)
      const changes = r.changes ?? []
      await db.wpAutoUpdateRun.update({
        where: { id: run.id },
        data: {
          status: r.status,
          message,
          changes: JSON.stringify(changes),
          health: r.health ? JSON.stringify(r.health) : null,
          restored: r.restored ?? null,
          ...(r.backupId !== undefined ? { backupId: r.backupId } : {}),
          finishedAt: new Date(),
        },
      })
      await pruneRuns(projectId)
      if (r.status !== 'no_updates') {
        await logAudit({
          userId: opts.actorUserId ?? site.userId,
          action: r.status === 'skipped' ? 'project.wordpress.auto_update_skipped' : 'project.wordpress.auto_update',
          resource: 'project',
          resourceId: projectId,
          status: r.status === 'updated' ? 'success' : 'failure',
          metadata: { runId: run.id, trigger: opts.trigger, automatic: opts.trigger === 'scheduled', changes, restored: r.restored ?? null, message },
        }).catch(() => {})
      }
      if (r.status === 'updated' || r.status === 'failed') {
        await notifyOwner({
          ownerId: site.userId,
          projectId,
          siteName: site.name,
          siteUrl: host ? `https://${host}` : null,
          outcome: r.status,
          changes,
          reason: r.status === 'failed' ? message : null,
          restored: r.restored ?? null,
          paused: !!r.paused,
        }).catch((err) => console.error('[wp-auto-update] owner notice failed:', err instanceof Error ? err.message : err))
      }
      console.log(`[wp-auto-update] ${site.name} (${projectId}): ${r.status} — ${message}`)
      return { status: r.status, runId: run.id, message, changes }
    }

    // 1. What is installed, what is on offer.
    let before: WpInventory
    try {
      before = await readInventory(site, demo)
    } catch (err) {
      return finish({ status: 'failed', message: `WordPress could not be read: ${errText(err)} Nothing was changed.` })
    }
    const plan = computeUpdatePlan(settings, before)
    if (planIsEmpty(plan)) return finish({ status: 'no_updates', message: 'Everything selected for automatic updates is up to date.' })
    const intended = plannedChanges(plan, before)

    // 2. Healthy before? Otherwise the result could not be judged.
    const baseline = evaluateHealth(await safeHealth(checkHealth, site, demo, host))
    if (!baseline.healthy) {
      return finish({
        status: 'skipped',
        changes: intended,
        message: `The site was not answering normally before updating (${baseline.problems.join('; ')}), so nothing was updated.`,
      })
    }

    // 3. The backup to come back to.
    let backupId: string | null = null
    if (opts.backupId) {
      const b = await db.websiteBackup.findFirst({ where: { id: opts.backupId, projectId }, select: { id: true, status: true } })
      if (b?.status === 'completed') backupId = b.id
    }
    if (!backupId) {
      let r: BackupResult
      try {
        r = await createBackup(projectId, {
          type: opts.trigger === 'manual' ? 'manual' : 'scheduled',
          note: opts.trigger === 'manual' ? 'Before WordPress updates' : 'Daily automatic backup (before WordPress updates)',
        })
      } catch (err) {
        r = { id: '', filename: '', sizeBytes: 0, status: 'failed', message: errText(err) }
      }
      if (r.status !== 'completed' || !r.id) {
        return finish({
          status: 'skipped',
          changes: intended,
          message: `The backup before updating did not complete (${r.message}), so nothing was updated.`,
        })
      }
      backupId = r.id
    }
    await db.wpAutoUpdateRun.update({ where: { id: run.id }, data: { backupId } })
    if (now().getTime() - startedAt > AUTO_UPDATE_SITE_BUDGET_MS) {
      return finish({ status: 'skipped', changes: intended, backupId, message: 'Taking the backup took too long tonight, so nothing was updated.' })
    }

    // 4. Update.
    let applied: { ok: boolean; error?: string; output: string }
    try {
      applied = await applyUpdates(site, demo, plan)
    } catch (err) {
      applied = { ok: false, error: errText(err), output: '' }
    }

    // 5. Healthy after? A few attempts: caches and opcache warm up.
    let checks: HealthCheck[] = []
    let verdict = { healthy: false, problems: ['the site could not be checked'] }
    for (let i = 0; i < HEALTH_ATTEMPTS; i++) {
      if (i > 0) await sleep(HEALTH_RETRY_MS)
      checks = await safeHealth(checkHealth, site, demo, host)
      verdict = evaluateHealth(checks)
      if (verdict.healthy) break
    }
    if (!verdict.healthy) {
      let restored = false
      let restoreMessage = ''
      try {
        const r = await restoreBackup(projectId, backupId)
        restored = r.ok
        restoreMessage = r.message
      } catch (err) {
        restoreMessage = errText(err)
      }
      const problems = verdict.problems.join('; ')
      if (restored) {
        await db.wpAutoUpdateSetting.update({
          where: { projectId },
          data: { pausedAt: new Date(), pausedReason: clean(`Updates were undone on ${new Date().toISOString().slice(0, 10)}: ${problems}.`) },
        })
      } else {
        await alertAdmins(
          'WordPress auto-update: restore failed',
          `After automatic updates, ${site.name} (${projectId}) failed its health check (${problems}) and restoring backup ${backupId} did not complete: ${restoreMessage}`.slice(0, 1500)
        ).catch(() => {})
      }
      return finish({
        status: 'failed',
        changes: intended,
        health: checks,
        restored,
        backupId,
        paused: restored,
        message: restored
          ? `After updating, ${problems}. The backup from before the update was restored, and automatic updates are paused for this site.`
          : `After updating, ${problems}, and restoring the backup did not finish (${restoreMessage}).`,
      })
    }

    // 6. What changed.
    let changes: UpdateChange[]
    try {
      changes = diffInventories(before, await readInventory(site, demo))
    } catch {
      changes = applied.ok ? intended : []
    }
    if (!applied.ok && changes.length === 0) {
      return finish({
        status: 'failed',
        changes: intended,
        health: checks,
        backupId,
        message: `The updates could not be installed (${applied.error || 'WordPress reported an error'}). The site still answers normally.`,
      })
    }
    return finish({
      status: 'updated',
      changes,
      health: checks,
      backupId,
      message:
        `${changes.length} update${changes.length === 1 ? '' : 's'} installed and the site checked afterwards.` +
        (applied.ok ? '' : ` Some updates did not install (${applied.error || 'WordPress reported an error'}).`),
    })
  } finally {
    await releaseCronLease(siteLeaseName(projectId), holder)
  }
}

async function safeHealth(
  check: NonNullable<AutoUpdateDeps['checkHealth']>,
  site: Site,
  demo: boolean,
  host: string | null
): Promise<HealthCheck[]> {
  try {
    return await check(site, demo, host)
  } catch (err) {
    console.error('[wp-auto-update] health check failed to run:', errText(err))
    return []
  }
}

function errText(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.endsWith('.') ? m : `${m}.`
}

async function pruneRuns(projectId: string): Promise<void> {
  const old = await db.wpAutoUpdateRun.findMany({
    where: { projectId },
    orderBy: { startedAt: 'desc' },
    skip: KEEP_RUNS,
    select: { id: true },
  })
  if (old.length) await db.wpAutoUpdateRun.deleteMany({ where: { id: { in: old.map((r) => r.id) } } }).catch(() => {})
}

// ─── Manual run ("Run now") ────────────────────────────────────────────────

const inflight = new Map<string, Promise<RunOutcome>>()
export function manualRunPromise(projectId: string): Promise<RunOutcome> | undefined {
  return inflight.get(projectId)
}

/**
 * Start a run now in the background (it takes a fresh backup first). The
 * caller has checked permissions. Returns a refusal the route can show.
 */
export async function startManualAutoUpdate(
  projectId: string,
  actorUserId: string,
  deps?: AutoUpdateDeps
): Promise<{ ok: true } | { ok: false; status: 409; error: string }> {
  await closeStaleRuns(projectId)
  const settings = settingsFromRow(await db.wpAutoUpdateSetting.findUnique({ where: { projectId } }))
  if (!settings.enabled) return { ok: false, status: 409, error: 'Turn automatic updates on and save first.' }
  if (settings.pausedAt) return { ok: false, status: 409, error: 'Automatic updates are paused after a failed update. Turn them on again first.' }
  if (inflight.has(projectId) || (await isAutoUpdateRunning(projectId))) {
    return { ok: false, status: 409, error: 'Automatic updates are already running for this website.' }
  }
  if (await findInFlightDeployment(projectId)) {
    return { ok: false, status: 409, error: 'A settings change is running for this website. Try again when it has finished.' }
  }
  const work = runAutoUpdateForSite(projectId, { trigger: 'manual', backupId: null, actorUserId, deps })
    .catch((err): RunOutcome => {
      console.error('[wp-auto-update] manual run crashed:', err)
      return { status: 'failed', message: 'The run stopped unexpectedly.' }
    })
    .finally(() => inflight.delete(projectId))
  inflight.set(projectId, work)
  return { ok: true }
}

// ─── Nightly sweep ─────────────────────────────────────────────────────────

export interface AutoUpdateSweepSummary {
  eligible: number
  started: Array<{ projectId: string; status: RunOutcome['status'] }>
  skipped: Array<{ projectId: string; reason: string }>
  waiting: Array<{ projectId: string; reason: string }>
}

/**
 * One pass of the nightly scheduler: every enabled site whose backup is ready
 * gets its run, one at a time. Outside the window it returns at once.
 */
export async function runWordPressAutoUpdates(
  opts: { deps?: AutoUpdateDeps; maxPerRun?: number; budgetMs?: number } = {}
): Promise<AutoUpdateSweepSummary> {
  const nowFn = opts.deps?.now ?? (() => new Date())
  const start = nowFn()
  const summary: AutoUpdateSweepSummary = { eligible: 0, started: [], skipped: [], waiting: [] }
  const hour = start.getHours()
  if (hour < AUTO_UPDATE_WINDOW_START_HOUR || hour >= AUTO_UPDATE_WINDOW_END_HOUR) return summary

  await closeStaleRuns()
  const rows = await db.wpAutoUpdateSetting.findMany({
    where: {
      enabled: true,
      pausedAt: null,
      project: {
        status: 'running',
        environment: 'production',
        deployPath: { not: null },
        serverId: { not: null },
        user: { status: 'active' },
      },
    },
    select: { projectId: true, project: { select: { deploymentMethod: true, stack: true, framework: true, createdAt: true } } },
  })
  const sites = rows
    .filter((r) => isWordPressSite(r.project))
    .sort((a, b) => a.project.createdAt.getTime() - b.project.createdAt.getTime())
    .map((r) => r.projectId)
  summary.eligible = sites.length
  if (sites.length === 0) return summary

  const since = nightStart(start)
  const [runs, backups] = await Promise.all([
    db.wpAutoUpdateRun.findMany({ where: { projectId: { in: sites }, startedAt: { gte: since } }, select: { projectId: true, startedAt: true, status: true } }),
    db.websiteBackup.findMany({
      where: { projectId: { in: sites }, type: 'scheduled', createdAt: { gte: since } },
      select: { id: true, projectId: true, createdAt: true, status: true },
    }),
  ])

  const maxPerRun = opts.maxPerRun ?? AUTO_UPDATE_MAX_SITES_PER_SWEEP
  const budget = opts.budgetMs ?? AUTO_UPDATE_SWEEP_BUDGET_MS
  for (const projectId of sites) {
    const now = nowFn()
    if (summary.started.length >= maxPerRun || now.getTime() - start.getTime() > budget || now.getHours() >= AUTO_UPDATE_WINDOW_END_HOUR) break
    const decision = autoUpdateDecision({
      now,
      runsTonight: runs.filter((r) => r.projectId === projectId),
      backupsTonight: backups.filter((b) => b.projectId === projectId),
    })
    if (decision.action === 'wait') {
      summary.waiting.push({ projectId, reason: decision.reason })
      continue
    }
    if (decision.action === 'skip') {
      // Recorded once per night, so the owner sees why nothing happened.
      await db.wpAutoUpdateRun.create({
        data: { projectId, trigger: 'scheduled', status: 'skipped', message: decision.message, finishedAt: new Date() },
      })
      const owner = await db.project.findUnique({ where: { id: projectId }, select: { userId: true } })
      await logAudit({
        userId: owner?.userId,
        action: 'project.wordpress.auto_update_skipped',
        resource: 'project',
        resourceId: projectId,
        status: 'failure',
        metadata: { trigger: 'scheduled', automatic: true, reason: decision.reason, message: decision.message },
      }).catch(() => {})
      summary.skipped.push({ projectId, reason: decision.reason })
      continue
    }
    const outcome = await runAutoUpdateForSite(projectId, {
      trigger: 'scheduled',
      backupId: decision.action === 'run' ? decision.backupId : null,
      deps: opts.deps,
    }).catch((err): RunOutcome => {
      console.error(`[wp-auto-update] run of ${projectId} crashed:`, err)
      return { status: 'failed', message: 'The run stopped unexpectedly.' }
    })
    if (outcome.status === 'refused' || outcome.status === 'busy') summary.waiting.push({ projectId, reason: outcome.status })
    else summary.started.push({ projectId, status: outcome.status })
  }
  if (summary.started.length || summary.skipped.length) {
    console.log(
      `[wp-auto-update] sweep: eligible=${summary.eligible} ran=${summary.started.map((s) => s.status).join(',') || 0} skipped=${summary.skipped.length}`
    )
  }
  return summary
}

// ─── For the API ───────────────────────────────────────────────────────────

export interface RunView {
  id: string
  trigger: string
  status: string
  message: string | null
  changes: UpdateChange[]
  restored: boolean | null
  backupId: string | null
  startedAt: string
  finishedAt: string | null
}

export function runView(r: {
  id: string
  trigger: string
  status: string
  message: string | null
  changes: string
  restored: boolean | null
  backupId: string | null
  startedAt: Date
  finishedAt: Date | null
}): RunView {
  let changes: UpdateChange[] = []
  try {
    const v = JSON.parse(r.changes)
    if (Array.isArray(v)) changes = v as UpdateChange[]
  } catch {
    changes = []
  }
  return {
    id: r.id,
    trigger: r.trigger,
    status: r.status,
    message: r.message,
    changes,
    restored: r.restored,
    backupId: r.backupId,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
  }
}
