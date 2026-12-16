/**
 * Make a GitHub connection actually drive a website's deployments.
 *
 * The deployer (lib/vps/deployer.ts) and the auto-deploy sweep
 * (lib/auto-deploy.ts) read Project.repoUrl, Project.sourceBranch,
 * Project.autoDeploy and installSettings.gitTokenEnc. They never look at
 * GithubIntegration. So connecting a repository, switching the branch or
 * flipping auto-deploy in the GitHub panel has to write those project fields,
 * or the panel would show settings that nothing obeys.
 *
 * Only Git-sourced websites are linked. A site built from an upload, a
 * template, a WordPress install or an import keeps its source: pointing its
 * next deploy at a repository would replace the site's files.
 */
import { db } from './db'
import { githubTokenKind, withGitTokenSetting } from './github-token'
import { clearRollbackPin } from './deploy-rollback'

export interface DeployLinkResult {
  /** True when the website's deployments now follow this repository. */
  linked: boolean
  /** Customer-facing reason when not linked. */
  reason?: string
  /** True when the repository changed and a manual deploy is needed first. */
  needsFirstDeploy?: boolean
}

/** Sources that may be (re)pointed at a GitHub repository. */
export function isGitDrivenSource(source: string | null | undefined): boolean {
  return !source || source === 'git'
}

export function githubCloneUrl(repoFullName: string): string {
  return `https://github.com/${repoFullName}.git`
}

function sameRepo(a: string | null, b: string): boolean {
  if (!a) return false
  const norm = (u: string) => u.trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '')
  return norm(a) === norm(b)
}

export async function linkProjectToRepo(opts: {
  projectId: string
  repoFullName: string
  branch: string
  autoDeploy: boolean
  /** Plaintext token, or '' to leave the stored token alone. */
  token: string
}): Promise<DeployLinkResult> {
  const project = await db.project.findUnique({
    where: { id: opts.projectId },
    select: { id: true, deploymentSource: true, repoUrl: true, installSettings: true },
  })
  if (!project) return { linked: false, reason: 'Website not found.' }
  if (!isGitDrivenSource(project.deploymentSource)) {
    return {
      linked: false,
      reason:
        'This website is not deployed from Git, so the repository is shown for reference only. Its deployments are unchanged.',
    }
  }

  const cloneUrl = githubCloneUrl(opts.repoFullName)
  const repoChanged = !sameRepo(project.repoUrl, cloneUrl)
  // Demo tokens never reach the deployer.
  const realToken = githubTokenKind(opts.token) === 'real' ? opts.token : ''

  await db.project.update({
    where: { id: project.id },
    data: {
      deploymentSource: 'git',
      sourceProvider: 'github',
      repoUrl: cloneUrl,
      sourceBranch: opts.branch,
      autoDeploy: opts.autoDeploy,
      // A new repository has no "current commit" yet: the sweep skips the
      // site until it is deployed once, rather than redeploying blind.
      ...(repoChanged ? { sourceCommit: null } : {}),
      ...(realToken ? { installSettings: withGitTokenSetting(project.installSettings, realToken) } : {}),
    },
  })
  return { linked: true, needsFirstDeploy: repoChanged }
}

/** Mirror a branch / auto-deploy change onto a linked website. */
export async function updateLinkedProject(opts: {
  projectId: string
  repoFullName: string | null
  branch?: string
  autoDeploy?: boolean
}): Promise<boolean> {
  if (!opts.repoFullName) return false
  const project = await db.project.findUnique({
    where: { id: opts.projectId },
    select: { id: true, deploymentSource: true, repoUrl: true },
  })
  if (!project || !isGitDrivenSource(project.deploymentSource)) return false
  if (!sameRepo(project.repoUrl, githubCloneUrl(opts.repoFullName))) return false
  await db.project.update({
    where: { id: project.id },
    data: {
      ...(opts.branch !== undefined ? { sourceBranch: opts.branch } : {}),
      ...(opts.autoDeploy !== undefined ? { autoDeploy: opts.autoDeploy } : {}),
    },
  })
  // Auto-deploy turned back on: a rollback's pin no longer applies.
  if (opts.autoDeploy === true) await clearRollbackPin(project.id)
  return true
}
