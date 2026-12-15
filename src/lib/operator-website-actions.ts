/**
 * Operator actions on a customer's website, for the console's website page.
 *
 * Each one goes through the same library function the customer's own button
 * uses (deployer, backups); nothing here impersonates the customer. Every
 * action needs a written reason and is audited with the acting operator as
 * the actor and the site owner in the metadata.
 *
 *   redeploy    rebuild from source (refused while suspended / no server)
 *   restart     docker compose restart
 *   stop        docker compose down (status 'stopped'; the customer can start it)
 *   start       a stopped site is rebuilt (stop removed its container)
 *   backup      a manual backup, attributed to the operator in its note; runs in
 *               the background (lib/backup-jobs) — the answer carries its id
 *   suspend     stop + status 'suspended' + owner notified. Reversible; the
 *               customer cannot redeploy or restart a suspended site
 *   unsuspend   status 'stopped' and, when it was deployed, rebuilt; owner notified
 *
 * Deleting a site is deliberately not offered: customers delete their own
 * sites, and an operator who must can do it through support access.
 */
import { db } from '@/lib/db'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import { claimDeploySlot } from '@/lib/deploy-guard'
import { recordDeployCrash } from '@/lib/deploy-crash'
import { isSuspendingStatus, SUSPENDED_PROJECT_STATUS } from '@/lib/account-suspension'
import { deployProject, getContainerStatus, restartProject, stopProject, type ContainerStatus } from '@/lib/vps/deployer'
import { startBackupJob } from '@/lib/backup-jobs'
import { getProjectResourceUsage, type ResourceUsage } from '@/lib/vps/resources'
import { isServerInDemoMode } from '@/lib/vps/ssh'
import { hasCompletedRun, siteWords } from '@/lib/site-type'

export const WEBSITE_ACTIONS = ['redeploy', 'restart', 'stop', 'start', 'backup', 'suspend', 'unsuspend'] as const
export type WebsiteAction = (typeof WEBSITE_ACTIONS)[number]

export const REASON_MIN = 3
export const REASON_MAX = 500

export interface Actor {
  userId: string
  email: string
  role: string
}

export interface ActionOutcome {
  status: number
  body: { success: boolean; message?: string; error?: string; code?: string; deploymentId?: string; backupId?: string }
}

const done = (message: string, extra: Partial<ActionOutcome['body']> = {}): ActionOutcome => ({
  status: 200,
  body: { success: true, message, ...extra },
})
const refuse = (status: number, error: string, code?: string): ActionOutcome => ({
  status,
  body: { success: false, error, ...(code ? { code } : {}) },
})

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Plan statuses that keep a customer entitled to hosting. */
const GOOD_STANDING = ['active', 'trialing', 'past_due']

async function tellOwner(userId: string, email: string, title: string, message: string, type: 'warning' | 'success' | 'error') {
  await createNotification({ userId, title, message, type, link: '/?tab=hosting' }).catch(() => {})
  await sendEmail({ to: email, subject: title, html: `<p>${escapeHtml(message)}</p>` }).catch(() => {})
}

/** Start a rebuild the way the customer's Deploy button does. */
async function startRebuild(
  project: { id: string; userId: string; name: string; status: string; sourceBranch: string | null },
  actor: Actor,
  reason: string,
  label: string
): Promise<ActionOutcome> {
  const branch = project.sourceBranch || 'main'
  const claim = await claimDeploySlot({
    projectId: project.id,
    // Deployment.userId is read as the project OWNER everywhere; the operator
    // is the actor in the audit log and named in the build log.
    userId: project.userId,
    branch,
    triggeredBy: 'admin',
    buildLog: `🛠️ ${label} by operator ${actor.email}\nReason: ${reason}\nBranch: ${branch}\n\nConnecting to VPS…`,
  })
  if (!claim.ok) {
    return refuse(409, 'This website is already being updated (a deploy, install or settings change is running). Wait for it to finish.', 'deploy_in_progress')
  }
  void deployProject({
    projectId: project.id,
    deploymentId: claim.deploymentId,
    onLog: (m) => console.log(`[operator-deploy ${claim.deploymentId.slice(0, 8)}] ${m}`),
  }).catch((error) =>
    recordDeployCrash({ projectId: project.id, deploymentId: claim.deploymentId, previousStatus: project.status, error })
  )
  return done(`${label} started. Follow it on the website’s history tab.`, { deploymentId: claim.deploymentId })
}

export async function runWebsiteAction(input: {
  projectId: string
  action: WebsiteAction
  reason: string
  actor: Actor
  req: Request
}): Promise<ActionOutcome> {
  const { projectId, action, actor, req } = input
  const reason = input.reason.trim().slice(0, REASON_MAX)
  if (reason.length < REASON_MIN) return refuse(400, 'A reason is required for every operator action on a website.')

  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      id: true, userId: true, name: true, status: true, suspendedBy: true, containerName: true, deployPath: true, serverId: true, sourceBranch: true,
      framework: true, stack: true, deploymentMethod: true, deploymentSource: true, sourceProvider: true, repoUrl: true, lastDeployedAt: true,
      user: { select: { email: true, status: true } },
    },
  })
  if (!project) return refuse(404, 'Website not found')

  const suspended = project.status === SUSPENDED_PROJECT_STATUS
  const operatorSuspended = suspended && project.suspendedBy === 'operator'
  // A site the account / billing cascade took down may still be suspended by
  // an operator on top (abuse): that marks it so reinstatement leaves it off.
  const markOnly = suspended && !operatorSuspended && action === 'suspend'
  if (operatorSuspended && action === 'suspend') return refuse(409, 'This website is already suspended by an operator.', 'suspended')
  if (suspended && !markOnly && action !== 'unsuspend' && action !== 'backup') {
    return refuse(409, 'This website is suspended. Unsuspend it first.', 'suspended')
  }

  let outcome: ActionOutcome
  try {
    outcome = await perform()
  } catch (error) {
    console.error(`[operator-website] ${action} ${projectId} failed:`, error)
    outcome = refuse(500, 'The action failed on the server. Nothing else was changed.')
  }

  await logAudit({
    userId: actor.userId,
    action: `admin.website.${action}`,
    resource: 'project',
    resourceId: project.id,
    req,
    status: outcome.body.success ? 'success' : 'failure',
    metadata: {
      reason,
      name: project.name,
      owner: project.userId,
      ownerEmail: project.user.email,
      from: project.status,
      result: outcome.body.message ?? outcome.body.error,
    },
  }).catch(() => {})

  return outcome

  async function perform(): Promise<ActionOutcome> {
    switch (action) {
      case 'redeploy': {
        if (!project!.serverId) return refuse(409, 'This website has no server yet, so there is nothing to deploy to.', 'NO_SERVER')
        // "Redeploy" for a coded app; "Apply settings" / "Install WordPress"
        // for a managed WordPress site (lib/site-type).
        return startRebuild(project!, actor, reason, siteWords(project!, { installed: hasCompletedRun(project!) }).action)
      }

      case 'start': {
        if (project!.status !== 'stopped') return refuse(409, `Only a stopped website can be started (this one is ${project!.status}).`)
        if (!project!.serverId || !project!.deployPath) {
          return refuse(409, 'This website was never deployed, so there is nothing to start. Ask the customer to deploy it.', 'NOT_DEPLOYED')
        }
        // stop runs `docker compose down`: the container is gone, so starting
        // means rebuilding it, exactly as account reinstatement does.
        return startRebuild(project!, actor, reason, 'Start')
      }

      case 'restart': {
        if (!project!.containerName) return refuse(409, 'This website has no container to restart.')
        const r = await restartProject(project!.id)
        return r.ok ? done(r.message || 'Container restarted') : refuse(502, r.message)
      }

      case 'stop': {
        if (!project!.containerName) return refuse(409, 'This website has no container to stop.')
        if (project!.status === 'stopped') return refuse(409, 'This website is already stopped.')
        const r = await stopProject(project!.id)
        return r.ok ? done(r.message || 'Container stopped') : refuse(502, r.message)
      }

      case 'backup': {
        // In the background: the console polls the website page for the result.
        const r = await startBackupJob(project!.id, {
          type: 'manual',
          note: `Operator backup by ${actor.email}: ${reason}`.slice(0, 500),
        })
        if (!r.ok) return refuse(r.status, r.error || 'The backup could not be started.', r.code)
        return { status: 202, body: { success: true, message: 'Backup started. It runs in the background; its result appears under Backups.', backupId: r.backupId } }
      }

      case 'suspend': {
        let stopNote = ''
        if (project!.containerName && project!.status !== 'stopped' && !suspended) {
          const r = await stopProject(project!.id).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : 'stop failed' }))
          // Marked suspended even when the stop failed (server unreachable):
          // the status is what blocks redeploys. The failure is reported.
          if (!r.ok) stopNote = ` The container could not be stopped (${r.message}); check the server.`
        }
        // suspendedBy 'operator': account or billing reinstatement leaves this
        // site off (lib/account-suspension restoreUserWebsites); only an
        // operator unsuspend brings it back.
        await db.project.update({ where: { id: project!.id }, data: { status: SUSPENDED_PROJECT_STATUS, suspendedBy: 'operator' } })
        await tellOwner(
          project!.userId,
          project!.user.email,
          `Your website ${project!.name} has been suspended`,
          `Our team suspended your website ${project!.name}. Reason: ${reason}. It is offline but nothing has been deleted. Contact support to have it restored.`,
          'error'
        )
        return done(`Website suspended and the owner notified.${stopNote}`)
      }

      case 'unsuspend': {
        if (!suspended) return refuse(409, 'This website is not suspended.')
        if (isSuspendingStatus(project!.user.status || 'active')) {
          return refuse(409, 'The owner’s account is suspended. Restore the account from Customer 360; its websites come back with it.', 'account_suspended')
        }
        const subs = await db.subscription.findMany({
          where: { userId: project!.userId },
          select: { status: true, plan: { select: { planType: true } } },
        })
        const hosting = subs.filter((s) => s.plan?.planType !== 'email')
        if (hosting.some((s) => s.status === 'suspended') && !hosting.some((s) => GOOD_STANDING.includes(s.status))) {
          return refuse(
            409,
            'The owner’s hosting plan is suspended for non-payment. Settle or waive the invoice in Billing; the site comes back with the plan.',
            'billing_suspended'
          )
        }
        await db.project.update({ where: { id: project!.id }, data: { status: 'stopped', suspendedBy: null } })
        let message = 'Website unsuspended. It was never deployed, so it stays stopped until the customer deploys it.'
        let deploymentId: string | undefined
        if (project!.serverId && project!.deployPath) {
          const rebuilt = await startRebuild({ ...project!, status: 'stopped' }, actor, reason, 'Unsuspend')
          deploymentId = rebuilt.body.deploymentId
          message = rebuilt.body.success
            ? 'Website unsuspended and rebuilding. It is back online when the deployment finishes.'
            : `Website unsuspended but the rebuild did not start: ${rebuilt.body.error}`
        }
        await tellOwner(
          project!.userId,
          project!.user.email,
          `Your website ${project!.name} has been restored`,
          `Your website ${project!.name} is no longer suspended.${deploymentId ? ' It is being rebuilt and will be online again in a few minutes.' : ''}`,
          'success'
        )
        return done(message, deploymentId ? { deploymentId } : {})
      }
    }
  }
}

// ── Live state (server calls, bounded) ──────────────────────────────────

function within<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms)
    }),
  ])
}

export interface LiveWebsiteState {
  /** The server is simulated (demo mode): container state is not real. */
  simulated: boolean
  container: ContainerStatus | null
  containerError: string | null
  /** Measured usage; null when unmeasured (no container, demo, timeout). */
  usage: Pick<ResourceUsage, 'ramUsedMB' | 'storageUsedGB' | 'cpuPercent' | 'uptimeSeconds'> | null
}

/**
 * The container's real state and resource use, each bounded by a timeout so a
 * slow or unreachable server cannot hang the operator's page. Demo servers
 * report no usage: their numbers are random, and the console shows real data
 * only.
 */
export async function liveWebsiteState(projectId: string, timeoutMs = 8000): Promise<LiveWebsiteState> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { containerName: true, server: { select: { sshHost: true, sshPrivateKey: true, sshPassword: true } } },
  })
  const simulated = isServerInDemoMode(project?.server ?? null)
  if (!project?.containerName) {
    return { simulated, container: null, containerError: 'This website has no container yet.', usage: null }
  }
  const [container, usage] = await Promise.all([
    within(getContainerStatus(projectId).catch(() => null), timeoutMs),
    simulated ? Promise.resolve(null) : within(getProjectResourceUsage(projectId).catch(() => null), timeoutMs),
  ])
  return {
    simulated,
    container: container === 'timeout' ? null : container,
    containerError:
      container === 'timeout' ? 'The server did not answer in time.' : container === null ? 'Could not read the container status from the server.' : null,
    usage:
      usage && usage !== 'timeout' && usage.status !== 'error'
        ? { ramUsedMB: usage.ramUsedMB, storageUsedGB: usage.storageUsedGB, cpuPercent: usage.cpuPercent, uptimeSeconds: usage.uptimeSeconds }
        : null,
  }
}

// ── Restore a backup (super admin) ───────────────────────────────────────

/**
 * Restore one of a website's backups from the console. Super admin only (the
 * route checks), with a written reason and the site's name typed as
 * confirmation. Uses the same restoreBackup() as the customer's button — which
 * fetches the archive from off-site storage when it is no longer on disk — and
 * holds the site's backup lock so a backup cannot run underneath it.
 * Audited with the operator as actor; the owner is notified either way.
 */
export async function restoreWebsiteBackup(input: {
  projectId: string
  backupId: string
  reason: string
  confirm: string
  actor: Actor
  req: Request
}): Promise<ActionOutcome> {
  const reason = (input.reason || '').trim().slice(0, REASON_MAX)
  if (reason.length < REASON_MIN) return refuse(400, 'A reason is required to restore a backup.')
  const project = await db.project.findUnique({
    where: { id: input.projectId },
    select: { id: true, name: true, userId: true, status: true, user: { select: { email: true } } },
  })
  if (!project) return refuse(404, 'Website not found')
  if ((input.confirm || '').trim() !== project.name) {
    return refuse(400, `Type the website name (${project.name}) to confirm the restore.`, 'confirmation_required')
  }
  if (project.status === SUSPENDED_PROJECT_STATUS) return refuse(409, 'This website is suspended. Unsuspend it before restoring.', 'suspended')
  const backup = await db.websiteBackup.findFirst({
    where: { id: input.backupId, projectId: project.id },
    select: { id: true, filename: true, status: true, createdAt: true },
  })
  if (!backup) return refuse(404, 'Backup not found')
  if (backup.status !== 'completed' && backup.status !== 'partial') return refuse(409, 'Only a completed backup can be restored.')

  const { acquireBackupLock, releaseBackupLock, restoreBackup } = await import('@/lib/vps/backups')
  const holder = await acquireBackupLock(project.id)
  if (!holder) return refuse(409, 'A backup of this website is running. Restore when it has finished.', 'backup_running')
  let outcome: ActionOutcome
  let restoredDatabases: string[] = []
  try {
    const r = await restoreBackup(project.id, backup.id)
    restoredDatabases = r.databases ?? []
    outcome = r.ok ? done(r.message || 'Backup restored.') : refuse(502, r.message || 'The restore failed.')
  } catch (error) {
    console.error(`[operator-website] restore ${project.id}/${backup.id} failed:`, error)
    outcome = refuse(500, 'The restore failed on the server.')
  } finally {
    await releaseBackupLock(project.id, holder)
  }

  await logAudit({
    userId: input.actor.userId,
    action: 'admin.website.restore',
    resource: 'project',
    resourceId: project.id,
    req: input.req,
    status: outcome.body.success ? 'success' : 'failure',
    metadata: {
      reason,
      name: project.name,
      owner: project.userId,
      ownerEmail: project.user.email,
      backupId: backup.id,
      backupFrom: backup.createdAt.toISOString(),
      databases: restoredDatabases,
      result: outcome.body.message ?? outcome.body.error,
    },
  }).catch(() => {})

  const when = backup.createdAt.toISOString().slice(0, 16).replace('T', ' ')
  await tellOwner(
    project.userId,
    project.user.email,
    outcome.body.success ? `Your website ${project.name} was restored from a backup` : `A restore of your website ${project.name} did not complete`,
    outcome.body.success
      ? `Our team restored your website ${project.name} from the backup of ${when} UTC${restoredDatabases.length ? ` (the files and ${restoredDatabases.length === 1 ? 'database' : 'databases'} ${restoredDatabases.join(', ')})` : ''}. Reason: ${reason}.`
      : `Our team tried to restore your website ${project.name} from the backup of ${when} UTC (reason: ${reason}), but it did not complete. We are looking into it.`,
    outcome.body.success ? 'success' : 'error'
  )
  return outcome
}

// ── Bulk actions ─────────────────────────────────────────────────────────

export const BULK_ACTIONS = ['redeploy', 'restart', 'backup', 'suspend', 'unsuspend'] as const
export type BulkAction = (typeof BULK_ACTIONS)[number]
export const BULK_MAX_SITES = 50

export interface BulkResult {
  id: string
  name: string | null
  success: boolean
  status: number
  message: string
}

/**
 * Run one action on many websites with one reason. Each site goes through
 * runWebsiteAction (its own rules, its own audit entry, its own owner
 * notification); one site failing never stops the others. Sequential, so a
 * bulk redeploy does not start fifty builds in the same second.
 */
export async function runBulkWebsiteAction(input: {
  ids: string[]
  action: BulkAction
  reason: string
  actor: Actor
  req: Request
}): Promise<{ status: number; body: { success: boolean; error?: string; results?: BulkResult[]; summary?: { ok: number; failed: number } } }> {
  const reason = (input.reason || '').trim()
  if (reason.length < REASON_MIN) return { status: 400, body: { success: false, error: 'A reason is required for bulk actions.' } }
  if (!BULK_ACTIONS.includes(input.action)) {
    return { status: 400, body: { success: false, error: `action must be one of: ${BULK_ACTIONS.join(', ')}` } }
  }
  const ids = [...new Set(input.ids.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 64))]
  if (ids.length === 0) return { status: 400, body: { success: false, error: 'Select at least one website.' } }
  if (ids.length > BULK_MAX_SITES) return { status: 400, body: { success: false, error: `At most ${BULK_MAX_SITES} websites per bulk action.` } }

  const names = new Map((await db.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]))
  const results: BulkResult[] = []
  for (const id of ids) {
    if (!names.has(id)) {
      results.push({ id, name: null, success: false, status: 404, message: 'Website not found' })
      continue
    }
    const o = await runWebsiteAction({ projectId: id, action: input.action, reason, actor: input.actor, req: input.req })
    results.push({
      id,
      name: names.get(id) ?? null,
      success: o.body.success,
      status: o.status,
      message: o.body.message ?? o.body.error ?? '',
    })
  }
  const ok = results.filter((r) => r.success).length
  await logAudit({
    userId: input.actor.userId,
    action: `admin.website.bulk.${input.action}`,
    resource: 'project',
    req: input.req,
    status: ok === results.length ? 'success' : ok === 0 ? 'failure' : 'partial',
    metadata: { reason: reason.slice(0, REASON_MAX), sites: ids.length, ok, failed: results.length - ok },
  }).catch(() => {})
  return { status: 200, body: { success: ok > 0, results, summary: { ok, failed: results.length - ok } } }
}
