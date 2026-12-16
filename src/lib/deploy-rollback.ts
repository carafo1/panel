/**
 * Rolling a Git-deployed website back to an earlier deployment.
 * =============================================================
 *
 * A rollback is a normal deployment of an exact earlier commit: the deployer
 * checks that SHA out instead of the branch head (DeployRequest.commit), builds
 * and releases it through the same stages, and the new run supersedes the live
 * one when it succeeds. Nothing is "switched back" on the server — that would
 * need old images kept around — so the result is exactly what a deploy of that
 * commit produces.
 *
 * The new Deployment row has triggeredBy 'rollback' and the target's commit.
 *
 * Auto-deploy pin: the auto-deploy sweep redeploys whenever the branch head
 * differs from the deployed commit, so right after a rollback it would put the
 * branch head straight back. A rollback therefore pauses auto-deploy and
 * records a pin in installSettings.rollbackPin (what was pinned, when, and
 * whether auto-deploy was on). It is shown on the website page. Turning
 * auto-deploy back on — or deploying the branch head on purpose — clears it.
 * If the rollback itself fails, auto-deploy is restored as it was.
 */
import { db } from '@/lib/db'
import { claimDeploySlot } from '@/lib/deploy-guard'
import { effectiveRunStatus } from '@/lib/deploy-history'
import { recordDeployCrash } from '@/lib/deploy-crash'
import {
  canDeployFromGit,
  canRollBackTo,
  isGitSourced,
  managedAppName,
  shortCommit,
  type SiteTypeInput,
} from '@/lib/site-type'
import type { DeployRequest, DeployResult } from '@/lib/vps/deployer'

// ── The pin ───────────────────────────────────────────────────────────────

export interface RollbackPin {
  /** Full SHA the site was rolled back to. */
  commit: string
  /** The rollback deployment. */
  deploymentId: string
  /** The replaced deployment it returned to. */
  targetDeploymentId: string
  /** ISO time the rollback started. */
  at: string
  /** Auto-deploy was on before the rollback paused it. */
  autoDeployWasOn: boolean
}

function parseSettings(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The pin stored in a project's installSettings, or null. */
export function readRollbackPin(installSettings: string | null | undefined): RollbackPin | null {
  const p = parseSettings(installSettings).rollbackPin as Partial<RollbackPin> | undefined
  if (!p || typeof p !== 'object') return null
  if (typeof p.commit !== 'string' || typeof p.deploymentId !== 'string') return null
  return {
    commit: p.commit,
    deploymentId: p.deploymentId,
    targetDeploymentId: typeof p.targetDeploymentId === 'string' ? p.targetDeploymentId : '',
    at: typeof p.at === 'string' ? p.at : new Date(0).toISOString(),
    autoDeployWasOn: p.autoDeployWasOn === true,
  }
}

/** installSettings with the pin set (every other key kept). */
export function withRollbackPin(installSettings: string | null | undefined, pin: RollbackPin): string {
  return JSON.stringify({ ...parseSettings(installSettings), rollbackPin: pin })
}

/** installSettings without the pin (every other key kept). */
export function withoutRollbackPin(installSettings: string | null | undefined): string {
  const s = parseSettings(installSettings)
  delete s.rollbackPin
  return JSON.stringify(s)
}

/**
 * Remove the pin, if there is one. With `resumeAutoDeploy`, auto-deploy is
 * turned on again (on the project and its GitHub connection). Never throws.
 */
export async function clearRollbackPin(projectId: string, opts: { resumeAutoDeploy?: boolean } = {}): Promise<boolean> {
  try {
    const p = await db.project.findUnique({ where: { id: projectId }, select: { installSettings: true } })
    if (!p || !readRollbackPin(p.installSettings)) return false
    await db.project.update({
      where: { id: projectId },
      data: {
        installSettings: withoutRollbackPin(p.installSettings),
        ...(opts.resumeAutoDeploy ? { autoDeploy: true } : {}),
      },
    })
    if (opts.resumeAutoDeploy) {
      await db.githubIntegration.updateMany({ where: { projectId }, data: { autoDeploy: true } }).catch(() => {})
    }
    return true
  } catch (err) {
    console.error('[rollback] could not clear the auto-deploy pin:', err instanceof Error ? err.message : err)
    return false
  }
}

/** What the website page says while a pin is in place. */
export function rollbackPinNote(pin: RollbackPin): string {
  const c = shortCommit(pin.commit) ?? pin.commit.slice(0, 7)
  return (
    `Rolled back to commit ${c}. Auto-deploy is paused so new commits on the branch do not replace it. ` +
    `Turn auto-deploy back on (or deploy again) when you want the latest commit live.`
  )
}

// ── Eligibility (pure) ────────────────────────────────────────────────────

export type RollbackRefusal = { ok: false; status: 402 | 404 | 409; code: string; error: string }

/** Project statuses a deployment may start from (same list as POST /deploy). */
export const ROLLBACK_DEPLOYABLE = ['running', 'stopped', 'error', 'creating', 'building', 'deploying']

export interface RollbackEligibilityInput {
  project: SiteTypeInput & { status: string; serverId: string | null }
  /** The target deployment with its status as people see it (effectiveRunStatus). */
  target: { status: string; commit: string | null }
}

/**
 * Whether the site can be rolled back to this deployment. Pure: the route and
 * tests share it. (A deploy already running is decided by claimDeploySlot.)
 */
export function rollbackEligibility(input: RollbackEligibilityInput): { ok: true } | RollbackRefusal {
  const { project, target } = input
  if (managedAppName(project)) {
    return {
      ok: false,
      status: 409,
      code: 'rollback_managed_site',
      error: `A ${managedAppName(project)} site is not deployed from Git commits. To go back to an earlier state, restore a backup from the Backups tab.`,
    }
  }
  if (!isGitSourced(project) || !canDeployFromGit(project)) {
    return {
      ok: false,
      status: 409,
      code: 'rollback_not_git',
      error: 'This website is not deployed from a Git repository, so there is no earlier commit to return to.',
    }
  }
  if (project.status === 'suspended') {
    return {
      ok: false,
      status: 402,
      code: 'site_suspended',
      error:
        'This website is suspended because the plan has an unpaid invoice or has ended. Pay the invoice from Billing and it comes back automatically.',
    }
  }
  if (!ROLLBACK_DEPLOYABLE.includes(project.status)) {
    return {
      ok: false,
      status: 409,
      code: 'site_not_deployable',
      error: `This website cannot be updated while it is ${project.status === 'deleting' ? 'being deleted' : project.status}.`,
    }
  }
  if (!project.serverId) {
    return { ok: false, status: 409, code: 'NO_SERVER', error: 'This website has no server yet.' }
  }
  if (target.status === 'live') {
    return { ok: false, status: 409, code: 'rollback_already_live', error: 'This deployment is the one running now.' }
  }
  if (!shortCommit(target.commit)) {
    return {
      ok: false,
      status: 409,
      code: 'rollback_no_commit',
      error: 'This deployment has no recorded Git commit, so there is no exact version to return to.',
    }
  }
  if (!canRollBackTo(target)) {
    return {
      ok: false,
      status: 409,
      code: 'rollback_not_replaced',
      error: 'Only a deployment that finished successfully and was replaced later can be rolled back to.',
    }
  }
  return { ok: true }
}

// ── Starting a rollback ───────────────────────────────────────────────────

export type RollbackStart =
  | {
      ok: true
      deploymentId: string
      createdAt: Date
      commit: string
      branch: string
      targetDeploymentId: string
      autoDeployPaused: boolean
    }
  | RollbackRefusal

type Deployer = (req: DeployRequest) => Promise<DeployResult>

/** Background work, so tests can wait for it. */
const inflight = new Map<string, Promise<boolean>>()
export function rollbackJobPromise(deploymentId: string): Promise<boolean> | undefined {
  return inflight.get(deploymentId)
}

/**
 * Validate, claim the deploy slot, pause auto-deploy with a pin and start the
 * deployer on the target commit in the background. The caller has already
 * checked the 'deploy' permission.
 */
export async function startRollback(opts: {
  deploymentId: string
  actorEmail: string
  /** The project owner (Deployment.userId is always the owner). */
  ownerId: string
  /** Defaults to the real deployer (lib/vps/deployer). Tests inject one. */
  deploy?: Deployer
  onFinished?: (ok: boolean) => void | Promise<void>
}): Promise<RollbackStart> {
  const target = await db.deployment.findUnique({
    where: { id: opts.deploymentId },
    select: { id: true, projectId: true, status: true, commit: true, branch: true, createdAt: true },
  })
  if (!target) return { ok: false, status: 404, code: 'not_found', error: 'Deployment not found' }
  const project = await db.project.findUnique({
    where: { id: target.projectId },
    select: {
      id: true,
      name: true,
      status: true,
      serverId: true,
      autoDeploy: true,
      installSettings: true,
      deploymentMethod: true,
      stack: true,
      framework: true,
      deploymentSource: true,
      sourceProvider: true,
      repoUrl: true,
    },
  })
  if (!project) return { ok: false, status: 404, code: 'not_found', error: 'Deployment not found' }

  const status = await effectiveRunStatus(target)
  const verdict = rollbackEligibility({ project, target: { status, commit: target.commit } })
  if (!verdict.ok) return verdict
  const commit = target.commit!.trim().toLowerCase()
  const short = shortCommit(commit)!

  const claim = await claimDeploySlot({
    projectId: project.id,
    userId: opts.ownerId,
    branch: target.branch,
    commit,
    triggeredBy: 'rollback',
    buildLog:
      `↩️ Rollback started by ${opts.actorEmail}\n` +
      `Returning to commit ${short} on ${target.branch} (deployed ${target.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC).\n\n` +
      `Connecting to the server…`,
  })
  if (!claim.ok) {
    const mins = Math.round(claim.existing.ageMs / 60000)
    return {
      ok: false,
      status: 409,
      code: 'deploy_in_progress',
      error: `A deployment is already running for this website (started ${mins < 1 ? 'less than a minute' : `${mins} minute${mins === 1 ? '' : 's'}`} ago). Wait for it to finish, then roll back.`,
    }
  }

  // Pause auto-deploy BEFORE the build starts, so the sweep cannot put the
  // branch head back while (or right after) the old commit is released.
  const wasOn = project.autoDeploy
  const pin: RollbackPin = {
    commit,
    deploymentId: claim.deploymentId,
    targetDeploymentId: target.id,
    at: new Date().toISOString(),
    autoDeployWasOn: wasOn || readRollbackPin(project.installSettings)?.autoDeployWasOn === true,
  }
  await db.project.update({
    where: { id: project.id },
    data: { autoDeploy: false, installSettings: withRollbackPin(project.installSettings, pin) },
  })
  if (wasOn) await db.githubIntegration.updateMany({ where: { projectId: project.id }, data: { autoDeploy: false } }).catch(() => {})

  const deploy: Deployer =
    opts.deploy ?? (async (req) => (await import('@/lib/vps/deployer')).deployProject(req))

  const work = (async (): Promise<boolean> => {
    let ok = false
    try {
      const result = await deploy({
        projectId: project.id,
        deploymentId: claim.deploymentId,
        commit,
        onLog: (m) => console.log(`[rollback ${claim.deploymentId.slice(0, 8)}] ${m}`),
      })
      ok = result.ok
    } catch (err) {
      await recordDeployCrash({
        projectId: project.id,
        deploymentId: claim.deploymentId,
        previousStatus: project.status,
        error: err,
      })
    }
    if (!ok) {
      // The site keeps what it was serving: give auto-deploy back as it was.
      const cur = await db.project.findUnique({ where: { id: project.id }, select: { installSettings: true } })
      const stillOurs = readRollbackPin(cur?.installSettings)?.deploymentId === claim.deploymentId
      if (stillOurs) {
        await db.project
          .update({
            where: { id: project.id },
            data: { installSettings: withoutRollbackPin(cur?.installSettings), ...(pin.autoDeployWasOn ? { autoDeploy: true } : {}) },
          })
          .catch(() => {})
        if (pin.autoDeployWasOn) {
          await db.githubIntegration.updateMany({ where: { projectId: project.id }, data: { autoDeploy: true } }).catch(() => {})
        }
      }
    }
    await opts.onFinished?.(ok)
    return ok
  })().finally(() => inflight.delete(claim.deploymentId))
  inflight.set(claim.deploymentId, work)

  return {
    ok: true,
    deploymentId: claim.deploymentId,
    createdAt: claim.createdAt,
    commit,
    branch: target.branch,
    targetDeploymentId: target.id,
    autoDeployPaused: wasOn,
  }
}
