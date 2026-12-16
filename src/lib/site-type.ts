/**
 * What kind of website a project is, and the words that fit it.
 * ============================================================
 *
 * A coded app (Node, PHP app, Laravel, Python, static, Docker) is *deployed*:
 * each run builds and releases a new version from its source, so deploy
 * history, build logs, branches, commits and GitHub all mean something.
 *
 * A managed one-click app (WordPress) is *installed* once. In this panel it
 * runs in its own container; the first run installs it, and every later run
 * re-applies the site's settings (configuration, PHP/Apache sizing, HTTPS) to
 * the same files and database. Its content is never rebuilt from a source, so
 * "Redeploy", "Commit auto-17", "Branch main" or a build log are developer
 * words for something that did not happen. Its updates live in the WordPress
 * tab instead.
 *
 * Exception: a managed app whose files come from Git is still deployed from
 * that repository, so it keeps the developer view.
 *
 * Pure and dependency-free: used by client components, API routes, emails and
 * the operator console alike, and unit-tested (tests/unit/site-type.test.ts).
 */

export interface SiteTypeInput {
  deploymentMethod?: string | null
  stack?: string | null
  framework?: string | null
  deploymentSource?: string | null
  sourceProvider?: string | null
  repoUrl?: string | null
}

/** One-click apps the panel installs and manages, by Project field value. */
const MANAGED_APPS: Record<string, string> = {
  wordpress: 'WordPress',
}

const GIT_PROVIDERS = new Set(['github', 'gitlab', 'bitbucket', 'custom'])

/** The managed app's product name ("WordPress"), or null for a coded app. */
export function managedAppName(p: SiteTypeInput | null | undefined): string | null {
  if (!p) return null
  for (const v of [p.deploymentMethod, p.stack, p.framework]) {
    const key = (v || '').toLowerCase()
    if (key && MANAGED_APPS[key]) return MANAGED_APPS[key]
  }
  return null
}

export function isWordPressSite(p: SiteTypeInput | null | undefined): boolean {
  return managedAppName(p) === 'WordPress'
}

/**
 * The site's files come from a Git repository, so a run pulls new code.
 * Older rows carry no deploymentSource; a repository URL alone then counts.
 */
export function isGitSourced(p: SiteTypeInput | null | undefined): boolean {
  if (!p || !p.repoUrl) return false
  const source = (p.deploymentSource || '').toLowerCase()
  if (source === 'git') return true
  // No recorded source: a known Git provider, or a repository URL alone.
  if (!source) return !p.sourceProvider || GIT_PROVIDERS.has(p.sourceProvider.toLowerCase())
  return false
}

/**
 * Whether deploy history, build logs, branch/commit columns, GitHub and
 * auto-deploy apply to this site. False only for a managed app that is not
 * Git-sourced.
 */
export function usesDeployPipeline(p: SiteTypeInput | null | undefined): boolean {
  return !managedAppName(p) || isGitSourced(p)
}

/**
 * Can this site be deployed from a Git repository? The GitHub panel and
 * pipelines share this rule: a coded app (or a Git-sourced managed app) whose
 * source is Git, or not chosen yet. A WordPress install or a site built from
 * uploaded files is never rebuilt from a repository, so a repository
 * connection or a pipeline on it would be a setting nothing obeys.
 */
export function canDeployFromGit(p: SiteTypeInput | null | undefined): boolean {
  if (!p || !usesDeployPipeline(p)) return false
  const source = (p.deploymentSource || '').toLowerCase()
  return !source || source === 'git'
}

/** Why a pipeline on this site does not run, for people. */
export const PIPELINE_NOT_GIT_MESSAGE =
  'This website is not deployed from Git, so its pipelines do not run. Pipelines run only for websites deployed from a Git repository.'

// ── Deployment status ──────────────────────────────────────────────────────
//
// A deployment that finished successfully is 'live'. When a newer one goes
// live, the deployer marks the earlier ones 'superseded' ("Replaced"): only
// one run of a project is serving the site at any time. Rows written before
// that rule exist are corrected at read time by withReplacedRuns, so no data
// migration is needed.

/** Statuses of a run that finished successfully (serving now, or replaced since). */
export const SUCCESSFUL_RUN_STATUSES: readonly string[] = ['live', 'superseded']

/** Did this run finish successfully? True for the live run and replaced ones. */
export function isSuccessfulRun(status: string | null | undefined): boolean {
  return SUCCESSFUL_RUN_STATUSES.includes(status || '')
}

/** A deployment status in words: "Live", "Replaced", "Failed"… */
export function deployStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'live':
      return 'Live'
    case 'superseded':
      return 'Replaced'
    case 'failed':
      return 'Failed'
    case 'building':
      return 'Building'
    case 'deploying':
      return 'Deploying'
    case 'queued':
      return 'Queued'
    case 'rolled_back':
      return 'Rolled back'
    case 'cancelled':
      return 'Cancelled'
    default:
      return status ? status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ') : 'Unknown'
  }
}

interface RunRow {
  id: string
  status: string
  createdAt: string | Date
  projectId?: string | null
}

/**
 * Read-time fallback for history written before superseding existed: in each
 * project only the newest 'live' run stays live, older 'live' ones read as
 * 'superseded'. Rows keep their order; nothing else changes. Rows without a
 * projectId are treated as one project (a single site's history).
 *
 * Works on any newest-first slice of a history as well as on a full one: the
 * newest live run in a newest-first prefix is the newest live run overall.
 */
export function withReplacedRuns<T extends RunRow>(rows: T[]): T[] {
  const newestLive = new Map<string, { id: string; at: number }>()
  for (const r of rows) {
    if (r.status !== 'live') continue
    const key = r.projectId ?? ''
    const at = new Date(r.createdAt).getTime()
    const cur = newestLive.get(key)
    if (!cur || at > cur.at || (at === cur.at && r.id > cur.id)) newestLive.set(key, { id: r.id, at })
  }
  return rows.map((r) =>
    r.status === 'live' && newestLive.get(r.projectId ?? '')?.id !== r.id ? { ...r, status: 'superseded' } : r
  )
}

/**
 * Can the site be rolled back to this run? Only a replaced run with a real Git
 * commit: the live one is already what is running, and a run without a commit
 * names no version to return to.
 */
export function canRollBackTo(d: { status: string; commit?: string | null } | null | undefined): boolean {
  return !!d && d.status === 'superseded' && shortCommit(d.commit) !== null
}

/** What one run (a Deployment row) did for this site. */
export type RunPurpose = 'install' | 'apply' | 'deploy'

export function runPurpose(p: SiteTypeInput | null | undefined, isFirstRun: boolean): RunPurpose {
  if (usesDeployPipeline(p)) return 'deploy'
  return isFirstRun ? 'install' : 'apply'
}

/** Every sentence a page needs to talk about running this site. */
export interface SiteWords {
  /** True for a managed app (no deploy pipeline). */
  managed: boolean
  /** Primary button: "Install WordPress", "Apply settings", "Deploy", "Redeploy". */
  action: string
  /** Tooltip / help line for that button. */
  actionHint: string
  /** Status badge while a run is going: "Installing WordPress", "Applying settings", "Deploying". */
  progressLabel: string
  progressDetail: string
  /** Toasts. */
  started: string
  startedDetail: string
  finished: string
  finishedDetail: string
  failed: string
  failedDetail: string
  /** Status badge when the site is not running because the last run failed. */
  failedLabel: string
  /** Button that runs it again after a failure. */
  retry: string
  /** Lower-case noun for messages: "install", "settings change", "deploy". */
  noun: string
}

/**
 * @param installed  the site has completed a run at least once (it has a
 *                   successful deployment or a lastDeployedAt). Decides
 *                   between "Install" and "Apply settings" for a managed
 *                   app, and "Deploy" vs "Redeploy" for a coded one.
 */
export function siteWords(p: SiteTypeInput | null | undefined, opts: { installed: boolean }): SiteWords {
  const app = usesDeployPipeline(p) ? null : managedAppName(p)
  if (app && !opts.installed) {
    return {
      managed: true,
      action: `Install ${app}`,
      actionHint: `Installs ${app} with a fresh database. Takes a minute or two.`,
      progressLabel: `Installing ${app}`,
      progressDetail: `${app} is being installed. This usually takes a minute or two.`,
      started: `Installing ${app}…`,
      startedDetail: 'This page updates by itself when it finishes.',
      finished: `${app} installed`,
      finishedDetail: 'Your site is ready. Sign in to the admin area to start building it.',
      failed: `The ${app} install did not finish`,
      failedDetail: 'Nothing was published. Try the install again, or contact support if it keeps failing.',
      failedLabel: 'Install failed',
      retry: 'Retry install',
      noun: 'install',
    }
  }
  if (app) {
    return {
      managed: true,
      action: 'Apply settings',
      actionHint:
        'Re-applies configuration, PHP limits and HTTPS to your site. Your files, content and database are not changed.',
      progressLabel: 'Applying settings',
      progressDetail:
        'Your site settings are being re-applied. Your files and database are not changed; the site may be unavailable for a few seconds.',
      started: 'Applying settings…',
      startedDetail: 'This page updates by itself when it finishes.',
      finished: 'Settings applied',
      finishedDetail: 'Your site is running with its current settings.',
      failed: 'The settings could not be applied',
      failedDetail: 'Your files and database were not changed. Try again, or contact support if it keeps failing.',
      failedLabel: 'Not running',
      retry: 'Try again',
      noun: 'settings change',
    }
  }
  return {
    managed: false,
    action: opts.installed ? 'Redeploy' : 'Deploy',
    actionHint: opts.installed
      ? 'Builds and releases your site again from its source.'
      : 'Builds and releases your site from its source.',
    progressLabel: 'Deploying',
    progressDetail: 'A new version is being deployed. Visitors keep seeing the current version until it finishes.',
    started: 'Deploy started',
    startedDetail: 'This page updates by itself when it finishes.',
    finished: 'Deploy finished',
    finishedDetail: 'Your latest version is now running.',
    failed: 'The deploy failed',
    failedDetail: 'Open the build log to see what went wrong.',
    failedLabel: 'Deploy failed',
    retry: 'Deploy again',
    noun: 'deploy',
  }
}

/** Has this site completed a run at least once? */
export function hasCompletedRun(p: {
  lastDeployedAt?: string | Date | null
  deployments?: Array<{ status: string }> | null
  lastDeployment?: { status: string } | null
}): boolean {
  if (p.lastDeployedAt) return true
  if (isSuccessfulRun(p.lastDeployment?.status)) return true
  return (p.deployments || []).some((d) => isSuccessfulRun(d.status))
}

/**
 * A one-line title for a run in a history or activity list, e.g.
 * "WordPress installed", "Install failed", "Settings applied", "Deploy".
 */
export function runTitle(purpose: RunPurpose, status: string, app = 'WordPress'): string {
  const inProgress = status === 'queued' || status === 'building' || status === 'deploying'
  const failed = status === 'failed' || status === 'rolled_back'
  switch (purpose) {
    case 'install':
      return inProgress ? `Installing ${app}` : failed ? `${app} install failed` : `${app} installed`
    case 'apply':
      return inProgress ? 'Applying settings' : failed ? 'Applying settings failed' : 'Settings applied'
    default:
      return inProgress ? 'Deploying' : failed ? 'Deploy failed' : isSuccessfulRun(status) ? 'Deployed' : 'Deploy'
  }
}

/** Who or what started a run, for people. */
export function triggerLabel(triggeredBy: string | null | undefined): string {
  switch ((triggeredBy || '').toLowerCase()) {
    case 'user':
      return 'Started from the panel'
    case 'webhook':
      return 'Started by a Git push'
    case 'auto':
      return 'Started automatically (new commit)'
    case 'admin':
      return 'Started by support'
    case 'migration':
      return 'Started by a site import'
    case 'provisioning':
    case 'payment':
      return 'Started when the website was created'
    case 'staging':
      return 'Started by a staging sync'
    case 'rollback':
      return 'Rolled back to an earlier deployment'
    default:
      return triggeredBy ? `Started by ${triggeredBy}` : 'Started from the panel'
  }
}

/** Short form of triggerLabel for table cells ("Panel", "Git push", "Support"). */
export function triggerShort(triggeredBy: string | null | undefined): string {
  switch ((triggeredBy || '').toLowerCase()) {
    case 'user':
    case '':
      return 'Panel'
    case 'webhook':
      return 'Git push'
    case 'auto':
      return 'Auto-deploy'
    case 'admin':
      return 'Support'
    case 'migration':
      return 'Site import'
    case 'provisioning':
    case 'payment':
      return 'Website setup'
    case 'staging':
      return 'Staging sync'
    case 'rollback':
      return 'Rollback'
    default:
      return triggeredBy!.charAt(0).toUpperCase() + triggeredBy!.slice(1)
  }
}

/**
 * A commit worth showing: a real Git SHA, shortened. Placeholder values the
 * panel used to invent ("auto-1734…") and empty values give null.
 */
export function shortCommit(commit: string | null | undefined): string | null {
  const c = (commit || '').trim()
  if (!/^[0-9a-f]{7,40}$/i.test(c)) return null
  return c.slice(0, 7)
}

/** The product name of a site's type for badges ("WordPress", "Next.js", "Static site"). */
export function siteTypeLabel(p: SiteTypeInput | null | undefined): string {
  const app = managedAppName(p)
  if (app) return app
  const fw = (p?.framework || '').toLowerCase()
  const FRAMEWORKS: Record<string, string> = {
    nextjs: 'Next.js',
    react: 'React',
    node: 'Node.js',
    nodejs: 'Node.js',
    express: 'Express',
    nestjs: 'NestJS',
    nuxt: 'Nuxt',
    fastify: 'Fastify',
    koa: 'Koa',
    astro: 'Astro',
    vue: 'Vue',
    angular: 'Angular',
    static: 'Static site',
    laravel: 'Laravel',
    php: 'PHP',
    django: 'Django',
    flask: 'Flask',
    fastapi: 'FastAPI',
    python: 'Python',
    docker: 'Docker',
    generic: 'Node.js',
  }
  if (FRAMEWORKS[fw]) return FRAMEWORKS[fw]
  const method = (p?.deploymentMethod || p?.stack || '').toLowerCase()
  if (FRAMEWORKS[method]) return FRAMEWORKS[method]
  if (method === 'custom') return 'Custom app'
  return fw ? fw.charAt(0).toUpperCase() + fw.slice(1) : 'Website'
}
