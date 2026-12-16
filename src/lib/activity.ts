/**
 * The dashboard's Recent activity and WordPress activity, as pure functions
 * (unit-tested in tests/unit/activity.test.ts).
 *
 *  - Automation log actions in customer words ("Assign Server" meant nothing
 *    to a customer).
 *  - A failed scheduled backup stays in Recent activity only while it is the
 *    site's latest backup outcome: once a later backup of the same site
 *    succeeded, the failure is old news and is left out.
 *  - WordPress activity per day: installs and settings changes (the site's
 *    runs, lib/site-type runPurpose) and WordPress updates (the audit log's
 *    project.wordpress.* entries). Only what is recorded is counted.
 */

export interface ActivityEntry {
  id: string
  type: string
  message: string
  time: string
  status: string
  /** The website it is about, when there is one. */
  projectId?: string | null
  /** The automation action (create_backup, enable_ssl…), for log entries. */
  action?: string | null
}

/** Automation actions in customer words. Unknown ones are title-cased. */
const ACTION_WORDS: Record<string, string> = {
  create_user_workspace: 'Account set up',
  assign_server: 'Hosting space reserved',
  enable_ssl: 'HTTPS enabled',
  deploy_template: 'Website set up',
  register_domain: 'Domain registered',
  setup_dns: 'DNS records set up',
  link_domain: 'Domain connected to a website',
  create_backup: 'Scheduled backup',
}

/** Log actions that are bookkeeping, not something that happened for the customer. */
const SILENT_ACTIONS = new Set(['no_action'])

export function activityMessage(action: string | null | undefined, eventType?: string | null): string {
  const key = (action || '').trim()
  if (ACTION_WORDS[key]) return ACTION_WORDS[key]
  const raw = key || (eventType || '').trim()
  if (!raw) return 'Automation event'
  const words = raw.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function isSilentAction(action: string | null | undefined): boolean {
  return SILENT_ACTIONS.has((action || '').trim())
}

export function isFailedBackup(entry: Pick<ActivityEntry, 'action' | 'status'>): boolean {
  return entry.action === 'create_backup' && entry.status === 'failed'
}

/**
 * Leave out failed backups that a later successful backup of the same site
 * has made old news. A failure stays when it is the site's latest outcome,
 * when nothing is known about the site's backups, or when it has no site.
 *
 * @param lastSuccessByProject  the newest completed backup per site
 *                              (GET /api/hosting lastBackupAt)
 */
export function hideResolvedBackupFailures<T extends ActivityEntry>(
  entries: readonly T[],
  lastSuccessByProject: Readonly<Record<string, string | null | undefined>>
): T[] {
  return entries.filter((e) => {
    if (!isFailedBackup(e) || !e.projectId) return true
    const success = lastSuccessByProject[e.projectId]
    if (!success) return true
    return new Date(success).getTime() <= new Date(e.time).getTime()
  })
}

// ── WordPress activity ────────────────────────────────────────────────────

/** Audit actions that are WordPress updates (core, plugins, themes). */
export const WORDPRESS_UPDATE_ACTIONS: readonly string[] = [
  'project.wordpress.core_update',
  'project.wordpress.plugin_update',
  'project.wordpress.plugins_update_all',
  'project.wordpress.theme_update',
  // Automatic updates (lib/wp-auto-update): counted when they succeeded.
  'project.wordpress.auto_update',
]

export function isWordPressUpdate(action: string | null | undefined): boolean {
  return WORDPRESS_UPDATE_ACTIONS.includes(action || '')
}

export interface WordPressRun {
  createdAt: string
  status: string
  purpose?: string
}

export interface WordPressUpdate {
  createdAt: string
  action: string
  status?: string
}

export interface WordPressActivityDay {
  /** YYYY-MM-DD (UTC, like the deployment chart). */
  date: string
  /** Short weekday ("Mon"). */
  day: string
  /** Installs and settings changes that finished. */
  changes: number
  /** WordPress core, plugin and theme updates. */
  updates: number
  /** Installs and settings changes that failed. */
  failed: number
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const FAILED = new Set(['failed', 'rolled_back'])
const DONE = new Set(['live', 'superseded'])

/**
 * The last `days` days (today included) of WordPress activity. Runs still in
 * progress count nowhere yet; only update entries recorded as successful
 * count as updates.
 */
export function wordpressActivity(
  runs: readonly WordPressRun[],
  updates: readonly WordPressUpdate[],
  now: Date = new Date(),
  days = 7
): { days: WordPressActivityDay[]; changes: number; updates: number; failed: number } {
  const out: WordPressActivityDay[] = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now)
    d.setUTCDate(d.getUTCDate() - i)
    out.push({ date: d.toISOString().slice(0, 10), day: DAY_NAMES[d.getUTCDay()], changes: 0, updates: 0, failed: 0 })
  }
  const byDate = new Map(out.map((d) => [d.date, d]))
  const dateOf = (iso: string) => {
    const t = new Date(iso)
    return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10)
  }
  for (const r of runs) {
    if (r.purpose !== 'install' && r.purpose !== 'apply') continue
    const day = byDate.get(dateOf(r.createdAt) ?? '')
    if (!day) continue
    if (FAILED.has(r.status)) day.failed++
    else if (DONE.has(r.status)) day.changes++
  }
  for (const u of updates) {
    if (!isWordPressUpdate(u.action) || (u.status && u.status !== 'success')) continue
    const day = byDate.get(dateOf(u.createdAt) ?? '')
    if (day) day.updates++
  }
  return {
    days: out,
    changes: out.reduce((n, d) => n + d.changes, 0),
    updates: out.reduce((n, d) => n + d.updates, 0),
    failed: out.reduce((n, d) => n + d.failed, 0),
  }
}
