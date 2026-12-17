/**
 * Container Deployer
 * ==================
 *
 * Real Docker container deployment on a provisioned VPS.
 *
 * Two pipelines share this module:
 *
 *   1. LEGACY pipeline (kept for back-compat) — driven by `project.stack`
 *      ('nodejs' | 'php' | 'python' | 'docker' | 'wordpress' | 'static' |
 *      'ruby' | 'go' | 'java'). Used by projects created before the new
 *      Create-Website-Wizard.
 *
 *   2. NEW wizard pipeline — driven by `project.deploymentMethod`
 *      ('wordpress' | 'laravel' | 'nodejs' | 'php' | 'static' | 'python' |
 *      'docker' | 'custom'). Used by projects created via the multi-step
 *      wizard. Each method gets:
 *        - a tailored Dockerfile
 *        - a tailored docker-compose.yml (with resource limits from the plan)
 *        - optional database provisioning (WordPress / Laravel)
 *        - optional post-install steps (wp core install, php artisan migrate)
 *        - live progress via DeploymentStage rows
 *
 * Both pipelines:
 *   - SFTP-upload project files to /opt/deployhub/projects/<slug>/
 *   - Either clone the repo (git source), upload a ZIP (zip source), or
 *     write a placeholder app (manual source).
 *   - Run `docker compose up -d --build` and capture logs.
 *   - Register the container on the deployhub docker network (so Caddy can
 *     proxy to it via the container's service name).
 *   - Persist containerId, containerName, containerPort, externalPort,
 *     deployPath, lastDeployedAt back to the Project row.
 *   - Trigger the reverse-proxy manager to add the Caddyfile entry.
 *   - Write one DeploymentStage row per major step so the UI can show
 *     live progress.
 *
 * In DEMO MODE (VPS_DEMO_MODE=1 or no server.sshHost), the deployer returns
 * a realistic simulated success — the Project row is updated with a fake
 * containerId + simulated build logs, so the dashboard UX is intact.
 */
import { stat } from 'fs/promises'
import { scrubInternals } from '@/lib/customer-text'
import { generateLaravelEnv, MANAGED_LARAVEL_ENV_MARKER } from './laravel-env'
import path from 'path'
import { uploadRoot } from '../migration/uploads'
import { db } from '@/lib/db'
import { STACK_DEFINITIONS, getStackDefinition } from '@/lib/stacks'
import { isValidEnvKey, yamlQuoted, safeRuntimeVersion, safeDocumentRoot } from '@/lib/safe-values'
import { projectCanRunPipelines, runPreDeployChecks } from '@/lib/pipeline-runner'
import { getDeploymentMethod, type DeploymentMethodId } from '@/lib/deployment-methods'
import { encrypt, decrypt } from '@/lib/encryption'
import { broadcastDeploymentLog, broadcastDeploymentStatus } from '@/lib/realtime'
import { announceDeployment } from '@/lib/deploy-events'
import { supersedePreviousLive } from '@/lib/deploy-history'
import { WP_UPDATE_GUARD_PATH, WP_UPDATE_GUARD_PLUGIN } from '@/lib/wordpress-update-guard'
import { clearRollbackPin } from '@/lib/deploy-rollback'
import { siteUrl } from '@/lib/site-address'
import { intendedSiteHost } from '@/lib/site-domain'
import {
  withConnection,
  exec,
  execStream,
  putFile,
  isServerInDemoMode,
  type ExecResult,
  type StreamChunk,
  type SshCredentials,
} from './ssh'
import { getServerCredentials } from './provisioner'
import { configureProjectProxy, removeProjectProxy } from './proxy'
import { provisionProjectDatabase } from './database'
import {
  ACTIVE_DEPLOY_STATUSES,
  DEPLOY_HEARTBEAT_MS,
  touchDeploymentHeartbeat,
} from '@/lib/deploy-guard'
import {
  checkComposeModel,
  BIND_SOURCE_GUARD,
  COMPOSE_ENV,
  composeProjectFlag,
  staleServiceContainerCleanup,
  composeProjectName,
  DANGEROUS_COMPOSE_ENV_RE,
  exactContainerNameFilter,
  httpProbeScript,
  isRemoteGitUrl,
  isSafeGitBranch,
  scanComposeText,
  siblingContainerCleanupCommand,
} from './deploy-safety'
import { archiveListingCommand, findUnsafeArchiveEntries, unsafeArchiveMessage } from './archive-safety'
import { putFileFromPath } from '../migration/remote'
import { zipEntryNames, zipFolderToFlatten, ZIP_FLATTEN_METHODS } from './zip-layout'
import { parseWpSalts, renderWpSalts } from './wp-salts'
import { apacheTuningConf, sitePhpIni, effectiveSiteRamMB, WORDPRESS_PHP_ERROR_LOG } from './php-sizing'
import { effectivePhpValues, phpIniDirectives, storedPhpOverrides, wordpressImage, type PhpIniValues, type PhpSiteKind } from '@/lib/php-settings'
import { reapplyFolderProtectionsOnHost } from './folder-protection'
import { ensureSiteMail, getSiteMailRuntime } from '@/lib/site-mail'
import {
  isSiteMailMethod,
  msmtpDockerfileBlock,
  siteMailContainerEnv,
  wordPressMailConfigFile,
  WP_MAIL_CONFIG_PATH,
  WP_MAIL_PLUGIN,
  WP_MAIL_PLUGIN_PATH,
  type SiteMailRuntime,
} from '@/lib/site-mail-config'

// ─── Types ───────────────────────────────────────────────────────────────

export interface DeployRequest {
  projectId: string
  deploymentId: string
  /**
   * Deploy this exact Git commit instead of the branch head (a rollback, see
   * lib/deploy-rollback). Git-sourced sites only; 7–40 hex characters.
   */
  commit?: string
  onLog?: (msg: string) => void
  onStreamChunk?: (chunk: StreamChunk) => void
}

export interface DeployResult {
  ok: boolean
  projectId: string
  deploymentId: string
  containerId?: string
  containerName?: string
  containerPort?: number
  externalPort?: number
  deployPath?: string
  buildLog: string
  durationMs: number
  error?: string
}

export interface ContainerStatus {
  containerId: string
  name: string
  state: 'running' | 'exited' | 'paused' | 'restarting' | 'not_found'
  status: string
  image: string
  ports: string[]
  createdAt: string
}

// ─── Stage definitions ────────────────────────────────────────────────────

interface StageDef {
  name: string
  label: string
}

const ALL_STAGES: StageDef[] = [
  { name: 'plan', label: 'Planning deployment…' },
  { name: 'create_directory', label: 'Creating project directory…' },
  { name: 'download_source', label: 'Downloading source…' },
  { name: 'provision_database', label: 'Provisioning database…' },
  { name: 'write_dockerfile', label: 'Writing Dockerfile…' },
  { name: 'write_compose', label: 'Writing docker-compose.yml…' },
  { name: 'build_image', label: 'Building Docker image…' },
  { name: 'run_checks', label: 'Running pipeline checks…' },
  { name: 'start_container', label: 'Starting container…' },
  { name: 'configure_proxy', label: 'Configuring reverse proxy…' },
  { name: 'configure_ssl', label: 'Configuring SSL…' },
  { name: 'run_migrations', label: 'Running migrations…' },
  { name: 'post_install', label: 'Post-install setup…' },
  { name: 'verify', label: 'Verifying deployment…' },
]

/**
 * Put a personal access token on an https git remote.
 *
 * ssh remotes authenticate with keys, so they are left alone. The token is
 * never logged: `redactToken` scrubs it from anything echoed back from the VPS.
 */
/**
 * Run git against a private remote without putting the token in the command.
 *
 * The token used to be embedded in the URL (`https://x-access-token:TOKEN@…`).
 * That URL then appears in argv, in `ps`, and — the part that actually bit —
 * in the text of any exception the exec layer raises. A `git ls-remote` that
 * timed out threw "SSH exec timeout after 45000ms: <the whole command>", which
 * was written verbatim to a log file. Redaction was applied to the command's
 * OUTPUT, not to thrown errors, so the token was published in clear.
 *
 * Redacting harder is the wrong fix: it leaves the secret in every string and
 * relies on remembering to scrub each new path. Git reads credentials from a
 * store file instead, so the command carries only the path to it and there is
 * nothing to leak. The file is 0600 and removed straight after.
 */
export interface GitCreds {
  /** Prefix a git command with this. */
  prefix: string
  /** Always call, even on failure. */
  cleanup: () => Promise<void>
}

export async function withGitCredentials(
  client: Parameters<typeof exec>[0],
  repoUrl: string,
  token: string | null
): Promise<GitCreds> {
  // The prefix is the whole `git` invocation: callers append the subcommand
  // (`${prefix}clone …`, `${prefix}ls-remote …`). Without a token it used to be
  // just the variable assignment, so those commands ran `clone` / `ls-remote`
  // as programs of their own ("not found") for every repository without a token.
  const none: GitCreds = {
    prefix: 'GIT_TERMINAL_PROMPT=0 git ',
    cleanup: async () => {},
  }
  if (!token) return none
  let origin: string
  let user = 'x-access-token'
  try {
    const u = new URL(repoUrl)
    if (u.protocol !== 'https:') return none
    if (u.hostname.includes('gitlab')) user = 'oauth2'
    else if (u.hostname.includes('bitbucket')) user = 'x-token-auth'
    origin = `${u.protocol}//${user}:${token}@${u.host}`
  } catch {
    return none
  }

  const path = `/tmp/.apsamo-git-${crypto.randomUUID().replace(/-/g, '')}`
  await putFile(client, path, origin + '\n', { mode: 0o600 })
  return {
    prefix:
      `GIT_TERMINAL_PROMPT=0 git -c ` +
      `${shellQuote('credential.helper=store --file=' + path)} `,
    cleanup: async () => {
      await exec(client, `rm -f ${shellQuote(path)}`, { timeoutMs: 10000 }).catch(
        () => {}
      )
    },
  }
}

export function authedGitUrl(
  url: string,
  token: string,
  provider?: string | null
): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return url
    u.username =
      provider === 'gitlab'
        ? 'oauth2'
        : provider === 'bitbucket'
          ? 'x-token-auth'
          : 'x-access-token'
    u.password = token
    return u.toString()
  } catch {
    return url
  }
}

function redactToken(s: string, token?: string | null): string {
  return token ? s.split(token).join('***') : s
}

/**
 * Git's own message for "private repo, no credentials" is
 * "could not read Username for 'https://github.com': No such device or
 * address", which tells a customer nothing. GitHub also returns 404 rather
 * than 403 for private repos, so "not found" genuinely can mean "no access".
 */
function gitAccessError(repoUrl: string, branch: string, stderr: string): string {
  if (
    /could not read Username|Authentication failed|Invalid username or password|terminal prompts disabled/i.test(
      stderr
    )
  ) {
    return (
      `Could not sign in to ${repoUrl}. If the repository is private, enter a ` +
      `personal access token in the Git step of the wizard — GitHub returns ` +
      `"not found" for private repositories you are not authenticated for.`
    )
  }
  if (/not found|does not exist|Could not find remote branch/i.test(stderr)) {
    return (
      `${repoUrl} could not be read on branch "${branch}". Check the URL and ` +
      `the branch name, and add an access token if the repository is private.`
    )
  }
  return `git clone failed: ${stderr}`
}

/** A Git commit id the deployer may check out: 7–40 hex characters. */
export function isSafeCommitSha(commit: string | null | undefined): boolean {
  return /^[0-9a-f]{7,40}$/i.test((commit || '').trim())
}

/** Printed on stderr when a rollback's commit is not in the repository. */
export const COMMIT_NOT_FOUND_MARK = 'APSAMO_COMMIT_NOT_FOUND'

/**
 * The shell command that brings the site's folder to the source to build.
 *
 * Without `commit`: the branch head (fetch + hard reset to origin/<branch>, or
 * a fresh clone of the branch). With `commit` (a rollback): the same fetch or
 * clone, then that exact commit checked out detached. A later normal deploy
 * checks the branch out again, so nothing stays pinned in the repository.
 *
 * `gitPrefix` is the whole git invocation (withGitCredentials().prefix), e.g.
 * "GIT_TERMINAL_PROMPT=0 git ". Pure, so the exact command is unit-tested.
 */
export function buildGitSourceCommand(opts: {
  deployPath: string
  branch: string
  cloneUrl: string
  gitPrefix: string
  commit?: string | null
}): string {
  const { deployPath, branch, cloneUrl, gitPrefix: G } = opts
  const DP = shellQuote(deployPath)
  const DG = shellQuote(deployPath + '/.git')
  const B = shellQuote(branch)
  const clear = `rm -rf ${DP}/* ${DP}/.[!.]* 2>/dev/null`
  if (!opts.commit) {
    return `if [ -d ${DG} ]; then cd ${DP} && ${G}fetch --all && ${G}checkout ${B} && ${G}reset --hard origin/${B}; else ${clear}; ${G}clone --branch ${B} -- ${shellQuote(cloneUrl)} ${DP}; fi`
  }
  const sha = opts.commit.trim().toLowerCase()
  if (!isSafeCommitSha(sha)) throw new Error(`"${opts.commit}" is not a valid commit.`)
  const S = shellQuote(sha)
  return (
    `if [ -d ${DG} ]; then cd ${DP} && ${G}fetch --all; else ${clear}; ${G}clone --branch ${B} -- ${shellQuote(cloneUrl)} ${DP} && cd ${DP}; fi` +
    ` && { git cat-file -e ${shellQuote(sha + '^{commit}')} 2>/dev/null || { echo ${COMMIT_NOT_FOUND_MARK} >&2; exit 3; }; }` +
    ` && git -c advice.detachedHead=false checkout --force --detach ${S}`
  )
}

/** The customer's message when a rollback's commit is gone from the repository. */
export function commitNotFoundMessage(commit: string): string {
  return (
    `Commit ${commit.slice(0, 7)} is no longer in the repository (the branch may have been force-pushed or the commit deleted), ` +
    `so this version cannot be built again. Choose another deployment, or deploy the branch.`
  )
}

// ─── Main deploy function ────────────────────────────────────────────────

export async function deployProject(req: DeployRequest): Promise<DeployResult> {
  const start = Date.now()
  const { projectId, deploymentId } = req
  const log = (m: string) => req.onLog?.(m)
  // Bridge real command output (docker build, git clone, …) to the live stream,
  // in addition to whatever the caller already does with the chunk.
  const callerOnStreamChunk = req.onStreamChunk
  req.onStreamChunk = (chunk) => {
    callerOnStreamChunk?.(chunk)
    const line = chunk.data.replace(/\n+$/, '')
    if (line) broadcastDeploymentLog(deploymentId, line, project ?? undefined)
  }

  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) throw new Error(`Project ${projectId} not found`)
  if (!project.serverId || !project.server) {
    throw new Error('Project has no server assigned')
  }
  if (req.commit !== undefined && !isSafeCommitSha(req.commit)) {
    throw new Error(`"${req.commit}" is not a valid commit.`)
  }

  // Mark deployment as building.
  await db.deployment.update({
    where: { id: deploymentId },
    data: { status: 'building' },
  }).catch(() => {})
  broadcastDeploymentStatus(deploymentId, projectId, 'building')
  void announceDeployment({ projectId, deploymentId, phase: 'started' })

  // Stage runner: writes a DeploymentStage row, runs fn, marks completed/failed.
  const buildLog: string[] = []
  const stageLog = (msg: string) => {
    buildLog.push(msg)
    log(msg)
    broadcastDeploymentLog(deploymentId, msg, project)
  }

  async function runStage<T>(
    name: string,
    label: string,
    fn: () => Promise<T>,
    opts: { skip?: boolean; skipReason?: string } = {}
  ): Promise<T | undefined> {
    const stageStart = Date.now()
    const existing = await db.deploymentStage.findFirst({
      where: { deploymentId, name },
    })
    if (opts.skip) {
      if (existing) {
        await db.deploymentStage.update({
          where: { id: existing.id },
          data: { status: 'skipped', message: opts.skipReason || 'Skipped', label },
        })
      } else {
        await db.deploymentStage.create({
          data: {
            deploymentId,
            name,
            label,
            status: 'skipped',
            message: opts.skipReason || 'Skipped',
            order: ALL_STAGES.findIndex((s) => s.name === name),
          },
        })
      }
      stageLog(`[${name}] skipped — ${opts.skipReason || 'not applicable'}`)
      return undefined
    }
    if (existing) {
      await db.deploymentStage.update({
        where: { id: existing.id },
        data: { status: 'running', label, message: null, log: null, startedAt: new Date(), completedAt: null, durationMs: null },
      })
    } else {
      await db.deploymentStage.create({
        data: {
          deploymentId,
          name,
          label,
          status: 'running',
          startedAt: new Date(),
          order: ALL_STAGES.findIndex((s) => s.name === name),
        },
      })
    }
    stageLog(`[${name}] ${label}`)
    try {
      const result = await fn()
      const duration = Date.now() - stageStart
      const row = await db.deploymentStage.findFirst({ where: { deploymentId, name } })
      if (row) {
        await db.deploymentStage.update({
          where: { id: row.id },
          data: {
            status: 'completed',
            completedAt: new Date(),
            durationMs: duration,
            message: 'OK',
          },
        })
      }
      stageLog(`[${name}] OK (${duration}ms)`)
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const duration = Date.now() - stageStart
      const row = await db.deploymentStage.findFirst({ where: { deploymentId, name } })
      if (row) {
        await db.deploymentStage.update({
          where: { id: row.id },
          data: {
            status: 'failed',
            message,
            log: buildLog.slice(-30).join('\n'),
            completedAt: new Date(),
            durationMs: duration,
          },
        })
      }
      stageLog(`[${name}] FAILED: ${message}`)
      throw err
    }
  }

  // Heartbeat: the stale-deploy reaper (lib/deploy-guard) judges liveness by
  // the row's updatedAt, so keep it fresh for as long as this process works
  // on the deployment. A crashed panel stops the timer and the row is reaped.
  const heartbeat = setInterval(() => {
    void touchDeploymentHeartbeat(deploymentId).catch(() => {})
  }, DEPLOY_HEARTBEAT_MS)
  heartbeat.unref?.()

  // Whether `docker compose up` has started replacing the running container.
  // Before that point the previous version is still serving, so a failure
  // must not mark the project 'error' — the Caddyfile only includes 'running'
  // projects, and the next proxy regeneration would drop a working site.
  const deployState: DeployState = { containerReplaced: false }
  const previousStatus = project.status

  // Decide which pipeline to run.
  const method = project.deploymentMethod as DeploymentMethodId | null
  try {
    const result =
      method && getDeploymentMethod(method)
        ? await deployMethodProject(req, project, method, runStage, stageLog, buildLog, start, deployState)
        : await deployLegacyProject(req, project, runStage, stageLog, buildLog, start, deployState)
    // The branch head is live again: a rollback's auto-deploy pin no longer
    // describes the site (auto-deploy itself stays as the owner left it).
    if (result.ok && !req.commit) await clearRollbackPin(projectId)
    broadcastDeploymentStatus(deploymentId, projectId, result.ok ? 'live' : 'failed')
    void announceDeployment({
      projectId,
      deploymentId,
      phase: result.ok ? 'success' : 'failed',
      error: result.ok ? null : result.error,
      durationMs: Date.now() - start,
    })
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log(`DEPLOY FAILED: ${message}`)
    buildLog.push(`[FATAL] ${message}`)
    const keepStatus =
      !deployState.containerReplaced && (previousStatus === 'running' || previousStatus === 'stopped')
    if (keepStatus) {
      buildLog.push(
        `[info] The failure happened before the running container was replaced — the site keeps its previous state (${previousStatus}).`
      )
    } else {
      await db.project.update({
        where: { id: projectId },
        data: { status: 'error' },
      })
    }
    await db.deployment.update({
      where: { id: deploymentId },
      data: {
        status: 'failed',
        buildLog: buildLog.join('\n'),
        duration: Math.round((Date.now() - start) / 1000),
      },
    })
    broadcastDeploymentStatus(deploymentId, projectId, 'failed')
    void announceDeployment({
      projectId,
      deploymentId,
      phase: 'failed',
      error: message,
      durationMs: Date.now() - start,
    })
    return {
      ok: false,
      projectId,
      deploymentId,
      buildLog: buildLog.join('\n'),
      durationMs: Date.now() - start,
      error: message,
    }
  } finally {
    clearInterval(heartbeat)
  }
}

// ─── Stage runner signature ──────────────────────────────────────────────

type RunStage = <T>(
  name: string,
  label: string,
  fn: () => Promise<T>,
  opts?: { skip?: boolean; skipReason?: string }
) => Promise<T | undefined>
type StageLog = (msg: string) => void

interface DeployState {
  /** Set just before `docker compose up` starts replacing the old container. */
  containerReplaced: boolean
}

// ─── Hardening helpers (shared by both pipelines) ────────────────────────

// COMPOSE_ENV (stripped environment) and composeProjectFlag (`-p <name>`)
// live in ./deploy-safety so the pipeline and migration runners use exactly
// the same rules as the deployer.

const COMPOSE_FILE_NAMES = [
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'docker-compose.override.yml',
  'docker-compose.override.yaml',
  'compose.override.yml',
  'compose.override.yaml',
]

/**
 * Remove symlinks sitting where the deployer is about to write a file.
 *
 * putFile follows symlinks (SFTP open, or copyFile locally) and runs as root,
 * so a repository shipping `Dockerfile -> /etc/cron.d/x` turned "write the
 * generated Dockerfile" into "overwrite any file on the host". A symlink at
 * one of these names is never something we want to keep.
 */
/** Compose volume line for a WordPress site's PHP error log (see writeSiteTuningFiles). */
const PHP_LOG_MOUNT = './logs:/var/log/apsamo'

/**
 * Prepare ./logs for PHP's error log and rotate it. Runs as root on the host
 * in the site's deploy folder, in a folder the container can write, so it
 * only ever renames and removes directory entries (mv / rm never follow a
 * link the container may have planted) and never reads or writes through one.
 * Rotation: over 10 MB the log becomes php-errors.log.1 (one generation kept).
 */
const PHP_LOG_DIR_SCRIPT = [
  'if [ -L logs ]; then rm -f logs; fi',
  'mkdir -p logs',
  'chown 33:33 logs && chmod 0750 logs',
  'f=logs/php-errors.log',
  'if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %s "$f")" -gt 10485760 ]; then rm -f "$f.1"; mv -f "$f" "$f.1"; fi',
  'true',
].join('; ')

/**
 * Write the files the WordPress compose mounts read-only: php.ini and the
 * Apache worker sizing (see php-sizing.ts), both derived from the site's
 * memory. Always rewritten, so a redeploy applies the current sizing;
 * idempotent. A link or an empty folder Docker created at either path (from
 * a start before the file existed) is replaced.
 */
async function writeSiteTuningFiles(
  client: Parameters<typeof exec>[0],
  deployPath: string,
  planRamMB: number | null | undefined,
  hostRamGB: number | null | undefined,
  log?: (m: string) => void,
  opts: { overrides?: Partial<PhpIniValues>; errorLog?: boolean } = {}
): Promise<void> {
  const ram = effectiveSiteRamMB(planRamMB, hostRamGB)
  await unlinkSymlinks(client, deployPath, ['php.ini', 'apache-tuning.conf'])
  await exec(
    client,
    `cd ${shellQuote(deployPath)} && for f in php.ini apache-tuning.conf; do if [ -d "$f" ] && [ ! -L "$f" ]; then rmdir "$f" 2>/dev/null; fi; done; true`,
    { timeoutMs: 15000 }
  )
  if (opts.errorLog) {
    // ./logs is mounted at /var/log/apsamo: PHP (www-data, uid 33) writes
    // its error log there and the panel reads it for the customer
    // (lib/vps/php-error-log). Made before `compose up`, or Docker would
    // create it root-owned and PHP could not write. Rotated here too.
    await exec(client, `cd ${shellQuote(deployPath)} && ${PHP_LOG_DIR_SCRIPT}`, { timeoutMs: 15000 })
  }
  await putFile(
    client,
    `${deployPath}/php.ini`,
    sitePhpIni(ram, opts.overrides ?? {}, opts.errorLog ? { errorLog: WORDPRESS_PHP_ERROR_LOG } : {}),
    { mode: 0o644 }
  )
  await putFile(client, `${deployPath}/apache-tuning.conf`, apacheTuningConf(ram), { mode: 0o644 })
  log?.(`PHP and Apache sized for ${ram} MB of memory.`)
}

/**
 * Write the managed wp-config-docker.php (mounted over wp-config.php) with the
 * site's real database credentials. Idempotent; safe before or after the
 * container starts.
 *
 * Repairs the state an earlier failed deploy left behind: Docker creates an
 * empty DIRECTORY for a missing bind-mount source, and writing a file there
 * failed with EISDIR. An empty directory is removed; a non-empty one is
 * refused (it is not ours to delete).
 */
async function writeWordPressConfig(
  client: Parameters<typeof exec>[0],
  projectId: string,
  deployPath: string,
  log: (m: string) => void
): Promise<void> {
  // Re-fetch the DB credentials from the Project row: the caller's in-memory
  // project may predate provision_database, and placeholder values break the
  // site with "Error establishing a database connection".
  const freshDb = await db.project.findUnique({
    where: { id: projectId },
    select: { databaseHost: true, databaseName: true, databaseUser: true, databasePassword: true },
  })
  const dbHost = freshDb?.databaseHost || 'db'
  const dbName = freshDb?.databaseName || 'wp'
  const dbUser = freshDb?.databaseUser || 'wp'
  let dbPass = ''
  if (freshDb?.databasePassword) {
    try {
      const { decrypt } = await import('@/lib/encryption')
      dbPass = decrypt(freshDb.databasePassword)
    } catch {
      dbPass = ''
    }
  }
  const mailRuntime = await getSiteMailRuntime(projectId).catch(() => null)
  const buildCfg = (salts: string) => `<?php
// Behind the Caddy reverse proxy WordPress must trust X-Forwarded-Proto,
// otherwise it emits http:// asset URLs on https pages and the browser
// blocks them (mixed-content / unstyled admin + install pages).
if (isset(\$_SERVER['HTTP_X_FORWARDED_PROTO']) && \$_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https') {
    \$_SERVER['HTTPS'] = 'on';
    \$_SERVER['SERVER_PORT'] = 443;
}
define('DB_NAME',     ${JSON.stringify(dbName)});
define('DB_USER',     ${JSON.stringify(dbUser)});
define('DB_PASSWORD', ${JSON.stringify(dbPass)});
define('DB_HOST',     ${JSON.stringify(dbHost)});
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
${salts}
\$table_prefix = 'wp_';
define('WP_DEBUG', false);
if (!defined('ABSPATH')) define('ABSPATH', dirname(__FILE__) . '/');
require_once ABSPATH . 'wp-settings.php';
`
  // Layout: everything in <deployPath>/site, mounted as /var/www/html.
  // Sites deployed before kept only wp-content (and wp-config-docker.php,
  // mounted over wp-config.php) on disk; core lived inside the container where
  // the file manager could not show it. Move such a site over once.
  const site = `${deployPath}/site`
  const S = shellQuote(site)
  const D = shellQuote(deployPath)
  const layout = await exec(
    client,
    [
      `cd ${D} || exit 4`,
      `if [ -L site ]; then echo 'site must be a folder, not a link' >&2; exit 5; fi`,
      `mkdir -p site`,
      // Old wp-content -> site/wp-content (only if the new one does not exist yet).
      `if [ -d wp-content ] && [ ! -L wp-content ] && [ ! -e site/wp-content ]; then mv wp-content site/wp-content && echo MOVED_CONTENT; fi`,
      // Leftovers of the old layout (an empty folder Docker made, or the old file).
      `if [ -d wp-config-docker.php ] && [ ! -L wp-config-docker.php ]; then rmdir wp-config-docker.php 2>/dev/null || { echo 'wp-config-docker.php is a folder with files in it' >&2; exit 3; }; fi`,
      `rm -f wp-config-docker.php`,
      `if [ -d site/wp-config.php ] && [ ! -L site/wp-config.php ]; then rmdir site/wp-config.php 2>/dev/null || exit 3; fi`,
      `chown 33:33 ${S}`,
    ].join('\n'),
    { timeoutMs: 60000 }
  )
  if (layout.exitCode === 3) {
    throw new Error('wp-config-docker.php is a folder with files in it. Remove or rename that folder, then redeploy.')
  }
  if (layout.exitCode !== 0) {
    throw new Error(`Could not prepare the site folder: ${(layout.stderr || layout.stdout).trim().slice(0, 200)}`)
  }
  if (layout.stdout.includes('MOVED_CONTENT')) {
    log('Moved wp-content into site/ — every WordPress file is now in the site folder.')
  }
  // Only (re)write wp-config.php when it is ours to write. An imported site
  // keeps its own (its keys, table prefix and settings), and with no database
  // on record placeholders would replace working settings: both took a live
  // site down with "Error establishing a database connection".
  const existing = await exec(
    client,
    `f=${shellQuote(`${site}/wp-config.php`)}; if [ -f "$f" ] && [ ! -L "$f" ]; then grep -q ${shellQuote(MANAGED_WP_CONFIG_MARKER)} "$f" && echo MANAGED || echo CUSTOM; else echo NONE; fi`,
    { timeoutMs: 15000 }
  )
  const state = existing.stdout.trim()
  // Every value must be real before a working config is replaced: a missing
  // name/user, or a password that failed to decrypt, would otherwise write
  // 'wp' / '' over it and take the site down just like a missing host.
  const credentialsComplete = Boolean(
    freshDb?.databaseHost && freshDb.databaseName && freshDb.databaseUser && dbPass
  )
  if (state === 'CUSTOM') {
    log("Kept the site's own wp-config.php (not managed by the panel).")
  } else if (state === 'MANAGED' && !credentialsComplete) {
    log('WARNING: the database details on record are incomplete — kept the existing wp-config.php instead of writing placeholder values.')
  } else {
    if (!credentialsComplete) {
      log('WARNING: no provisioned database found on the project row — wp-config will contain placeholder DB values.')
    }
    // Keys and salts: keep the ones the managed file already has (so a
    // redeploy does not log everyone out), generate the missing ones.
    let existingSalts: ReturnType<typeof parseWpSalts> = {}
    if (state === 'MANAGED') {
      const cur = await exec(client, `cat ${shellQuote(`${site}/wp-config.php`)}`, { timeoutMs: 15000 })
      if (cur.exitCode === 0) existingSalts = parseWpSalts(cur.stdout)
    }
    const cfg = buildCfg(renderWpSalts(existingSalts))
    await unlinkSymlinks(client, site, ['wp-config.php'])
    await putFile(client, `${site}/wp-config.php`, cfg, { mode: 0o640 })
    await exec(client, `chown 33:33 ${shellQuote(`${site}/wp-config.php`)}`, { timeoutMs: 15000 })
  }
  await writeWordPressMailFiles(client, site, mailRuntime, log)
}

/** Marker line in the wp-config.php the panel generates. */
const MANAGED_WP_CONFIG_MARKER = 'Behind the Caddy reverse proxy WordPress must trust'

/**
 * Mail plugin + its settings file. Never touches wp-config.php except to drop
 * APSAMO_SMTP_* lines an earlier version put there (they would shadow the
 * settings file, e.g. keep an old password after a rotation).
 */
async function writeWordPressMailFiles(
  client: Parameters<typeof exec>[0],
  site: string,
  rt: Awaited<ReturnType<typeof getSiteMailRuntime>> | null,
  log: (m: string) => void
): Promise<void> {
  await writeWordPressMailPlugin(client, site, log)
  const cfgPath = `${site}/${WP_MAIL_CONFIG_PATH}`
  await exec(
    client,
    `f=${shellQuote(`${site}/wp-config.php`)}; if [ -f "$f" ] && [ ! -L "$f" ] && grep -q APSAMO_SMTP_ "$f"; then sed -i -e '/^\\/\\/ Outgoing mail through the hosting mail server/d' -e '/^\\/\\/ used by wp-content\\/mu-plugins\\/apsamo-mail.php/d' -e '/APSAMO_SMTP_/d' "$f"; fi`,
    { timeoutMs: 15000 }
  )
  if (!rt) {
    await exec(client, `rm -f -- ${shellQuote(cfgPath)}`, { timeoutMs: 15000 })
    return
  }
  const linkCheck = await exec(
    client,
    `cd ${shellQuote(site)} && { [ -L wp-content ] || [ -L ${shellQuote(WP_MAIL_CONFIG_PATH)} ]; } && echo LINK || true`,
    { timeoutMs: 15000 }
  )
  if (linkCheck.stdout.includes('LINK')) {
    log('WARNING: wp-content or the mail settings file is a link — mail settings were not written.')
    return
  }
  await putFile(client, cfgPath, wordPressMailConfigFile(rt), { mode: 0o640 })
  await exec(client, `chown 33:33 ${shellQuote(cfgPath)}`, { timeoutMs: 15000 })
}

/**
 * Install the managed must-use plugins: the mail plugin (inert unless wp-config
 * defines the APSAMO_SMTP_* constants) and the update guard (WordPress's own
 * background updates off; updates go through the panel). Idempotent: rewritten on every deploy, so existing
 * sites pick it up on their next redeploy.
 *
 * wp-content is writable by the site (uid 33). A link planted at wp-content or
 * mu-plugins would turn this root-owned write into a write anywhere on the
 * host, so links there are refused and the plugin is skipped.
 */
async function writeWordPressMailPlugin(
  client: Parameters<typeof exec>[0],
  site: string,
  log: (m: string) => void
): Promise<void> {
  const S = shellQuote(site)
  const prep = await exec(
    client,
    [
      `cd ${S} || exit 4`,
      `if [ -L wp-content ] || [ -L wp-content/mu-plugins ]; then exit 6; fi`,
      `mkdir -p wp-content/mu-plugins || exit 4`,
      `chown 33:33 wp-content wp-content/mu-plugins`,
      `[ -L ${shellQuote(WP_MAIL_PLUGIN_PATH)} ] && rm -f -- ${shellQuote(WP_MAIL_PLUGIN_PATH)}; true`,
      `[ -L ${shellQuote(WP_UPDATE_GUARD_PATH)} ] && rm -f -- ${shellQuote(WP_UPDATE_GUARD_PATH)}; true`,
    ].join('\n'),
    { timeoutMs: 30000 }
  )
  if (prep.exitCode === 6) {
    log('WARNING: wp-content or wp-content/mu-plugins is a link — the mail plugin was not installed.')
    return
  }
  if (prep.exitCode !== 0) {
    log(`WARNING: could not prepare wp-content/mu-plugins for the mail plugin: ${(prep.stderr || prep.stdout).trim().slice(0, 200)}`)
    return
  }
  await putFile(client, `${site}/${WP_MAIL_PLUGIN_PATH}`, WP_MAIL_PLUGIN, { mode: 0o644 })
  // Updates only through the panel (backup first): see lib/wordpress-update-guard.
  await putFile(client, `${site}/${WP_UPDATE_GUARD_PATH}`, WP_UPDATE_GUARD_PLUGIN, { mode: 0o644 })
}

/**
 * Push a changed mail setting (enable / disable / rotate / From) to a running
 * site without a full redeploy. WordPress: rewrite wp-config.php + plugin.
 * PHP: msmtp is baked into the image, so a redeploy is needed.
 */
export async function applySiteMailConfig(
  projectId: string
): Promise<{ applied: boolean; requiresRedeploy: boolean; message: string }> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) return { applied: false, requiresRedeploy: false, message: 'Project not found' }
  if (project.deploymentMethod === 'php') {
    return { applied: false, requiresRedeploy: true, message: 'Redeploy the site to apply the mail settings.' }
  }
  if (project.deploymentMethod !== 'wordpress') {
    return { applied: false, requiresRedeploy: false, message: 'Not a WordPress or PHP site.' }
  }
  if (!project.serverId || !project.server || !project.deployPath || isServerInDemoMode(project.server)) {
    return { applied: false, requiresRedeploy: false, message: 'Saved. It applies when the site is deployed.' }
  }
  try {
    const creds = await getServerCredentials(project.serverId)
    // Only the mail plugin and its settings file: never regenerate
    // wp-config.php just to change mail settings.
    const rt = await getSiteMailRuntime(projectId).catch(() => null)
    const log = (m: string) => console.log(`[site-mail ${projectId.slice(0, 8)}] ${m}`)
    await withConnection(creds, async (client) => {
      const site = `${project.deployPath}/site`
      const ok = await exec(client, `[ -d ${shellQuote(site)} ] && [ ! -L ${shellQuote(site)} ] && echo yes || true`, { timeoutMs: 15000 })
      if (!ok.stdout.includes('yes')) throw new Error('the site folder was not found')
      await writeWordPressMailFiles(client, site, rt, log)
    })
    return { applied: true, requiresRedeploy: false, message: 'Applied to the site.' }
  } catch (err) {
    return {
      applied: false,
      requiresRedeploy: true,
      message: `Saved, but the site could not be updated (${scrubInternals(err instanceof Error ? err.message : String(err))}). Redeploy to apply.`,
    }
  }
}

/**
 * Run a mail test script with PHP inside the site's own container, so the
 * test takes the same network path real mail does. null = no real container
 * to run it in (the caller falls back to an SMTP test from the panel).
 */
export async function runSiteMailTestInContainer(
  projectId: string,
  method: 'wordpress' | 'php',
  script: string,
  to: string
): Promise<{ ok: boolean; message: string } | null> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project?.serverId || !project.server || !project.containerName || isServerInDemoMode(project.server)) return null
  if (project.status !== 'running') return null
  const creds = await getServerCredentials(project.serverId)
  const user = method === 'wordpress' ? '-u 33:33 ' : ''
  const r = await withConnection(creds, (client) =>
    exec(
      client,
      `docker exec ${user}-e APSAMO_TEST_TO=${shellQuote(to)} ${shellQuote(project.containerName!)} php -r ${shellQuote(script)} 2>&1`,
      { timeoutMs: 90000 }
    )
  )
  const out = (r.stdout || r.stderr || '').trim()
  if (out.includes('APSAMO_MAIL_OK')) return { ok: true, message: 'Sent from inside the site container.' }
  const why = out.split('APSAMO_MAIL_FAIL').pop()?.trim() || out
  return { ok: false, message: (why || `exit ${r.exitCode}`).slice(-300) }
}

async function unlinkSymlinks(
  client: Parameters<typeof exec>[0],
  deployPath: string,
  names: string[]
): Promise<void> {
  const list = names.map((n) => shellQuote(`${deployPath}/${n}`)).join(' ')
  await exec(client, `for f in ${list}; do [ -L "$f" ] && rm -f -- "$f"; done; true`, {
    timeoutMs: 15000,
  })
}

/**
 * Validate the compose configuration `docker compose` will actually run,
 * before anything is built or started. Throws with every reason on failure.
 *
 * Applies to the panel's own generated files as well as customer ones: a
 * repository can ship a compose.yaml (which compose prefers over our
 * docker-compose.yml), an override file (merged automatically), or a `.env`
 * that sets COMPOSE_FILE / COMPOSE_PROJECT_NAME.
 */
async function validateComposeOnHost(
  client: Parameters<typeof exec>[0],
  opts: {
    deployPath: string
    externalPort: number
    allowedContainerName: string
    stageLog: StageLog
  }
): Promise<void> {
  const dp = opts.deployPath
  const errors: string[] = []
  const envFiles: string[] = []

  // 1. Files compose reads implicitly: no symlinks, no redirecting variables.
  const names = ['.env', ...COMPOSE_FILE_NAMES]
  const pre = await exec(
    client,
    `cd ${shellQuote(dp)} || exit 1; for f in ${names.map(shellQuote).join(' ')}; do ` +
      `if [ -L "$f" ]; then echo "@@SYMLINK $f"; elif [ -f "$f" ]; then echo "@@FILE $f $(head -c 262144 -- "$f" | base64 -w0)"; fi; done`,
    { timeoutMs: 20000 }
  )
  if (pre.exitCode !== 0) throw new Error('Could not read the project directory to check its compose files.')
  for (const line of pre.stdout.split('\n')) {
    const sym = line.match(/^@@SYMLINK (\S+)$/)
    if (sym) {
      errors.push(`${sym[1]} is a symbolic link — compose files and .env must be regular files in the project`)
      continue
    }
    const file = line.match(/^@@FILE (\S+) ?(\S*)$/)
    if (!file) continue
    const text = Buffer.from(file[2] || '', 'base64').toString('utf8')
    if (file[1] === '.env') {
      if (DANGEROUS_COMPOSE_ENV_RE.test(text)) {
        errors.push('.env must not set COMPOSE_FILE, COMPOSE_PROJECT_NAME, COMPOSE_ENV_FILES or COMPOSE_PATH_SEPARATOR')
      }
      continue
    }
    const scan = scanComposeText(text)
    for (const e of scan.errors) errors.push(`${file[1]}: ${e}`)
    envFiles.push(...scan.envFiles)
  }

  // 2. The effective model, exactly as compose resolves it.
  let model: unknown = null
  if (errors.length === 0) {
    const cfg = await exec(
      client,
      `cd ${shellQuote(dp)} && ${COMPOSE_ENV}docker compose config --format json`,
      { timeoutMs: 60000 }
    )
    if (cfg.exitCode !== 0) {
      errors.push(
        `docker compose could not read the configuration: ${(cfg.stderr || cfg.stdout).trim().slice(-600)}`
      )
    } else {
      try {
        model = JSON.parse(cfg.stdout)
      } catch {
        errors.push('docker compose printed a configuration that could not be parsed')
      }
    }
  }

  // 3. Rules on the model, then symlink-aware containment of every host path.
  if (model) {
    const res = checkComposeModel(model, {
      projectDir: dp,
      projectName: composeProjectName(dp),
      hostPort: opts.externalPort,
      allowedContainerName: opts.allowedContainerName,
    })
    errors.push(...res.errors)
    const paths = [
      ...res.hostPaths,
      ...envFiles.map((f) => path.posix.join(dp, f)),
    ]
    if (errors.length === 0 && paths.length > 0) {
      const rp = await exec(
        client,
        `realpath -m -- ${shellQuote(dp)}; for p in ${[...new Set(paths)].map(shellQuote).join(' ')}; do realpath -m -- "$p"; done`,
        { timeoutMs: 20000 }
      )
      const lines = rp.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
      const realBase = lines.shift()
      if (rp.exitCode !== 0 || !realBase) {
        errors.push('Could not resolve the paths used by the compose configuration')
      } else {
        const unique = [...new Set(paths)]
        lines.forEach((real, i) => {
          if (real !== realBase && !real.startsWith(realBase + '/')) {
            errors.push(`"${unique[i] ?? real}" resolves outside the project directory (symbolic link?)`)
          }
        })
      }
    }
  }

  if (errors.length > 0) {
    opts.stageLog('Compose configuration rejected:')
    for (const e of errors) opts.stageLog(`  - ${e}`)
    throw new Error(
      `The compose configuration was rejected for safety reasons: ${errors.slice(0, 5).join('; ')}` +
        (errors.length > 5 ? ` (and ${errors.length - 5} more)` : '')
    )
  }
  opts.stageLog('Compose configuration checked: no host access, ports or names outside this site.')
}

/**
 * Probe the app over HTTP before declaring it live. A container in state
 * "running" can still be crash-looping inside, or listening on another port;
 * any HTTP answer below 500 counts as up.
 */
async function verifyHttpUpstream(
  client: Parameters<typeof exec>[0],
  opts: { externalPort: number; containerName: string; containerPort: number; stageLog: StageLog }
): Promise<void> {
  const r = await exec(
    client,
    httpProbeScript({
      hostPort: opts.externalPort,
      containerName: opts.containerName,
      containerPort: opts.containerPort,
      attempts: 10,
      delaySec: 3,
    }),
    { timeoutMs: 180000 }
  )
  const out = r.stdout.trim().split('\n').pop() || ''
  if (r.exitCode === 0 && out.startsWith('PROBE_OK')) {
    opts.stageLog(`HTTP check passed (${out.replace('PROBE_OK ', '')}).`)
    return
  }
  throw new Error(
    `The site is not answering HTTP requests (${out.replace('PROBE_FAIL ', '') || 'no response'}). ` +
      `Check that the app listens on port ${opts.containerPort} and starts without errors.`
  )
}

/**
 * Record the commit that was actually checked out: on the project (what the
 * auto-deploy sweep compares the branch head against) and on this deployment
 * row (what history shows and a later rollback returns to). A rollback must
 * land on exactly the commit it asked for, otherwise the deploy stops here.
 */
async function recordDeployedCommit(
  client: Parameters<typeof exec>[0],
  projectId: string,
  deploymentId: string,
  deployPath: string,
  wanted: string | undefined,
  stageLog: StageLog
): Promise<void> {
  const r = await exec(client, `cd ${shellQuote(deployPath)} && git rev-parse HEAD`, { timeoutMs: 10000 })
  const sha = r.stdout.trim().toLowerCase()
  const real = /^[0-9a-f]{40}$/.test(sha) ? sha : null
  if (wanted && (!real || !real.startsWith(wanted.trim().toLowerCase()))) {
    throw new Error(`The checked-out commit (${real ? real.slice(0, 7) : 'unknown'}) is not the requested ${wanted.slice(0, 7)}.`)
  }
  if (real && wanted) stageLog(`Checked out ${real.slice(0, 7)}.`)
  await db.project.update({ where: { id: projectId }, data: { sourceCommit: real } }).catch(() => {})
  if (real) await db.deployment.update({ where: { id: deploymentId }, data: { commit: real } }).catch(() => {})
}

/**
 * Mark the deployment live only if it is still active. The stale-deploy
 * reaper may have marked it failed meanwhile; overwriting that would report a
 * run as live that the panel had already given up on.
 */
async function markDeploymentLive(
  projectId: string,
  deploymentId: string,
  data: { buildLog: string; deployUrl: string | null; duration: number }
): Promise<boolean> {
  const res = await db.deployment.updateMany({
    where: { id: deploymentId, status: { in: ACTIVE_DEPLOY_STATUSES } },
    data: { status: 'live', ...data },
  })
  if (res.count === 0) return false
  // Only one run serves the site: earlier live ones are now replaced.
  await supersedePreviousLive(projectId, deploymentId)
  return true
}

// ─── NEW: Method-based deploy pipeline ───────────────────────────────────


/**
 * A project as loaded by the deployer — always with its server relation.
 *
 * The bare `db.project.findUnique` return type omits `server`, so callers
 * reached for `project.server!` and the non-null assertion hid the fact that
 * the type was simply wrong. The queries do include the relation.
 */
type ProjectWithServer = NonNullable<
  Awaited<ReturnType<typeof db.project.findUnique>>
> & {
  server: Awaited<ReturnType<typeof db.server.findUnique>>
}

async function deployMethodProject(
  req: DeployRequest,
  project: ProjectWithServer,
  methodId: DeploymentMethodId,
  runStage: RunStage,
  stageLog: StageLog,
  buildLog: string[],
  start: number,
  deployState: DeployState
): Promise<DeployResult> {
  const { projectId, deploymentId } = req
  const method = getDeploymentMethod(methodId)!

  const deployPath = project.deployPath || `/opt/deployhub/projects/${project.slug}`
  // The name we ASK for. A project that brings its own compose file names its
  // own services, so the name we actually GET is resolved after `compose up`
  // and everything downstream uses that instead.
  let containerName = project.containerName || `deployhub-${project.slug}`
  const containerPort = project.containerPort || method.defaultPort
  const externalPort = project.externalPort || (await pickExternalPort(project.serverId!))

  // Parse installSettings (wizard config blob).
  const settings = parseInstallSettings(project.installSettings)

  await runStage('plan', 'Planning deployment…', async () => {
    stageLog(`Method: ${method.name} (${methodId})`)
    stageLog(`Source: ${project.deploymentSource || 'manual'}`)
    // Container name, ports and the host folder are internal: the console
    // keeps them for operators; the customer's build log does not.
    console.log(`[deploy ${projectId}] container ${containerName} (${containerPort} -> ${externalPort}) at ${deployPath}`)
    if (project.resourceCpuCores) stageLog(`Resources: ${project.resourceCpuCores} CPU, ${project.resourceRamMB || '?'}MB RAM, ${project.resourceStorageGB || '?'}GB storage`)
  })

  // ── DEMO MODE: simulated deploy with realistic build log ────────────
  if (isServerInDemoMode(project.server)) {
    const buildLogStr =
      (req.commit ? `Rollback: checking out commit ${req.commit.slice(0, 7)} instead of the branch head.\n` : '') +
      generateDemoBuildLog(project, method.name, containerName, containerPort, externalPort)
    for (const line of buildLogStr.split('\n')) {
      req.onStreamChunk?.({ stream: 'stdout', data: line + '\n' })
      await sleep(120)
    }
    const fakeContainerId = generateFakeContainerId()

    // Provision a demo database for WordPress/Laravel.
    if (method.needsDatabase) {
      await runStage('provision_database', 'Provisioning database…', async () => {
        const pdb = await provisionProjectDatabase(projectId, {
          type: 'mariadb',
          onLog: stageLog,
        })
        // Persist DB credentials onto the Project row.
        await db.project.update({
          where: { id: projectId },
          data: {
            databaseType: pdb.type,
            databaseName: pdb.name,
            databaseUser: pdb.username,
            databasePassword: encrypt(pdb.password),
            databaseHost: pdb.host,
            databasePort: pdb.port,
          },
        })
      })
    } else {
      await runStage('provision_database', 'Provisioning database…', async () => undefined, {
        skip: true,
        skipReason: 'Method does not need a database',
      })
    }

    // Skip the rest as completed (simulated).
    for (const s of ALL_STAGES) {
      if (s.name === 'plan' || s.name === 'provision_database') continue
      await runStage(s.name, s.label, async () => {
        await sleep(150)
      })
    }

    await db.project.update({
      where: { id: projectId },
      data: {
        status: 'running',
        containerId: fakeContainerId,
        containerName,
        containerPort,
        externalPort,
        deployPath,
        lastDeployedAt: new Date(),
        sslCertStatus: project.sslEnabled ? 'issued' : 'none',
        sslCertExpiry: project.sslEnabled
          ? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
          : null,
        sourceCommit: req.commit ? req.commit.toLowerCase() : 'demo-' + Date.now(),
      },
    })

    await db.deployment.update({
      where: { id: deploymentId },
      data: {
        status: 'live',
        buildLog: buildLogStr,
        deployUrl: siteUrl(project),
        duration: Math.round((Date.now() - start) / 1000),
      },
    })
    await supersedePreviousLive(projectId, deploymentId)

    return {
      ok: true,
      projectId,
      deploymentId,
      containerId: fakeContainerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      buildLog: buildLogStr,
      durationMs: Date.now() - start,
    }
  }

  // ── REAL deploy ─────────────────────────────────────────────────────
  const creds: SshCredentials = await getServerCredentials(project.serverId!)
  let containerId: string | undefined
  const envVars = withRuntimePort(
    await getProjectEnvVars(projectId),
    containerPort
  )

  await runStage('create_directory', 'Creating project directory…', async () => {
    await withConnection(creds, async (client) => {
      await exec(client, `mkdir -p ${shellQuote(deployPath)}`, { timeoutMs: 10000 })
    })
  })

  await runStage('download_source', 'Downloading source…', async () => {
    await withConnection(creds, async (client) => {
      const source = project.deploymentSource || 'git'
      if (req.commit && !(source === 'git' && project.repoUrl)) {
        throw new Error('Only a website deployed from a Git repository can be deployed at an earlier commit.')
      }
      if (source === 'imported') {
        // The migration runner already placed the customer's real site here.
        // Every other branch below either replaces the directory contents or
        // writes a placeholder app, so re-running the source stage on an
        // imported project would delete the site it is meant to be building.
        stageLog('Files were placed by a site import — keeping them as-is.')
        return
      }
      if (source === 'git' && project.repoUrl) {
        stageLog(`Cloning ${project.repoUrl}…`)
        const branch = project.sourceBranch || 'main'
        // Defence in depth: the create/PATCH endpoints validate repoUrl, but a
        // row that predates that check could hold a local path or file:// URL,
        // which would clone another tenant's directory off this host.
        if (!isRemoteGitUrl(project.repoUrl)) {
          throw new Error('The repository URL must be an https:// or git@host:owner/repo address.')
        }
        if (!isSafeGitBranch(branch)) {
          throw new Error(`"${branch}" is not a valid branch name.`)
        }
        // Decrypt the token the wizard collected, if there is one.
        let gitToken: string | null = null
        const tokenEnc = settingsGet<string>(settings, 'gitTokenEnc')
        if (tokenEnc) {
          try {
            gitToken = decrypt(tokenEnc)
          } catch (err) {
            stageLog('Stored git token could not be decrypted — cloning anonymously.')
          }
        }
        // The URL stays clean; the credential file carries the secret.
        const creds2 = await withGitCredentials(client, project.repoUrl, gitToken)
        const cloneUrl = project.repoUrl
        if (gitToken) stageLog('Using the stored access token for this repository.')
        // GIT_TERMINAL_PROMPT=0: without it git blocks trying to prompt for a
        // username on a private repo and only dies at the 180s timeout.
        if (req.commit) stageLog(`Rollback: checking out commit ${req.commit.slice(0, 7)} instead of the head of ${branch}.`)
        const cloneCmd = buildGitSourceCommand({
          deployPath,
          branch,
          cloneUrl,
          gitPrefix: creds2.prefix,
          commit: req.commit,
        })
        const r = await exec(client, cloneCmd, { timeoutMs: 180000 }).finally(
          () => void creds2.cleanup()
        )
        stageLog(redactToken(r.stdout.slice(-500), gitToken))
        if (r.exitCode !== 0) {
          if (req.commit && (r.stderr || '').includes(COMMIT_NOT_FOUND_MARK)) {
            throw new Error(commitNotFoundMessage(req.commit))
          }
          throw new Error(
            gitAccessError(
              project.repoUrl,
              branch,
              redactToken(r.stderr || '', gitToken)
            )
          )
        }
        // Capture commit sha.
        await recordDeployedCommit(client, projectId, deploymentId, deployPath, req.commit, stageLog)
      } else if (source === 'zip' && settings.uploadId) {
        const localZip = path.join(uploadRoot(), `${settings.uploadId}.zip`)
        let zipSize: number
        try {
          const st = await stat(localZip)
          if (!st.isFile()) throw new Error('not a regular file')
          zipSize = st.size
        } catch (err) {
          throw new Error(`ZIP upload not found on panel server (${localZip}): ${err instanceof Error ? err.message : err}`)
        }
        const remoteZip = `${deployPath}.upload.zip`
        stageLog(`Uploading ZIP (${zipSize} bytes) to VPS…`)
        // Streamed from disk over SFTP (fastPut). Reading the archive into a
        // Buffer first held the whole upload in the panel's heap, so a large
        // ZIP could take the panel process down.
        await putFileFromPath(client, localZip, remoteZip, { mode: 0o644 })
        // Refuse links and out-of-tree paths BEFORE extracting into the
        // project directory (see lib/vps/archive-safety).
        const listing = await exec(client, archiveListingCommand('zip', remoteZip), { timeoutMs: 120000 })
        const problems = listing.exitCode === 0 ? findUnsafeArchiveEntries(listing.stdout) : null
        if (problems === null || problems.length > 0) {
          await exec(client, `rm -f ${shellQuote(remoteZip)}`, { timeoutMs: 10000 }).catch(() => {})
          throw new Error(unsafeArchiveMessage(problems))
        }
        // A site zipped as its folder ("my-site/index.html") would publish
        // only a directory. See lib/vps/zip-layout.
        const flatten = (ZIP_FLATTEN_METHODS as readonly string[]).includes(methodId)
          ? zipFolderToFlatten(zipEntryNames(listing.stdout))
          : null
        stageLog('Extracting ZIP…')
        let r: ExecResult
        if (flatten) {
          stageLog(`The ZIP holds a single folder "${flatten}" — publishing its contents as the site root.`)
          const tmp = `${deployPath}.unzip-tmp`
          const T = shellQuote(tmp)
          r = await exec(
            client,
            `rm -rf ${T} && mkdir -p ${T} && unzip -o -q ${shellQuote(remoteZip)} -d ${T} 2>&1 && ` +
              `test -d ${shellQuote(`${tmp}/${flatten}`)} && ! test -L ${shellQuote(`${tmp}/${flatten}`)} && ` +
              `cp -a -- ${shellQuote(`${tmp}/${flatten}`)}/. ${shellQuote(deployPath)}/ 2>&1; ` +
              `rc=$?; rm -rf ${T} ${shellQuote(remoteZip)}; exit $rc`,
            { timeoutMs: 300000 }
          )
        } else {
          r = await exec(
            client,
            `unzip -o ${shellQuote(remoteZip)} -d ${shellQuote(deployPath)} 2>&1 && rm -f ${shellQuote(remoteZip)}`,
            { timeoutMs: 300000 }
          )
        }
        if (r.exitCode !== 0) throw new Error(`unzip failed: ${(r.stderr || r.stdout).slice(-500)}`)
      } else if (source === 'template') {
        stageLog('Writing starter template files…')
        const template = generatePlaceholderApp(methodId, project.name)
        for (const [filename, content] of Object.entries(template)) {
          await putFile(client, `${deployPath}/${filename}`, content, { mode: 0o644 })
        }
      } else {
        // Manual — write a placeholder app suitable for the method.
        stageLog('Writing placeholder app…')
        const placeholder = generatePlaceholderApp(methodId, project.name)
        for (const [filename, content] of Object.entries(placeholder)) {
          await putFile(client, `${deployPath}/${filename}`, content, { mode: 0o644 })
        }
      }
    })
  })

  // Provision database for WordPress/Laravel BEFORE writing the Dockerfile.
  if (method.needsDatabase) {
    await runStage('provision_database', 'Provisioning database…', async () => {
      // A redeploy keeps the site's database. This used to provision a NEW
      // database container on every deploy, so a site collected one MariaDB
      // container per redeploy (RAM, the plan's database limit) and its
      // content stayed behind in the old one.
      const current = await db.project.findUnique({
        where: { id: projectId },
        select: { databaseHost: true, databaseName: true, databasePassword: true },
      })
      if (current?.databaseHost && current.databaseName && current.databasePassword) {
        const host = current.databaseHost
        const state = await withConnection(creds, (client) =>
          exec(client, `docker inspect -f '{{.State.Status}}' ${shellQuote(host)} 2>/dev/null || echo missing`, {
            timeoutMs: 15000,
          })
        )
        const status = state.stdout.trim()
        if (status === 'running') {
          stageLog(`Reusing the site's database (${current.databaseName}).`)
          return
        }
        if (status && status !== 'missing') {
          const started = await withConnection(creds, (client) =>
            exec(client, `docker start ${shellQuote(host)} 2>&1`, { timeoutMs: 30000 })
          )
          if (started.exitCode === 0) {
            stageLog(`Started the site's database again (${current.databaseName}).`)
            return
          }
          stageLog(`The site's database container could not be started: ${started.stdout.trim().slice(0, 200)}`)
        }
        stageLog('The site\'s database container is gone — provisioning a new one.')
      }
      const pdb = await provisionProjectDatabase(projectId, {
        type: 'mariadb',
        onLog: stageLog,
      })
      await db.project.update({
        where: { id: projectId },
        data: {
          databaseType: pdb.type,
          databaseName: pdb.name,
          databaseUser: pdb.username,
          databasePassword: encrypt(pdb.password),
          databaseHost: pdb.host,
          databasePort: pdb.port,
        },
      })
    })
  } else {
    await runStage('provision_database', 'Provisioning database…', async () => undefined, {
      skip: true,
      skipReason: 'Method does not need a database',
    })
  }

  // Generate + write Dockerfile.
  //
  // The `docker` method means "this project builds itself" — its whole point
  // is the Dockerfile and compose file the customer wrote. Those were being
  // overwritten unconditionally: generateMethodDockerfile returns only a
  // comment for this method, so the customer's build instructions were
  // replaced with a file containing no FROM, and `docker build` then failed
  // with a syntax error on a Dockerfile they never wrote.
  const usesOwnBuildFiles = methodId === 'docker'
  // Set when we deferred to a compose file the project supplied, which means
  // the running container's name is theirs to choose, not ours to assume.
  let usingProvidedCompose = false
  // Outgoing mail identity (WordPress / PHP). Best-effort: a mail problem is
  // logged and never fails the deploy. See lib/site-mail.
  const siteMail: SiteMailRuntime | null = isSiteMailMethod(methodId)
    ? await ensureSiteMail(projectId, stageLog)
    : null
  let dockerfile = generateMethodDockerfile(methodId, project, settings, envVars, false, siteMail)
  await runStage('write_dockerfile', 'Writing Dockerfile…', async () => {
    await withConnection(creds, async (client) => {
      // Decide the image shape from what the repository actually contains,
      // now that the source is on disk. See standaloneRuntimeIsSafe.
      if (methodId === 'nodejs') {
        try {
          const probe = await exec(
            client,
            `cd ${shellQuote(deployPath)} && cat package.json 2>/dev/null | head -c 8000; ` +
              `echo '---APSAMO-SPLIT---'; cat next.config.js next.config.mjs next.config.ts 2>/dev/null | head -c 8000`,
            { timeoutMs: 20000 }
          )
          const [pkgJson = '', nextCfg = ''] = probe.stdout.split('---APSAMO-SPLIT---')
          if (standaloneRuntimeIsSafe(pkgJson, nextCfg)) {
            dockerfile = generateMethodDockerfile(methodId, project, settings, envVars, true)
            stageLog(
              'Next.js standalone output detected and `next start` is the start command — building a slim runtime image.'
            )
          }
        } catch {
          /* probing is an optimisation; failing it just keeps the safe image */
        }
      }
      // Files we write below must not be symlinks planted by the repository.
      await unlinkSymlinks(
        client,
        deployPath,
        usesOwnBuildFiles ? ['.dockerignore'] : ['Dockerfile', '.dockerignore']
      )
      // A PHP site's files are baked into its image, and a Git pull may have
      // reset a .htaccess: write the password-protected folders the customer
      // set up (Advanced → PHP) into the source before it is built.
      if (methodId === 'php') {
        await reapplyFolderProtectionsOnHost(client, projectId, deployPath, stageLog).catch((err: unknown) => {
          stageLog(`Password-protected folders could not be written: ${scrubInternals(err instanceof Error ? err.message : String(err))}`)
        })
      }
      const theirs = usesOwnBuildFiles
        ? await exec(
            client,
            `test -f ${shellQuote(deployPath + '/Dockerfile')} && ! test -L ${shellQuote(deployPath + '/Dockerfile')} && echo yes || echo no`,
            { timeoutMs: 15000 }
          )
        : null
      if (theirs?.stdout.trim() === 'yes') {
        stageLog('Using the Dockerfile from your project (not overwriting it).')
      } else {
        if (usesOwnBuildFiles) {
          throw new Error(
            'This project is set to build from its own Dockerfile, but no Dockerfile was found at the project root.'
          )
        }
        await putFile(client, `${deployPath}/Dockerfile`, dockerfile, { mode: 0o644 })
        stageLog(`Dockerfile written (${dockerfile.length} bytes)`)
      }
      // .dockerignore is additive and safe to refresh either way — but don't
      // clobber one the customer supplied.
      const ignore = await exec(
        client,
        `test -f ${shellQuote(deployPath + '/.dockerignore')} && echo yes || echo no`,
        { timeoutMs: 15000 }
      )
      if (ignore.stdout.trim() !== 'yes') {
        await putFile(client, `${deployPath}/.dockerignore`, '.git\nnode_modules\n.env\n.env.local\n', { mode: 0o644 })
      }
    })
  })

  // Generate + write docker-compose.yml.
  const composeYml = generateMethodCompose(methodId, project, settings, {
    containerName,
    deployPath,
    containerPort,
    externalPort,
    // Only PHP reads the password from its environment (msmtp); WordPress
    // reads it from the managed wp-config.php.
    envVars: methodId === 'php' ? { ...envVars, ...siteMailContainerEnv(siteMail) } : envVars,
  })
  await runStage('write_compose', 'Writing docker-compose.yml…', async () => {
    await withConnection(creds, async (client) => {
      if (usesOwnBuildFiles) {
        // compose.yaml is the modern spelling; both are honoured by
        // `docker compose`, and either one means the customer has defined
        // their own services — including ones we know nothing about.
        const existing = await exec(
          client,
          `for f in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do ` +
            `[ -f ${shellQuote(deployPath)}/$f ] && echo $f && break; done`,
          { timeoutMs: 15000 }
        )
        const found = existing.stdout.trim()
        if (found) {
          usingProvidedCompose = true
          stageLog(`Using ${found} from your project (not overwriting it).`)
        }
      }
      if (!usingProvidedCompose) {
        await unlinkSymlinks(client, deployPath, ['docker-compose.yml'])
        await putFile(client, `${deployPath}/docker-compose.yml`, composeYml, { mode: 0o644 })
        stageLog('docker-compose.yml written')
        if (composeYml.includes('apache-tuning.conf')) {
          await writeSiteTuningFiles(client, deployPath, project.resourceRamMB, project.server?.ramGB, stageLog, {
            overrides: storedPhpOverrides(settings),
            errorLog: composeYml.includes(PHP_LOG_MOUNT),
          })
        }
      }
      // Validate what compose will really run, for customer and generated
      // files alike, before anything is built. A customer file may not name
      // containers; the panel's own file names exactly one.
      await validateComposeOnHost(client, {
        deployPath,
        externalPort,
        allowedContainerName: usingProvidedCompose ? `deployhub-${project.slug}` : containerName,
        stageLog,
      })
    })
  })

  // For Laravel: write .env with DB credentials before build.
  if (methodId === 'laravel') {
    await runStage('run_migrations', 'Writing .env + running migrations…', async () => {
      await withConnection(creds, async (client) => {
        // The customer's own .env (from their repo or edited by them) holds
        // their APP_KEY and settings: replacing it on every deploy reset the
        // key and wrote placeholder DB values. Only a missing file or one the
        // panel wrote is (re)generated.
        const envState = await exec(
          client,
          `f=${shellQuote(`${deployPath}/.env`)}; if [ -f "$f" ] && [ ! -L "$f" ]; then grep -q ${shellQuote(MANAGED_LARAVEL_ENV_MARKER)} "$f" && echo MANAGED || echo CUSTOM; else echo NONE; fi`,
          { timeoutMs: 15000 }
        )
        if (envState.stdout.trim() === 'CUSTOM') {
          stageLog("Kept the site's own .env (not managed by the panel).")
          return
        }
        let dbPassword = ''
        if (project.databasePassword) {
          try {
            const { decrypt } = await import('@/lib/encryption')
            dbPassword = decrypt(project.databasePassword)
          } catch {
            dbPassword = ''
          }
        }
        // Keep the key a previous deploy generated (rewriting APP_KEY= empty
        // made the post-install step generate a new one every deploy).
        let appKey = ''
        if (envState.stdout.trim() === 'MANAGED') {
          const k = await exec(client, `grep -m1 -E '^APP_KEY=' ${shellQuote(`${deployPath}/.env`)} 2>/dev/null || true`, { timeoutMs: 15000 })
          appKey = k.stdout.trim().replace(/^APP_KEY=/, '').replace(/^['"]|['"]$/g, '')
        }
        const envContent = generateLaravelEnv(project, await intendedSiteHost(projectId), dbPassword, appKey)
        if (!/^DB_HOST=/m.test(envContent)) {
          stageLog('WARNING: no complete database on record for this site — the .env was written without database settings.')
        }
        await unlinkSymlinks(client, deployPath, ['.env'])
        await putFile(client, `${deployPath}/.env`, envContent, { mode: 0o640 })
        // We'll actually run the migrations AFTER the container is up — for
        // now just stage the .env. Mark as completed; the post_install stage
        // will run `php artisan migrate`.
      })
    })
  }

  // Build image.
  await runStage('build_image', 'Building Docker image…', async () => {
    await withConnection(creds, async (client) => {
      const buildGen = execStream(
        client,
        // BUILDX_NO_DEFAULT_ATTESTATIONS: buildx writes an SBOM/provenance
        // attestation manifest by default. Nothing in this platform reads it.
        //
        // The timeout was 600s. A real customer build measured 660s for the
        // image step alone, so this was already past the limit and a slightly
        // larger app would have been killed mid-build with a confusing error.
        `cd ${shellQuote(deployPath)} && ${COMPOSE_ENV}BUILDX_NO_DEFAULT_ATTESTATIONS=1 docker compose ${composeProjectFlag(deployPath)}build --progress=plain 2>&1`,
        { timeoutMs: 1800000 }
      )
      let final: ExecResult | undefined
      while (true) {
        const r = await buildGen.next()
        if (r.done) {
          final = r.value
          break
        }
        req.onStreamChunk?.(r.value)
        stageLog(r.value.data.replace(/\n$/, ''))
      }
      if (final && final.exitCode !== 0) {
        throw new Error(`docker build failed (exit ${final.exitCode})`)
      }
    })
  })

  // Gate: run the project's active pipelines against the image just built,
  // before anything is swapped. A failure throws, so `docker compose up` below
  // never runs and the container currently serving traffic is left alone.
  //
  // This is what makes a pipeline worth having. Auto-update deploys whatever
  // lands on the branch; without a gate, a broken commit reaches production and
  // the first anyone knows is a customer noticing. Pipelines are opt-in
  // (status 'active' + a deploy/push trigger), so a project with none — or with
  // drafts — deploys exactly as before.
  // Count only pipelines that actually gate, so the stage is skipped (rather
  // than running and finding nothing) for a project whose pipelines are merely
  // active. See gatesDeploys in lib/pipeline-runner.
  // A site not deployed from Git never runs its pipelines (lib/site-type
  // canDeployFromGit), so they cannot gate its deploys either.
  const pipelinesRun = await projectCanRunPipelines(projectId)
  const gatingRows = pipelinesRun
    ? await db.pipeline.findMany({
        where: { projectId, status: 'active' },
        select: { triggerEvents: true },
      })
    : []
  const gating = gatingRows.filter((p) => {
    try {
      const parsed = JSON.parse(p.triggerEvents)
      return Array.isArray(parsed) && parsed.map(String).includes('deploy')
    } catch {
      return p.triggerEvents === 'deploy'
    }
  }).length
  await runStage(
    'run_checks',
    'Running pipeline checks…',
    async () => {
      await withConnection(creds, async (client) => {
        const res = await runPreDeployChecks(projectId, deployPath, client, {
          commit: project.sourceCommit,
          branch: project.sourceBranch,
          onLog: stageLog,
        })
        if (!res.ok) {
          throw new Error(
            `Pipeline checks failed, deployment stopped before the container was replaced. ` +
              `The running site is untouched. Failed: ${res.failures.join('; ')}`
          )
        }
        if (res.ran > 0) stageLog(`All checks passed across ${res.ran} pipeline(s).`)
      })
    },
    !pipelinesRun
      ? { skip: true, skipReason: 'Pipelines run only for websites deployed from Git' }
      : gating === 0
        ? { skip: true, skipReason: 'No pipeline is set to gate deployments' }
        : {}
  )

  // Start container.
  await runStage('start_container', 'Starting container…', async () => {
    await withConnection(creds, async (client) => {
      // WordPress bind-mounts ./wp-config-docker.php. If the file does not
      // exist when the container is created, Docker creates a DIRECTORY at
      // that path; the install step then failed with EISDIR and the site was
      // left broken (sites built from uploaded files never had the file).
      // Write the real config first.
      if (methodId === 'wordpress') {
        await writeWordPressConfig(client, projectId, deployPath, stageLog)
      }
      // From here on the previous container may be stopped or replaced.
      deployState.containerReplaced = true
      // A container that holds one of our container names but belongs to a
      // different compose service (imported sites ran as service "web", the
      // deployer generates "wordpress") makes `compose up` fail with a name
      // conflict. Remove only those, just before compose recreates them.
      await exec(
        client,
        `cd ${shellQuote(deployPath)} && ${COMPOSE_ENV}${staleServiceContainerCleanup(composeProjectFlag(deployPath))}`,
        { timeoutMs: 60000 }
      ).catch(() => undefined)
      // WordPress: /var/www/html is an anonymous volume holding only core files
      // (the image restores them; wp-content and wp-config are bind mounts and
      // the database is a separate container). Renewing it clears a stale
      // wp-config.php FOLDER left by an earlier failed deploy, which otherwise
      // blocks the config file mount ("not a directory").
      const upGen = execStream(
        client,
        `cd ${shellQuote(deployPath)} && ${BIND_SOURCE_GUARD}${COMPOSE_ENV}docker compose ${composeProjectFlag(deployPath)}up -d${methodId === 'wordpress' ? ' --renew-anon-volumes' : ''} 2>&1`,
        { timeoutMs: 180000 }
      )
      let upResult: ExecResult | undefined
      while (true) {
        const r = await upGen.next()
        if (r.done) {
          upResult = r.value
          break
        }
        req.onStreamChunk?.(r.value)
        stageLog(r.value.data.replace(/\n$/, ''))
      }
      if (upResult && upResult.exitCode !== 0) {
        throw new Error(`docker compose up failed (exit ${upResult.exitCode})`)
      }
      // A project-supplied compose file names its own containers, so the name
      // we assumed does not exist. Ask compose which container it actually
      // started rather than inspecting a name nothing answers to — otherwise
      // the deploy succeeds and then fails its own verification.
      if (usingProvidedCompose) {
        const ids = await exec(
          client,
          `cd ${shellQuote(deployPath)} && (${COMPOSE_ENV}docker compose ${composeProjectFlag(deployPath)}ps -q 2>/dev/null || docker-compose ps -q 2>/dev/null) | head -1`,
          { timeoutMs: 30000 }
        )
        const firstId = ids.stdout.trim().split('\n')[0]?.trim()
        if (firstId) {
          const nameOut = await exec(
            client,
            `docker inspect --format '{{.Name}}' ${shellQuote(firstId)} 2>/dev/null || true`,
            { timeoutMs: 15000 }
          )
          const realName = nameOut.stdout.trim().replace(/^\//, '')
          if (realName && realName !== containerName) {
            stageLog(`Your compose file started "${realName}" — tracking that container.`)
            containerName = realName
          }
        } else {
          throw new Error(
            'Your compose file did not start any containers. Check that it defines at least one service.'
          )
        }
      }

      // Connect to deployhub network.
      await exec(client, `docker network connect deployhub ${shellQuote(containerName)} 2>/dev/null || true`, { timeoutMs: 15000 })
      // Verify running.
      const inspect = await exec(
        client,
        `docker inspect --format '{{.Id}} {{.State.Status}}' ${shellQuote(containerName)}`,
        { timeoutMs: 15000 }
      )
      const [cid, state] = inspect.stdout.trim().split(' ')
      if (!cid || state !== 'running') {
        const logs = await exec(client, `docker logs ${shellQuote(containerName)} --tail 50 2>&1`, { timeoutMs: 15000 })
        throw new Error(`Container did not start (state=${state}). Logs:\n${logs.stdout.slice(0, 1000)}`)
      }
      containerId = cid
      stageLog(`Container running: ${cid.slice(0, 12)}`)
    })
  })

  // Persist container details NOW — BEFORE configure_proxy. configureProjectProxy
  // requires project.containerName, and its Caddyfile generator only includes
  // projects with status='running', so this must land before the proxy stage.
  await db.project.update({
    where: { id: projectId },
    data: { status: 'running', containerId, containerName, containerPort, externalPort, deployPath },
  })

  // Post-install steps per method.
  if (methodId === 'wordpress') {
    await runStage('post_install', 'Running WordPress install…', async () => {
      await withConnection(creds, async (client) => {
        // Wait for WordPress to be ready.
        for (let i = 0; i < 30; i++) {
          const check = await exec(client, `docker exec ${shellQuote(containerName)} sh -c 'curl -sf http://localhost/ >/dev/null 2>&1 && echo ok || echo no'`, { timeoutMs: 10000 })
          if (check.stdout.trim() === 'ok') break
          await sleep(2000)
        }
        const adminUser = project.wpAdminUser || 'admin'
        // The site owner's own address when none was chosen: the placeholder
        // admin@example.com left WordPress password resets going nowhere.
        const owner = project.wpAdminEmail
          ? null
          : await db.user.findUnique({ where: { id: project.userId }, select: { email: true } })
        const adminEmail = project.wpAdminEmail || owner?.email || 'admin@example.com'
        let adminPass = ''
        if (project.wpAdminPassword) {
          try {
            const { decrypt } = await import('@/lib/encryption')
            adminPass = decrypt(project.wpAdminPassword)
          } catch {
            adminPass = ''
          }
        }
        // SECURITY: never fall back to a fixed password — every site created
        // without one would share it. Generate one and keep it (encrypted) so
        // the owner can reset or reveal it from the WordPress tab.
        if (!adminPass) {
          const { randomBytes } = await import('crypto')
          adminPass = randomBytes(18).toString('base64url')
          await db.project.update({ where: { id: projectId }, data: { wpAdminPassword: encrypt(adminPass) } })
          stageLog('No admin password was chosen — generated a random one (see the WordPress tab).')
        }
        // Same managed config as before the container started (idempotent).
        await writeWordPressConfig(client, projectId, deployPath, stageLog)
        // Run wp core install via the wp-cli container. The site URL is the
        // site's own domain from the start (never a platform address).
        const host = await intendedSiteHost(projectId)
        if (!host) {
          // Only a site created before domains were required can get here.
          // An installed WordPress keeps its URL; a fresh one must not be
          // installed on a made-up address.
          const installed = await exec(
            client,
            `docker run --rm --network deployhub --user 33:33 --volumes-from ${shellQuote(containerName)} -w /var/www/html wordpress:cli wp core is-installed --path=/var/www/html >/dev/null 2>&1 && echo yes || echo no`,
            { timeoutMs: 60000 }
          )
          if (installed.stdout.trim().endsWith('yes')) {
            stageLog('No domain connected — WordPress is already installed, leaving its address unchanged.')
            return
          }
          throw new Error('Connect a domain to this website before installing WordPress — the domain becomes its address.')
        }
        const url = `https://${host}`
        // --user 33:33: the apache image serves files as www-data (uid 33); the
        // cli image defaults to uid 82, which would leave files Apache can't write.
        // --volumes-from: WordPress core lives in the site container's own
        // /var/www/html volume; mounting only deployPath (wp-content + config)
        // gave WP-CLI no core files ("This does not seem to be a WordPress
        // installation"), so no site built from files could ever install.
        const wpCmd = `docker run --rm --network deployhub --user 33:33 --volumes-from ${shellQuote(containerName)} -w /var/www/html wordpress:cli wp core install --path=/var/www/html --url=${shellQuote(url)} --title=${shellQuote(project.name)} --admin_user=${shellQuote(adminUser)} --admin_password=${shellQuote(adminPass)} --admin_email=${shellQuote(adminEmail)} --skip-email`
        const r = await exec(client, `${wpCmd} 2>&1`, { timeoutMs: 120000 })
        stageLog(r.stdout.split(adminPass).join('***').slice(-800))
        // SECURITY: a failed install leaves WordPress at its setup screen, where
        // the first visitor can claim the site. Fail the deployment instead of
        // reporting success. ("already installed" on a redeploy is fine.)
        if (r.exitCode !== 0 && !/already installed/i.test(r.stdout)) {
          throw new Error('WordPress install failed — see the log above. Redeploy once the cause is fixed.')
        }
      })
    })
  } else if (methodId === 'laravel') {
    await runStage('post_install', 'Running Laravel migrations…', async () => {
      await withConnection(creds, async (client) => {
        const cmds = [
          `docker exec ${shellQuote(containerName)} sh -c 'composer install --no-dev --optimize-autoloader 2>&1 || true'`,
          // Only when the app has no key yet: regenerating it on every deploy
          // signed every user out and made encrypted data unreadable.
          `docker exec ${shellQuote(containerName)} sh -c 'if grep -qE "^APP_KEY=.+" .env 2>/dev/null; then echo "APP_KEY already set"; else php artisan key:generate --force 2>&1 || true; fi'`,
          `docker exec ${shellQuote(containerName)} sh -c 'php artisan migrate --force 2>&1 || true'`,
          `docker exec ${shellQuote(containerName)} sh -c 'php artisan config:cache 2>&1 || true'`,
          `docker exec ${shellQuote(containerName)} sh -c 'php artisan storage:link 2>&1 || true'`,
        ]
        for (const c of cmds) {
          const r = await exec(client, c, { timeoutMs: 180000 })
          stageLog(r.stdout.slice(-400))
        }
      })
    })
  } else if (methodId === 'nodejs') {
    // Build was already run inside the Dockerfile; nothing extra needed.
    await runStage('post_install', 'Post-install setup…', async () => {
      stageLog('No post-install steps for Node.js')
    })
  } else {
    await runStage('post_install', 'Post-install setup…', async () => undefined, {
      skip: true,
      skipReason: 'Method has no post-install step',
    })
  }

  // Configure reverse proxy. configureProjectProxy reports failure as
  // {ok:false} rather than throwing; ignoring it marked deploys live with no
  // working route to them.
  await runStage('configure_proxy', 'Configuring reverse proxy…', async () => {
    const proxy = await configureProjectProxy(project.id, { onLog: stageLog })
    if (!proxy.ok) throw new Error(`Reverse proxy configuration failed: ${proxy.message}`)
  })

  // Configure SSL. The proxy stage already ran a verified TLS check and
  // recorded 'issued' (with the real expiry) or 'pending'.
  await runStage('configure_ssl', 'Configuring SSL…', async () => {
    if (project.sslEnabled) {
      const row = await db.project.findUnique({
        where: { id: projectId },
        select: { sslCertStatus: true },
      })
      stageLog(
        row?.sslCertStatus === 'issued'
          ? 'SSL certificate verified.'
          : 'SSL certificate not served yet — Caddy is obtaining it; status stays "pending" until a TLS check confirms it.'
      )
    } else {
      stageLog('SSL is disabled for this project.')
    }
  })

  // Only Laravel has work here, and it does it before the build (writing
  // .env, above). Every other method never called this stage at all, so the
  // row pre-created by /api/hosting/create stayed "pending" and the finished
  // deployment showed a step that looked stuck. The legacy path has always
  // marked it skipped; the method path never did.
  if (methodId !== 'laravel') {
    await runStage('run_migrations', 'Running migrations…', async () => undefined, {
      skip: true,
      skipReason: `No migration step for ${methodId}`,
    })
  }

  // Verify.
  await runStage('verify', 'Verifying deployment…', async () => {
    await withConnection(creds, async (client) => {
      const inspect = await exec(
        client,
        `docker inspect --format '{{.State.Status}}' ${shellQuote(containerName)}`,
        { timeoutMs: 10000 }
      )
      const state = inspect.stdout.trim()
      if (state !== 'running') throw new Error(`Container state is ${state}, expected running`)
      stageLog('Container verified running.')
      await verifyHttpUpstream(client, { externalPort, containerName, containerPort, stageLog })
    })
  })

  // Persist final state. SSL status is NOT written here: it was recorded from
  // a real TLS check in the proxy stage (this used to stamp 'issued' with a
  // made-up 90-day expiry).
  await db.project.update({
    where: { id: projectId },
    data: {
      status: 'running',
      containerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      lastDeployedAt: new Date(),
      ...(project.sslEnabled ? {} : { sslCertStatus: 'none', sslCertExpiry: null }),
    },
  })

  // WordPress: WP-CLI for the site's Terminal and cron jobs (lib/vps/wp-cli).
  // Not part of the deploy's success: the health sweep retries it.
  if (methodId === 'wordpress') {
    const { ensureWpCliInContainer } = await import('./wp-cli')
    const added = await withConnection(creds, (client) => ensureWpCliInContainer(client, containerName)).catch(() => false)
    buildLog.push(added ? 'WP-CLI ready (wp command in Terminal and cron jobs).' : 'WP-CLI could not be added now; it is retried automatically.')
  }

  const stillActive = await markDeploymentLive(projectId, deploymentId, {
    buildLog: buildLog.join('\n'),
    deployUrl: siteUrl(project),
    duration: Math.round((Date.now() - start) / 1000),
  })
  if (!stillActive) {
    return {
      ok: false,
      projectId,
      deploymentId,
      containerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      buildLog: buildLog.join('\n'),
      durationMs: Date.now() - start,
      error: 'This deployment had already been marked abandoned; its result was not recorded as live.',
    }
  }

  return {
    ok: true,
    projectId,
    deploymentId,
    containerId,
    containerName,
    containerPort,
    externalPort,
    deployPath,
    buildLog: buildLog.join('\n'),
    durationMs: Date.now() - start,
  }
}

// ─── LEGACY pipeline (project.stack-based) ───────────────────────────────

async function deployLegacyProject(
  req: DeployRequest,
  project: ProjectWithServer,
  runStage: RunStage,
  stageLog: StageLog,
  buildLog: string[],
  start: number,
  deployState: DeployState
): Promise<DeployResult> {
  const { projectId, deploymentId } = req
  const log = (m: string) => req.onLog?.(m)
  const stack = getStackDefinition(project.stack)
  if (!stack) throw new Error(`Unknown stack: ${project.stack}`)

  const deployPath = project.deployPath || `/opt/deployhub/projects/${project.slug}`
  const containerName = project.containerName || `deployhub-${project.slug}`
  const containerPort = project.containerPort || stack.port
  const externalPort = project.externalPort || (await pickExternalPort(project.serverId!))

  await runStage('plan', 'Planning deployment…', async () => {
    stageLog(`Stack: ${stack.name} (legacy pipeline)`)
    console.log(`[deploy ${projectId}] container ${containerName} (${containerPort} -> ${externalPort})`)
  })

  // DEMO MODE
  if (isServerInDemoMode(project.server)) {
    const buildLogStr =
      (req.commit ? `Rollback: checking out commit ${req.commit.slice(0, 7)} instead of the branch head.\n` : '') +
      generateDemoBuildLog(project, stack.name, containerName, containerPort, externalPort)
    log('[demo mode] Simulating deploy…')
    for (const line of buildLogStr.split('\n')) {
      req.onStreamChunk?.({ stream: 'stdout', data: line + '\n' })
      await sleep(120)
    }
    const fakeContainerId = generateFakeContainerId()

    // Skip DB + post-install for legacy stacks.
    await runStage('create_directory', 'Creating project directory…', async () => undefined)
    await runStage('download_source', 'Downloading source…', async () => undefined)
    await runStage('provision_database', 'Provisioning database…', async () => undefined, {
      skip: true,
      skipReason: 'Legacy stack',
    })
    await runStage('write_dockerfile', 'Writing Dockerfile…', async () => undefined)
    await runStage('write_compose', 'Writing docker-compose.yml…', async () => undefined)
    await runStage('build_image', 'Building Docker image…', async () => undefined)
    await runStage('start_container', 'Starting container…', async () => undefined)
    await runStage('configure_proxy', 'Configuring reverse proxy…', async () => undefined)
    await runStage('configure_ssl', 'Configuring SSL…', async () => undefined)
    await runStage('run_migrations', 'Running migrations…', async () => undefined, {
      skip: true,
      skipReason: 'Legacy stack',
    })
    await runStage('post_install', 'Post-install setup…', async () => undefined, {
      skip: true,
      skipReason: 'Legacy stack',
    })
    await runStage('verify', 'Verifying deployment…', async () => undefined)

    await db.project.update({
      where: { id: projectId },
      data: {
        status: 'running',
        containerId: fakeContainerId,
        containerName,
        containerPort,
        externalPort,
        deployPath,
        lastDeployedAt: new Date(),
        ...(req.commit ? { sourceCommit: req.commit.toLowerCase() } : {}),
        sslCertStatus: project.sslEnabled ? 'issued' : 'none',
        sslCertExpiry: project.sslEnabled
          ? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
          : null,
      },
    })
    await db.deployment.update({
      where: { id: deploymentId },
      data: {
        status: 'live',
        buildLog: buildLogStr,
        deployUrl: siteUrl(project),
        duration: Math.round((Date.now() - start) / 1000),
      },
    })
    await supersedePreviousLive(projectId, deploymentId)
    return {
      ok: true,
      projectId,
      deploymentId,
      containerId: fakeContainerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      buildLog: buildLogStr,
      durationMs: Date.now() - start,
    }
  }

  // REAL deploy
  const creds: SshCredentials = await getServerCredentials(project.serverId!)
  let containerId: string | undefined

  await runStage('create_directory', 'Creating project directory…', async () => {
    await withConnection(creds, async (client) => {
      await exec(client, `mkdir -p ${shellQuote(deployPath)}`, { timeoutMs: 10000 })
    })
  })

  await runStage('download_source', 'Downloading source…', async () => {
    await withConnection(creds, async (client) => {
      if (req.commit && !project.repoUrl) {
        throw new Error('Only a website deployed from a Git repository can be deployed at an earlier commit.')
      }
      if (project.repoUrl) {
        log(`Cloning ${project.repoUrl}…`)
        if (!isRemoteGitUrl(project.repoUrl)) {
          throw new Error('The repository URL must be an https:// or git@host:owner/repo address.')
        }
        const legacyBranch = project.sourceBranch || 'main'
        if (!isSafeGitBranch(legacyBranch)) throw new Error(`"${legacyBranch}" is not a valid branch name.`)
        if (req.commit) stageLog(`Rollback: checking out commit ${req.commit.slice(0, 7)} instead of the head of ${legacyBranch}.`)
        const clone = await exec(
          client,
          req.commit
            ? buildGitSourceCommand({
                deployPath,
                branch: legacyBranch,
                cloneUrl: project.repoUrl,
                gitPrefix: 'GIT_TERMINAL_PROMPT=0 git ',
                commit: req.commit,
              })
            : // After a rollback the checkout is detached, and `git pull` refuses
              // to run there: return to the branch first.
              `if [ -d ${shellQuote(deployPath + '/.git')} ]; then cd ${shellQuote(deployPath)} && { git symbolic-ref -q HEAD >/dev/null || git checkout --force ${shellQuote(legacyBranch)}; } && GIT_TERMINAL_PROMPT=0 git pull; else rm -rf ${shellQuote(deployPath)}/* ${shellQuote(deployPath)}/.[!.]* 2>/dev/null; GIT_TERMINAL_PROMPT=0 git clone -- ${shellQuote(project.repoUrl)} ${shellQuote(deployPath)}; fi`,
          { timeoutMs: 120000 }
        )
        stageLog(clone.stdout.slice(-400))
        if (clone.exitCode !== 0) {
          if (req.commit && (clone.stderr || '').includes(COMMIT_NOT_FOUND_MARK)) {
            throw new Error(commitNotFoundMessage(req.commit))
          }
          throw new Error(
            gitAccessError(project.repoUrl, legacyBranch, clone.stderr || '')
          )
        }
        if (req.commit) await recordDeployedCommit(client, projectId, deploymentId, deployPath, req.commit, stageLog)
      } else {
        log('No repo URL — writing placeholder app from stack template…')
        const placeholder = generatePlaceholderApp(project.stack as DeploymentMethodId, project.name)
        for (const [filename, content] of Object.entries(placeholder)) {
          await putFile(client, `${deployPath}/${filename}`, content, { mode: 0o644 })
        }
        stageLog(`Wrote ${Object.keys(placeholder).length} placeholder files`)
      }
    })
  })

  await runStage('provision_database', 'Provisioning database…', async () => undefined, {
    skip: true,
    skipReason: 'Legacy stack',
  })

  await runStage('write_dockerfile', 'Writing Dockerfile…', async () => {
    if (stack.dockerfile && project.stack !== 'docker') {
      await withConnection(creds, async (client) => {
        await unlinkSymlinks(client, deployPath, ['Dockerfile'])
        await putFile(client, `${deployPath}/Dockerfile`, stack.dockerfile, { mode: 0o644 })
      })
      stageLog(`Dockerfile written (${stack.dockerfile.length} bytes)`)
    } else {
      stageLog('Using repo-provided Dockerfile (docker stack)')
    }
  })

  await runStage('write_compose', 'Writing docker-compose.yml…', async () => {
    const envVars = withRuntimePort(
      await getProjectEnvVars(projectId),
      containerPort
    )
    const composeYml = generateLegacyCompose({
      projectName: project.slug,
      containerName,
      deployPath,
      containerPort,
      externalPort,
      stack: project.stack,
      envVars,
      cpuCores: project.resourceCpuCores,
      ramMB: project.resourceRamMB,
    })
    await withConnection(creds, async (client) => {
      await unlinkSymlinks(client, deployPath, ['docker-compose.yml'])
      await putFile(client, `${deployPath}/docker-compose.yml`, composeYml, { mode: 0o644 })
      stageLog('docker-compose.yml written')
      await validateComposeOnHost(client, {
        deployPath,
        externalPort,
        allowedContainerName: containerName,
        stageLog,
      })
    })
  })

  await runStage('build_image', 'Building Docker image…', async () => {
    await withConnection(creds, async (client) => {
      const buildGen = execStream(
        client,
        // BUILDX_NO_DEFAULT_ATTESTATIONS: buildx writes an SBOM/provenance
        // attestation manifest by default. Nothing in this platform reads it.
        //
        // The timeout was 600s. A real customer build measured 660s for the
        // image step alone, so this was already past the limit and a slightly
        // larger app would have been killed mid-build with a confusing error.
        `cd ${shellQuote(deployPath)} && ${COMPOSE_ENV}BUILDX_NO_DEFAULT_ATTESTATIONS=1 docker compose ${composeProjectFlag(deployPath)}build --progress=plain 2>&1`,
        { timeoutMs: 1800000 }
      )
      let final: ExecResult | undefined
      while (true) {
        const r = await buildGen.next()
        if (r.done) {
          final = r.value
          break
        }
        req.onStreamChunk?.(r.value)
        stageLog(r.value.data.replace(/\n$/, ''))
      }
      // The exit code used to be ignored, so a failed build went on to start
      // whatever image was left over from the previous deploy.
      if (final && final.exitCode !== 0) {
        throw new Error(`docker build failed (exit ${final.exitCode})`)
      }
    })
  })

  await runStage('start_container', 'Starting container…', async () => {
    await withConnection(creds, async (client) => {
      deployState.containerReplaced = true
      const upGen = execStream(
        client,
        `cd ${shellQuote(deployPath)} && ${BIND_SOURCE_GUARD}${COMPOSE_ENV}docker compose ${composeProjectFlag(deployPath)}up -d 2>&1`,
        { timeoutMs: 120000 }
      )
      let upResult: ExecResult | undefined
      while (true) {
        const r = await upGen.next()
        if (r.done) {
          upResult = r.value
          break
        }
        req.onStreamChunk?.(r.value)
      }
      if (upResult && upResult.exitCode !== 0) {
        throw new Error(`docker compose up failed (exit ${upResult.exitCode})`)
      }
      await exec(client, `docker network connect deployhub ${shellQuote(containerName)} 2>/dev/null || true`, { timeoutMs: 15000 })
      const inspect = await exec(
        client,
        `docker inspect --format '{{.Id}} {{.State.Status}}' ${shellQuote(containerName)}`,
        { timeoutMs: 15000 }
      )
      const [cid, state] = inspect.stdout.trim().split(' ')
      if (!cid || state !== 'running') {
        const logs = await exec(client, `docker logs ${shellQuote(containerName)} --tail 50 2>&1`, { timeoutMs: 15000 })
        throw new Error(`Container did not start (state=${state}). Logs:\n${logs.stdout.slice(0, 1000)}`)
      }
      containerId = cid
      stageLog(`Container running: ${cid.slice(0, 12)}`)
    })
  })

  // The proxy generator only includes projects whose status is 'running', so
  // the container details must be persisted before configuring it (the
  // method pipeline already did this; here a first deploy was left out of
  // the Caddyfile).
  await db.project.update({
    where: { id: projectId },
    data: { status: 'running', containerId, containerName, containerPort, externalPort, deployPath },
  })

  await runStage('configure_proxy', 'Configuring reverse proxy…', async () => {
    const proxy = await configureProjectProxy(project.id, { onLog: stageLog })
    if (!proxy.ok) throw new Error(`Reverse proxy configuration failed: ${proxy.message}`)
  })

  await runStage('configure_ssl', 'Configuring SSL…', async () => {
    if (!project.sslEnabled) {
      stageLog('SSL disabled.')
      return
    }
    const row = await db.project.findUnique({
      where: { id: projectId },
      select: { sslCertStatus: true },
    })
    stageLog(
      row?.sslCertStatus === 'issued'
        ? 'SSL certificate verified.'
        : 'SSL certificate not served yet — status stays "pending" until a TLS check confirms it.'
    )
  })

  await runStage('run_migrations', 'Running migrations…', async () => undefined, {
    skip: true,
    skipReason: 'Legacy stack',
  })

  await runStage('post_install', 'Post-install setup…', async () => undefined, {
    skip: true,
    skipReason: 'Legacy stack',
  })

  // This stage used to only print "Container running" without checking
  // anything.
  await runStage('verify', 'Verifying deployment…', async () => {
    await withConnection(creds, async (client) => {
      const inspect = await exec(
        client,
        `docker inspect --format '{{.State.Status}}' ${shellQuote(containerName)}`,
        { timeoutMs: 10000 }
      )
      const state = inspect.stdout.trim()
      if (state !== 'running') throw new Error(`Container state is ${state}, expected running`)
      await verifyHttpUpstream(client, { externalPort, containerName, containerPort, stageLog })
    })
  })

  await db.project.update({
    where: { id: projectId },
    data: {
      status: 'running',
      containerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      lastDeployedAt: new Date(),
      ...(project.sslEnabled ? {} : { sslCertStatus: 'none', sslCertExpiry: null }),
    },
  })

  const stillActive = await markDeploymentLive(projectId, deploymentId, {
    buildLog: buildLog.join('\n'),
    deployUrl: siteUrl(project),
    duration: Math.round((Date.now() - start) / 1000),
  })
  if (!stillActive) {
    return {
      ok: false,
      projectId,
      deploymentId,
      containerId,
      containerName,
      containerPort,
      externalPort,
      deployPath,
      buildLog: buildLog.join('\n'),
      durationMs: Date.now() - start,
      error: 'This deployment had already been marked abandoned; its result was not recorded as live.',
    }
  }

  return {
    ok: true,
    projectId,
    deploymentId,
    containerId,
    containerName,
    containerPort,
    externalPort,
    deployPath,
    buildLog: buildLog.join('\n'),
    durationMs: Date.now() - start,
  }
}

// ─── Stop / restart / remove container ───────────────────────────────────

export async function stopProject(projectId: string): Promise<{ ok: boolean; message: string }> {
  const project = await db.project.findUnique({ where: { id: projectId }, include: { server: true } })
  if (!project || !project.containerName) {
    return { ok: false, message: 'Project has no running container' }
  }
  if (isServerInDemoMode(project.server)) {
    await db.project.update({ where: { id: projectId }, data: { status: 'stopped' } })
    return { ok: true, message: 'Demo mode: container stopped (simulated)' }
  }
  try {
    const creds = await getServerCredentials(project.serverId!)
    await withConnection(creds, async (client) => {
      const r = await exec(client, `cd ${shellQuote(project.deployPath || '.')} && ${COMPOSE_ENV}docker compose ${composeProjectFlag(project.deployPath)}down 2>&1`, {
        timeoutMs: 60000,
      })
      // exec resolves on a non-zero exit: without this check a failed "down"
      // was reported as stopped and the site dropped from Caddy while its
      // container kept running.
      if (r.exitCode !== 0) throw new Error(`docker compose down failed: ${(r.stdout + r.stderr).trim().slice(-300)}`)
    })
    await db.project.update({ where: { id: projectId }, data: { status: 'stopped' } })
    return { ok: true, message: 'Container stopped' }
  } catch (err) {
    // Returned to the customer: Compose/SSH output loses internal names.
    return {
      ok: false,
      message: scrubInternals(err instanceof Error ? err.message : String(err), project),
    }
  }
}

export async function restartProject(projectId: string): Promise<{ ok: boolean; message: string }> {
  const project = await db.project.findUnique({ where: { id: projectId }, include: { server: true } })
  if (!project || !project.containerName) {
    return { ok: false, message: 'Project has no running container' }
  }
  if (isServerInDemoMode(project.server)) {
    return { ok: true, message: 'Demo mode: container restarted (simulated)' }
  }
  try {
    const creds = await getServerCredentials(project.serverId!)
    await withConnection(creds, async (client) => {
      const r = await exec(client, `cd ${shellQuote(project.deployPath || '.')} && ${COMPOSE_ENV}docker compose ${composeProjectFlag(project.deployPath)}restart 2>&1`, {
        timeoutMs: 60000,
      })
      if (r.exitCode !== 0) throw new Error(`docker compose restart failed: ${(r.stdout + r.stderr).trim().slice(-300)}`)
    })
    return { ok: true, message: 'Container restarted' }
  } catch (err) {
    // Returned to the customer: Compose/SSH output loses internal names.
    return {
      ok: false,
      message: scrubInternals(err instanceof Error ? err.message : String(err), project),
    }
  }
}

/**
 * Push the project's stored environment variables into its running container,
 * without rebuilding the image.
 *
 * Environment variables live in docker-compose.yml, so nothing reaches the
 * container until that file is regenerated and the container recreated. A full
 * redeploy does that — along with a clone, an install and an image build, which
 * for a real application is several minutes of work to change one string. It is
 * also easy to forget entirely: importing a .env and not redeploying leaves the
 * app running without the variables it needs, and the failure looks like "the
 * site broke" rather than "a step is pending".
 *
 * This regenerates the compose file from the project's persisted deployment
 * settings and runs `docker compose up -d`, which recreates the container from
 * the image already built. Seconds, not minutes.
 *
 * NOT a substitute for a redeploy when NEXT_PUBLIC_* values change: those are
 * inlined into the client bundle at build time and need a real rebuild. The
 * caller is told so.
 */
export async function applyEnvironment(
  projectId: string
): Promise<{ ok: boolean; message: string; needsRebuild: string[] }> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { server: true },
  })
  if (!project) return { ok: false, message: 'Project not found', needsRebuild: [] }
  if (!project.serverId || !project.server) {
    return { ok: false, message: 'Project has no server assigned', needsRebuild: [] }
  }
  if (!project.deployPath || !project.containerName) {
    return {
      ok: false,
      message: 'This project has not completed a deployment yet — deploy it first.',
      needsRebuild: [],
    }
  }

  const methodId = (project.deploymentMethod || null) as DeploymentMethodId | null
  const method = methodId ? getDeploymentMethod(methodId) : null
  const settings = parseInstallSettings(project.installSettings)
  const deployPath = project.deployPath
  const containerName = project.containerName
  const containerPort =
    project.containerPort || method?.defaultPort || 3000
  const externalPort = project.externalPort
  if (!externalPort) {
    return {
      ok: false,
      message: 'Project has no published port recorded — redeploy it instead.',
      needsRebuild: [],
    }
  }

  const envVars = withRuntimePort(await getProjectEnvVars(projectId), containerPort)
  // Keep the PHP site's mail password when recreating the container; without
  // it msmtp could no longer authenticate.
  if (methodId === 'php') {
    Object.assign(envVars, siteMailContainerEnv(await getSiteMailRuntime(projectId).catch(() => null)))
  }

  // NEXT_PUBLIC_* are compiled into the browser bundle; recreating the
  // container cannot change them. Report them rather than pretend.
  const needsRebuild = Object.keys(envVars).filter((k) => k.startsWith('NEXT_PUBLIC_'))

  const composeYml = methodId && method
    ? generateMethodCompose(methodId, project, settings, {
        containerName,
        deployPath,
        containerPort,
        externalPort,
        envVars,
      })
    : generateLegacyCompose({
        projectName: project.slug,
        containerName,
        deployPath,
        containerPort,
        externalPort,
        stack: project.stack,
        envVars,
        cpuCores: project.resourceCpuCores,
        ramMB: project.resourceRamMB,
      })

  try {
    const creds: SshCredentials = await getServerCredentials(project.serverId)
    let out = ''
    await withConnection(creds, async (client) => {
      // Respect a project that supplies its own compose file: overwriting it
      // would discard the customer's configuration.
      const theirs = await exec(
        client,
        `test -f ${shellQuote(deployPath + '/docker-compose.yml')} && head -1 ${shellQuote(deployPath + '/docker-compose.yml')} || echo MISSING`,
        { timeoutMs: 15000 }
      )
      const generated = theirs.stdout.includes('Auto-generated by APSAMO Panel')
      if (!generated && !theirs.stdout.includes('MISSING')) {
        throw new Error(
          'This project uses its own docker-compose.yml, so the panel will not rewrite it. Set the variables in that file, or redeploy.'
        )
      }
      await unlinkSymlinks(client, deployPath, ['docker-compose.yml'])
      await putFile(client, `${deployPath}/docker-compose.yml`, composeYml, { mode: 0o644 })
      if (composeYml.includes('apache-tuning.conf')) {
        await writeSiteTuningFiles(client, deployPath, project.resourceRamMB, project.server?.ramGB, undefined, {
          overrides: storedPhpOverrides(settings),
          errorLog: composeYml.includes(PHP_LOG_MOUNT),
        })
      }
      await validateComposeOnHost(client, {
        deployPath,
        externalPort,
        allowedContainerName: containerName,
        stageLog: (m) => console.log(`[apply-env ${projectId.slice(0, 8)}] ${m}`),
      })
      const r = await exec(
        client,
        `cd ${shellQuote(deployPath)} && ${BIND_SOURCE_GUARD}${COMPOSE_ENV}docker compose ${composeProjectFlag(deployPath)}up -d --no-build${methodId === 'wordpress' ? ' --renew-anon-volumes' : ''} 2>&1`,
        { timeoutMs: 180000 }
      )
      out = (r.stdout || r.stderr || '').slice(-1200)
      if (r.exitCode !== 0) throw new Error(out || `docker compose up failed (${r.exitCode})`)
    })
    await db.project.update({
      where: { id: projectId },
      data: { lastDeployedAt: new Date() },
    })
    return {
      ok: true,
      message: 'Environment applied and the container was recreated.',
      needsRebuild,
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      needsRebuild,
    }
  }
}

export async function removeProjectContainer(projectId: string): Promise<{ ok: boolean; message: string }> {
  const project = await db.project.findUnique({ where: { id: projectId }, include: { server: true } })
  if (!project) return { ok: false, message: 'Project not found' }

  // Remove Caddy config first
  await removeProjectProxy(projectId).catch(() => {})

  // The container name is derived, NOT trusted from the row.
  //
  // This used to be gated on `project.containerName`, so a project whose
  // containerName was never persisted (a partially-failed deploy, or one
  // started outside the normal path) skipped teardown entirely — and the
  // function still returned {ok: true, message: 'Container removed'}. The
  // container kept running, holding its host port forever. Three such orphans
  // had accumulated on production, and two of them held the exact ports that
  // later broke a WordPress install with "port is already allocated".
  const containerName = project.containerName || `deployhub-${project.slug}`
  let removalVerified = false

  if (!isServerInDemoMode(project.server) && project.serverId) {
    try {
      const creds = await getServerCredentials(project.serverId)
      await withConnection(creds, async (client) => {
        // Preferred: compose down, which also removes networks and volumes.
        if (project.deployPath) {
          await exec(
            client,
            `cd ${shellQuote(project.deployPath)} && ${COMPOSE_ENV}docker compose ${composeProjectFlag(project.deployPath)}down --rmi local -v 2>&1 || true`,
            { timeoutMs: 60000 }
          )
        }
        // Belt and braces: compose only removes what its file declares, and
        // the deploy path may be gone. Force-remove by name too.
        await exec(client, `docker rm -f ${shellQuote(containerName)} 2>&1 || true`, {
          timeoutMs: 30000,
        })
        // Sibling containers from the same compose project (e.g. the
        // WordPress DB). SECURITY: these used to be found with the
        // unanchored regex `name=^deployhub-<slug>`, so deleting "shop" also
        // force-removed another tenant's "deployhub-shop-online". Select by
        // the compose project label (exact match) and the exact name only.
        const siblingCmd = siblingContainerCleanupCommand(
          containerName,
          composeProjectName(project.deployPath || `/opt/deployhub/projects/${project.slug}`)
        )
        if (siblingCmd) await exec(client, siblingCmd, { timeoutMs: 30000 })
        // Derived, not trusted from the row — the same reasoning as
        // containerName above. deployPath is only written once a deploy gets
        // far enough to persist it, so a project whose very first deploy failed
        // at, say, `git clone` had a directory on disk and NULL in the column.
        // Deleting the project then left the directory behind forever; six such
        // orphans had accumulated on production.
        const dirToRemove =
          project.deployPath || `/opt/deployhub/projects/${project.slug}`
        await exec(client, `rm -rf ${shellQuote(dirToRemove)}`, { timeoutMs: 30000 })
        // Confirm rather than assume — this function previously reported
        // success without checking anything.
        const check = await exec(
          client,
          `docker ps -aq --filter ${shellQuote(exactContainerNameFilter(containerName))} | wc -l`,
          { timeoutMs: 15000 }
        )
        removalVerified = check.stdout.trim() === '0'
      })
    } catch (err) {
      console.error('[vps-deploy] remove container error:', err)
    }
  } else {
    // Demo mode / no server: nothing to tear down.
    removalVerified = true
  }

  await db.project.update({
    where: { id: projectId },
    data: {
      status: 'stopped',
      containerId: null,
      containerName: null,
      containerPort: null,
      externalPort: null,
      deployPath: null,
      sslCertStatus: 'none',
      sslCertExpiry: null,
    },
  })
  if (!removalVerified) console.error(`[removeProjectContainer] ${projectId}: container ${containerName} not confirmed removed — check for an orphan holding its port.`)
  return removalVerified
    ? { ok: true, message: 'Container removed' }
    : {
        ok: false,
        // Customer-facing (delete warnings): no container name here.
        message: "The website was deleted, but removing its container on the server could not be confirmed. The details were logged for our team.",
      }
}

// ─── Container status ────────────────────────────────────────────────────

/**
 * `docker inspect` template for getContainerStatus. Every optional field is
 * guarded: Go templates abort with `map has no entry for key "Health"` on a
 * container without a healthcheck, and `index $conf 0` fails on an exposed
 * port with no host binding. Either error used to make every such site
 * report "Container not found". Output, e.g.:
 *   <id>|/name|running||wordpress:php8.2-apache|80/tcp->30000 |<created>
 */
export const CONTAINER_STATUS_TEMPLATE =
  '{{.Id}}|{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Config.Image}}|' +
  '{{range $p, $conf := .NetworkSettings.Ports}}{{if $conf}}{{$p}}->{{(index $conf 0).HostPort}} {{else}}{{$p}} {{end}}{{end}}|{{.Created}}'

/** Parse one line printed with CONTAINER_STATUS_TEMPLATE; null when it is not one. */
export function parseContainerStatusLine(
  line: string
): (Omit<ContainerStatus, 'state'> & { state: string }) | null {
  const parts = line.trim().split('|')
  if (parts.length < 7 || !parts[0] || !parts[2]) return null
  const [id, name, state, health, image, ports, ...rest] = parts
  return {
    containerId: id,
    name: name.replace(/^\//, ''),
    state,
    status: health && health !== '<no value>' ? `${state} (${health})` : state,
    image,
    ports: ports ? ports.trim().split(' ').filter(Boolean) : [],
    createdAt: rest.join('|'),
  }
}

export async function getContainerStatus(projectId: string): Promise<ContainerStatus | null> {
  const project = await db.project.findUnique({ where: { id: projectId }, include: { server: true } })
  if (!project || !project.containerName) return null
  // Captured before the async closures below: TypeScript drops the
  // non-null narrowing of `project.containerName` inside a callback.
  const containerName: string = project.containerName

  if (isServerInDemoMode(project.server)) {
    return {
      containerId: project.containerId || 'demo',
      name: containerName,
      state: project.status === 'running' ? 'running' : 'exited',
      status: project.status === 'running' ? 'Up (simulated)' : 'Exited (simulated)',
      image: `deployhub/${project.stack}:latest`,
      ports: [`${project.externalPort}->${project.containerPort}`],
      createdAt: project.lastDeployedAt?.toISOString() || new Date().toISOString(),
    }
  }

  try {
    const creds = await getServerCredentials(project.serverId!)
    return await withConnection(creds, async (client) => {
      const r = await exec(
        client,
        `docker inspect --format ${shellQuote(CONTAINER_STATUS_TEMPLATE)} ${shellQuote(containerName)} 2>/dev/null`,
        { timeoutMs: 10000 }
      )
      const parsed = r.exitCode === 0 ? parseContainerStatusLine(r.stdout) : null
      if (!parsed) {
        return {
          containerId: project.containerId || '',
          name: containerName,
          state: 'not_found' as const,
          status: 'Container not found on server',
          image: '',
          ports: [],
          createdAt: '',
        }
      }
      return { ...parsed, state: parsed.state as ContainerStatus['state'] }
    })
  } catch (err) {
    console.error('[vps-deploy] container status error:', err)
    return null
  }
}

// ─── Container logs ──────────────────────────────────────────────────────

export async function getContainerLogs(
  projectId: string,
  opts: { tail?: number; since?: string } = {}
): Promise<string> {
  const project = await db.project.findUnique({ where: { id: projectId }, include: { server: true } })
  if (!project || !project.containerName) return 'No container running'

  if (isServerInDemoMode(project.server)) {
    return generateDemoRuntimeLog(project)
  }

  try {
    const creds = await getServerCredentials(project.serverId!)
    return await withConnection(creds, async (client) => {
      const tail = opts.tail ?? 200
      const sinceFlag = opts.since ? `--since ${shellQuote(opts.since)}` : ''
      const r = await exec(
        client,
        `docker logs ${shellQuote(project.containerName!)} --tail ${tail} ${sinceFlag} 2>&1`,
        { timeoutMs: 30000 }
      )
      return r.stdout || r.stderr
    })
  } catch (err) {
    return `Failed to fetch logs: ${err instanceof Error ? err.message : err}`
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────

/**
 * Choose a free host port for a new container.
 *
 * The HOST is authoritative, not the database. Consulting only `Project.
 * externalPort` handed out a port that Docker had already bound, and the
 * deploy died with "Bind for 0.0.0.0:30000 failed: port is already
 * allocated". Two ways the DB lies:
 *
 *   - a running container whose `externalPort` was never persisted (a
 *     manually started or partially-failed deploy), and
 *   - orphan containers with no Project row at all.
 *
 * Both are invisible to a DB-only query, so the port list is taken from
 * Docker and the kernel as well. If the host can't be reached we fall back to
 * the DB — a deploy that might collide beats refusing to deploy at all — and
 * the caller surfaces Docker's error if it does.
 */
export async function pickExternalPortForServer(serverId: string): Promise<number> {
  return pickExternalPort(serverId)
}

async function pickExternalPort(serverId: string): Promise<number> {
  const used = new Set<number>()

  const projects = await db.project.findMany({
    where: { serverId, externalPort: { not: null } },
    select: { externalPort: true },
  })
  for (const p of projects) used.add(p.externalPort!)

  try {
    const server = await db.server.findUnique({ where: { id: serverId } })
    if (server && !isServerInDemoMode(server)) {
      const creds = await getServerCredentials(serverId)
      await withConnection(creds, async (client) => {
        // Every published container port, including stopped containers (a
        // stopped container still reserves nothing, but a `docker start`
        // would), and every port the kernel currently has bound.
        const [ports, listening] = await Promise.all([
          exec(client, "docker ps -a --format '{{.Ports}}'", { timeoutMs: 15000 }),
          exec(client, 'ss -ltnH 2>/dev/null || netstat -ltn', { timeoutMs: 15000 }),
        ])
        for (const m of ports.stdout.matchAll(/:(\d{4,5})->/g)) {
          used.add(parseInt(m[1], 10))
        }
        for (const m of listening.stdout.matchAll(/[:.](\d{4,5})\s/g)) {
          used.add(parseInt(m[1], 10))
        }
      })
    }
  } catch (err) {
    console.error(
      '[deployer] could not read ports from host, falling back to DB only:',
      err instanceof Error ? err.message : err
    )
  }

  for (let port = 30000; port < 40000; port++) {
    if (!used.has(port)) return port
  }
  // Previously returned a RANDOM port here, which could collide just as
  // easily. Failing loudly is better than a confusing bind error later.
  throw new Error(
    'No free host port available in the 30000-39999 range on this server.'
  )
}

/**
 * Hand the application the port the panel is proxying to.
 *
 * Nearly every runtime takes it from the environment -- `process.env.PORT` in
 * Node, `os.environ["PORT"]` in Python -- and falls back to its own default
 * when it is missing. The panel asked the customer for an App Port, published
 * the container on it and pointed Caddy at it, but never passed it to the app.
 * So an app whose own default differed listened somewhere else and every
 * request came back 502. Reproduced with heroku/node-js-getting-started, which
 * is `process.env.PORT || 5006`: container published on 3000, app on 5006.
 *
 * A PORT the customer set explicitly wins -- they know their app better.
 */
function withRuntimePort(
  envVars: Record<string, string>,
  containerPort: number
): Record<string, string> {
  if (envVars.PORT !== undefined && envVars.PORT !== '') return envVars
  return { ...envVars, PORT: String(containerPort) }
}

async function getProjectEnvVars(projectId: string): Promise<Record<string, string>> {
  const envVars = await db.environmentVariable.findMany({
    where: { projectId },
    select: { key: true, value: true, encrypted: true },
  })
  const { decrypt } = await import('@/lib/encryption')
  const out: Record<string, string> = {}
  for (const v of envVars) {
    try {
      out[v.key] = v.encrypted ? decrypt(v.value) : v.value
    } catch {
      out[v.key] = v.value
    }
  }
  return out
}

function parseInstallSettings(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {}
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return {}
  }
}

function settingsGet<T = string>(settings: Record<string, unknown>, key: string, fallback?: T): T | undefined {
  const v = settings[key]
  if (v === undefined || v === null) return fallback
  return v as T
}

// ─── Dockerfile generation per method ────────────────────────────────────

/**
 * Is a Next.js standalone runtime stage safe for this project?
 *
 * `output: 'standalone'` produces a self-contained server that needs neither
 * node_modules nor the source tree, which takes the runtime image from
 * gigabytes to a couple of hundred megabytes and removes most of the layer
 * export from every deploy.
 *
 * It is only safe when `next start` (or the standalone server directly) is
 * genuinely what runs the app. Declaring standalone output says nothing about
 * that. The project this was written against declares it and then starts with
 * `node scripts/start.js`, a launcher that spawns two worker processes from
 * `scripts/` and `mini-services/` — directories a standalone runner stage does
 * not copy. Shipping that image would have deleted two thirds of the
 * application and left a site that boots and quietly does half its job.
 *
 * So: standalone output AND a start command that is plainly Next's own. Any
 * custom launcher keeps the single-stage image, which is bigger and correct.
 */
function standaloneRuntimeIsSafe(packageJson: string, nextConfig: string): boolean {
  if (!/output\s*:\s*['"`]standalone['"`]/.test(nextConfig)) return false
  let start = ''
  try {
    const pkg = JSON.parse(packageJson) as { scripts?: Record<string, string> }
    start = (pkg.scripts?.start || '').trim()
  } catch {
    return false
  }
  if (!start) return false
  // `next start`, `npx next start`, `node server.js` — and nothing else.
  return /^(npx\s+)?next\s+start(\s|$)/.test(start) || /^node\s+server\.js$/.test(start)
}

function generateMethodDockerfile(
  methodId: DeploymentMethodId,
  project: { name: string; slug: string; runtime?: string | null; runtimeVersion?: string | null; buildCommand?: string | null; startCommand?: string | null; appPort?: number | null; documentRoot?: string | null; framework?: string | null; resourceRamMB?: number | null },
  settings: Record<string, unknown>,
  envVars: Record<string, string> = {},
  standaloneSafe = false,
  siteMail: SiteMailRuntime | null = null
): string {
  // These are interpolated into FROM / COPY / RUN lines below. Unchecked,
  // a newline in any of them appends arbitrary build instructions.
  const phpVersion = safeRuntimeVersion(project.runtimeVersion, '8.2')
  const phpKind: PhpSiteKind = methodId === 'wordpress' ? 'wordpress' : methodId === 'laravel' ? 'laravel' : 'php'
  const phpIni = phpIniBlock(project.resourceRamMB, storedPhpOverrides(settings), phpKind)
  const nodeVersion = safeRuntimeVersion(project.runtimeVersion, '20')
  const pythonVersion = safeRuntimeVersion(project.runtimeVersion, '3.11')
  const documentRoot = safeDocumentRoot(project.documentRoot, '/var/www/html')
  const framework = (settingsGet<string>(settings, 'framework') || project.framework || '') as string
  const packageManager = (settingsGet<string>(settings, 'packageManager') || 'npm') as string

  if (methodId === 'wordpress') {
    return `FROM wordpress:php${phpVersion}-apache
# APSAMO Panel — managed WordPress image
RUN docker-php-ext-install mysqli pdo pdo_mysql && a2enmod rewrite
${phpIni}
EXPOSE 80
CMD ["apache2-foreground"]
`
  }

  if (methodId === 'laravel') {
    return `FROM php:${phpVersion}-fpm-alpine
RUN apk add --no-cache git curl libpng-dev oniguruma-dev libxml2-dev zip unzip nginx \\
    && docker-php-ext-install pdo_mysql mbstring exif pcntl bcmath gd
COPY --from=composer:latest /usr/bin/composer /usr/bin/composer
WORKDIR /var/www/html
COPY . .
RUN composer install --no-dev --optimize-autoloader --no-interaction || true
RUN php artisan config:cache || true
RUN php artisan route:cache || true
${phpIni}
EXPOSE 80
CMD ["php-fpm"]
`
  }

  if (methodId === 'php') {
    return `FROM php:${phpVersion}-apache
RUN docker-php-ext-install mysqli pdo pdo_mysql && a2enmod rewrite
${phpIni}
${apacheTuningDockerfileLine(effectiveSiteRamMB(project.resourceRamMB))}
${msmtpDockerfileBlock(siteMail)}COPY . ${documentRoot}/
RUN chown -R www-data:www-data ${documentRoot}
EXPOSE 80
CMD ["apache2-foreground"]
`
  }

  if (methodId === 'nodejs') {
    const pm = packageManager === 'pnpm' ? 'pnpm' : packageManager === 'yarn' ? 'yarn' : packageManager === 'bun' ? 'bun' : 'npm'
    // devDependencies are BUILD dependencies. next, tsc, tailwind, vite and
    // every postcss plugin live there by convention, and the build runs in
    // this image a few lines below.
    //
    // This was `npm ci --omit=dev || npm install`. With a package-lock.json
    // present `npm ci` succeeds, so the fallback never ran and the image had
    // production dependencies only. A Next.js + Tailwind app then died at
    //
    //     Error: Cannot find module '@tailwindcss/postcss'
    //
    // npm was the odd one out here -- the yarn, pnpm and bun branches all
    // install dev dependencies already, so this also makes them consistent.
    //
    // Deliberately not pruning afterwards: `npm prune --omit=dev` would shrink
    // the runtime image, but plenty of projects list `next` (or their whole
    // server) under devDependencies, and pruning would then break `npm start`.
    // A larger image beats a site that does not run.
    const pmInstall = pm === 'pnpm'
      ? 'RUN npm install -g pnpm && pnpm install --frozen-lockfile || pnpm install'
      : pm === 'yarn'
        ? 'RUN yarn install --frozen-lockfile || yarn install'
        : pm === 'bun'
          ? 'RUN npm install -g bun && bun install'
          // A BuildKit cache mount keeps npm's download cache between builds,
          // so the packages are not re-fetched for every deploy and every new
          // project on this server. --no-audit/--no-fund drop two network
          // round trips that produce nothing but console output; the install
          // log showed "added 1061 packages, and audited 1062 packages in 2m".
          : 'RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --no-audit --no-fund --prefer-offline || npm install --no-audit --no-fund'
    const buildCmd = project.buildCommand || (framework === 'nextjs' ? 'npm run build' : '')
    const startCmd = project.startCommand || (framework === 'nextjs' ? 'npm start' : 'node index.js')
    // .next/cache is Next's incremental compilation cache. Mounting it means
    // a redeploy reuses the previous compile instead of starting cold. The
    // mount is not part of the image, so this also keeps the cache out of the
    // exported layers.
    const buildLine = buildCmd
      ? `RUN --mount=type=cache,target=/app/.next/cache,sharing=locked ${buildCmd}\n`
      : ''
    // Prisma's client is a stub until `prisma generate` writes the real types
    // from schema.prisma. Its postinstall hook would normally do that, but the
    // install above runs before `COPY . .`, so the schema is not in the image
    // yet and nothing regenerates afterwards. Every Prisma project therefore
    // failed type checking with, e.g.
    //
    //     Module '"@prisma/client"' has no exported member 'UserRole'
    //
    // Guarded on the schema existing, so non-Prisma projects are unaffected.
    // This is the fix Prisma's own Docker documentation gives.
    const prismaLine =
      'RUN if [ -f prisma/schema.prisma ] || [ -f schema.prisma ]; then npx prisma generate; fi\n'
    // ARG receives the value from compose; ENV puts it in the environment the
    // build command actually reads. Both are needed.
    const publicArgs = buildTimeEnv(envVars)
      .map(([k]) => `ARG ${k}\nENV ${k}=$${k}\n`)
      .join('')
    const port = project.appPort || 3000
    if (standaloneSafe) {
      // Build stage keeps every dependency and the whole source tree; the
      // runtime stage takes only what Next's standalone output actually needs.
      // `mkdir -p public` so the COPY below cannot fail on a project without
      // one.
      return `FROM node:${nodeVersion}-alpine AS builder
WORKDIR /app
COPY package*.json ./
${pmInstall}
COPY . .
RUN mkdir -p public
${prismaLine}${publicArgs}${buildLine}
FROM node:${nodeVersion}-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=${port}
# Next's standalone bundle already contains the server and the dependencies it
# resolved; static assets and public/ are emitted outside it and must follow.
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
EXPOSE ${port}
CMD ["node", "server.js"]
`
    }
    return `FROM node:${nodeVersion}-alpine
WORKDIR /app
COPY package*.json ./
${pmInstall}
COPY . .
${prismaLine}${publicArgs}${buildLine}EXPOSE ${port}
ENV NODE_ENV=production
CMD ["sh", "-c", "${startCmd}"]
`
  }

  if (methodId === 'python') {
    const frameworkPy = framework || 'flask'
    const startCmd = project.startCommand || (
      frameworkPy === 'fastapi'
        ? 'uvicorn app:app --host 0.0.0.0 --port 8000'
        : frameworkPy === 'django'
          ? 'gunicorn project.wsgi --bind 0.0.0.0:8000'
          : 'gunicorn app:app --bind 0.0.0.0:8000'
    )
    return `FROM python:${pythonVersion}-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE ${project.appPort || 8000}
CMD ["sh", "-c", "${startCmd}"]
`
  }

  if (methodId === 'static') {
    return `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`
  }

  if (methodId === 'docker') {
    // The repo's own Dockerfile is used — we don't write one.
    return `# Using repo-provided Dockerfile (no override)`
  }

  // custom
  const runtime = project.runtime || 'nodejs'
  const startCmd = project.startCommand || 'npm start'
  const buildCmd = project.buildCommand
  if (runtime === 'nodejs') {
    return `FROM node:${nodeVersion}-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
${buildCmd ? `RUN ${buildCmd}\n` : ''}EXPOSE ${project.appPort || 3000}
CMD ["sh", "-c", "${startCmd}"]
`
  }
  if (runtime === 'php') {
    return `FROM php:${phpVersion}-apache
COPY . ${documentRoot}/
EXPOSE 80
CMD ["apache2-foreground"]
`
  }
  if (runtime === 'python') {
    return `FROM python:${pythonVersion}-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE ${project.appPort || 8000}
CMD ["sh", "-c", "${startCmd}"]
`
  }
  if (runtime === 'static') {
    return `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`
  }
  if (runtime === 'go') {
    return `FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY . .
RUN go build -o server ./...
FROM alpine:latest
WORKDIR /app
COPY --from=builder /app/server .
EXPOSE ${project.appPort || 8080}
CMD ["./server"]
`
  }
  if (runtime === 'ruby') {
    return `FROM ruby:3.2-slim
WORKDIR /app
COPY Gemfile Gemfile.lock ./
RUN bundle install
COPY . .
EXPOSE ${project.appPort || 3000}
CMD ["sh", "-c", "${startCmd}"]
`
  }
  if (runtime === 'java') {
    return `FROM maven:3.9-eclipse-temurin-17 AS builder
WORKDIR /app
COPY pom.xml .
RUN mvn dependency:resolve
COPY . .
RUN mvn package -DskipTests
FROM eclipse-temurin:17-jre
WORKDIR /app
COPY --from=builder /app/target/*.jar app.jar
EXPOSE ${project.appPort || 8080}
CMD ["java", "-jar", "app.jar"]
`
  }
  if (runtime === 'bun') {
    return `FROM oven/bun:latest
WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install
COPY . .
EXPOSE ${project.appPort || 3000}
CMD ["sh", "-c", "${startCmd}"]
`
  }
  // Fallback — docker.
  return `# Custom runtime — using repo-provided Dockerfile`
}

// ─── docker-compose.yml generation (new + legacy) ─────────────────────────

/**
 * php.ini directives scaled to the plan's RAM allowance.
 *
 * Only the PHP *version* was ever applied — it picked the base image and
 * nothing else. Every site therefore ran on PHP's stock defaults
 * (memory_limit 128M, upload_max_filesize 2M), so a customer on a 6 GB
 * Enterprise plan got the same 2 MB upload ceiling as one on Starter, and the
 * "PHP settings" row on the comparison table described nothing.
 *
 * memory_limit is a per-request cap, not the container total: giving a request
 * the whole container invites the OOM killer to take the whole site down
 * instead of failing one request. A quarter of container RAM, clamped to a
 * sane 128M–512M, is the usual shape.
 */
function phpIniBlock(
  ramMB?: number | null,
  overrides: Partial<PhpIniValues> = {},
  kind: PhpSiteKind = 'php'
): string {
  // 256M by default, scaled for bigger plans (see php-sizing.ts). The old
  // "a quarter of RAM up to 512M" gave 512M per request on a 2 GB plan,
  // which with Apache's default 150 workers let the site OOM itself.
  // Uploads default to half the request memory; post_max_size follows the
  // upload size. The customer's saved values (Advanced → PHP, validated
  // against the plan in lib/php-settings) replace the defaults. Integers
  // only: these land in a RUN line.
  const values = effectivePhpValues(kind, ramMB, overrides)
  const memoryLimit = values.memoryLimitMB

  // Deliberately a single physical line. Multi-line RUN blocks need shell
  // continuations, and those backslashes are hostile to escape correctly
  // through a TS template literal into a generated Dockerfile.
  const ini = '/usr/local/etc/php/conf.d/zz-apsamo.ini'
  const directives = [
    ...phpIniDirectives(values),
    'expose_php = Off',
    // Errors go to the log (Apache's error log, i.e. the container's
    // stderr, where the PHP error log viewer reads them), never to visitors.
    'display_errors = Off',
    'log_errors = On',
    // ── OPcache ──────────────────────────────────────────────────────
    // The single largest PHP win available and it was simply off: without
    // it every request re-parses and re-compiles every .php file it touches,
    // which on WordPress is hundreds of files per page load.
    //
    // The php:*-apache and wordpress images ship the extension compiled in
    // but disabled, so enabling it costs nothing but this directive.
    'opcache.enable = 1',
    'opcache.enable_cli = 0',
    // Sized to the request budget: the cache is shared across workers, so this
    // is a one-off cost, not per-request.
    `opcache.memory_consumption = ${Math.min(192, Math.max(64, Math.round(memoryLimit / 4)))}`,
    'opcache.interned_strings_buffer = 16',
    // WordPress plus a plugin set comfortably exceeds the 10k default.
    'opcache.max_accelerated_files = 20000',
    // Re-stat files every 60s rather than on every request. Deployments
    // replace the container, so a stale cache cannot outlive a release.
    'opcache.validate_timestamps = 1',
    'opcache.revalidate_freq = 60',
    // Comments are needed at runtime by annotation-driven frameworks
    // (Doctrine, some Laravel packages); stripping them breaks them.
    'opcache.save_comments = 1',
    // ── Realpath cache ───────────────────────────────────────────────
    // PHP stats a lot of paths; the 16k default is small for WordPress trees.
    'realpath_cache_size = 4096K',
    'realpath_cache_ttl = 600',
  ]
  const writes = directives
    .map((d, i) => `echo '${d}' ${i === 0 ? '>' : '>>'} ${ini}`)
    .join(' && ')
  return `RUN ${writes}`
}

/**
 * One Dockerfile line writing the Apache worker sizing into conf-enabled
 * (for the Apache PHP image, which is built rather than mounted).
 */
function apacheTuningDockerfileLine(ramMB: number): string {
  const lines = apacheTuningConf(ramMB)
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
  const target = '/etc/apache2/conf-enabled/zz-apsamo-tuning.conf'
  // printf's format is '%s\n' in the Dockerfile (backslash-n for the shell).
  return `RUN printf '%s\\n' ${lines.map((l) => `'${l}'`).join(' ')} > ${target}`
}

/**
 * Container healthcheck.
 *
 * Measured on the live host: 2 of 28 running containers had one. Docker's
 * `restart: unless-stopped` only reacts to a process that EXITS — it cannot see
 * a container that is still running but wedged (a deadlocked PHP-FPM pool, a
 * database refusing connections, an app stuck on a lost upstream). Those stay
 * "Up" forever and serve errors.
 *
 * Deliberately uses the container's own port over 127.0.0.1 rather than curl:
 * the alpine and php base images do not all ship curl or wget, and a
 * healthcheck that fails because its own tool is missing is worse than none —
 * it marks a healthy container unhealthy and invites a restart loop.
 */
function healthcheckBlock(containerPort: number): string {
  // The old probe was `sh -c '<' /dev/null > /dev/tcp/127.0.0.1/PORT`, with a
  // comment calling it a "bare-Bourne TCP probe: no external binary required".
  // /dev/tcp is not Bourne -- it is a bash feature, and CMD-SHELL runs
  // /bin/sh, which is dash on Debian and busybox ash on Alpine. Neither has
  // it. The probe failed in every image the panel builds:
  //
  //     /bin/sh: 1: cannot create /dev/tcp/127.0.0.1/80: Directory nonexistent
  //
  // So every container sat permanently unhealthy, and restartUnhealthyContainers
  // duly restarted each one every time it had been up 10 minutes. Every
  // customer site was being bounced roughly every 15 minutes, indefinitely.
  //
  // No single tool is present in every image (checked across the live
  // containers: the WordPress image has curl but not wget or nc; nginx:alpine
  // has all three; the MariaDB images have none of them but do have bash).
  // At least one of these always resolves, so try them in order.
  //
  // An open port is the signal, not a 2xx -- `curl` is deliberately used
  // without -f so that a site answering 403 or 500 still counts as up. It is
  // running; marking it unhealthy is what gets it restarted.
  const p = containerPort
  const probe = [
    `nc -z 127.0.0.1 ${p}`,
    `curl -s -o /dev/null http://127.0.0.1:${p}/`,
    `wget -q -O /dev/null http://127.0.0.1:${p}/`,
    `bash -c '</dev/tcp/127.0.0.1/${p}'`,
  ].join(' || ')
  return [
    '    healthcheck:',
    `      test: ["CMD-SHELL", "${probe} || exit 1"]`,
    '      interval: 30s',
    '      timeout: 5s',
    // Generous: a cold PHP or Node boot can exceed a minute on a busy host,
    // and restarting mid-boot would never let it finish.
    '      start_period: 60s',
    '      retries: 3',
  ].join('\n')
}

/**
 * Per-container resource caps.
 *
 * All three live in `deploy.resources.limits`. A sibling `pids_limit` key is
 * not merely redundant -- Compose refuses the entire project with "can't set
 * distinct values on 'pids_limit' and 'deploy.resources.limits.pids'", so a
 * file carrying both never deploys at all.
 *
 * Always emits a block. The process cap is fork-bomb protection and must not
 * depend on whether a plan happens to have its RAM column filled in.
 */
function resourceLimitsBlock(
  cpuCores?: number | null,
  ramMB?: number | null,
  host?: { cpuCores?: number | null; ramGB?: number | null } | null
): string {
  // Clamp to the host. A ceiling above physical RAM is not a ceiling: the
  // container can never reach it, so the kernel OOM-kills something else on
  // the box instead of the site that overran.
  const hostRamMB = host?.ramGB ? host.ramGB * 1024 : null
  if (ramMB && hostRamMB) {
    // At most half the machine for one customer site — the same box runs the
    // panel, the worker, Caddy, Mailcow and the tenant databases.
    ramMB = Math.min(ramMB, Math.floor(hostRamMB / 2))
  }
  if (cpuCores && host?.cpuCores) {
    cpuCores = Math.min(cpuCores, host.cpuCores)
  }

  const lines: string[] = []
  lines.push('    deploy:')
  lines.push('      resources:')
  lines.push('        limits:')
  if (cpuCores) {
    lines.push(`          cpus: '${cpuCores}'`)
  }
  if (ramMB) {
    lines.push(`          memory: ${ramMB}M`)
  }
  lines.push('          pids: 512')
  return lines.join('\n')
}

/**
 * The indented `KEY: "value"` pairs only, with no `environment:` header.
 *
 * Templates that already declare their own environment mapping (WordPress
 * needs one for the DB connection) must append to it. Emitting a second
 * `environment:` key on the same service is a duplicate mapping key, which
 * makes the whole file unparseable.
 */
/**
 * The subset of env vars that must be present while the image is BUILT.
 *
 * Next.js (and Vite, and CRA) inline `NEXT_PUBLIC_*` into the client bundle at
 * build time. Supplying them only to the running container is too late: the
 * bundle already shipped with the literal name where the value should be, so
 * every one of them is undefined in the browser.
 *
 * Deliberately NEXT_PUBLIC_ only. Build args are recorded in the image's
 * history, so anything passed this way is readable by anyone who can pull the
 * image. NEXT_PUBLIC_ is the prefix whose whole meaning is "this ships to the
 * browser anyway"; JWT_SECRET and DATABASE_URL stay runtime-only.
 */
function buildTimeEnv(envVars: Record<string, string>): Array<[string, string]> {
  return Object.entries(envVars).filter(
    ([k]) => isValidEnvKey(k) && k.startsWith('NEXT_PUBLIC_')
  )
}

function envEntries(envVars: Record<string, string>): string {
  return Object.entries(envVars)
    .filter(([k]) => {
      if (isValidEnvKey(k)) return true
      // A row that predates the API-side check, or one written by some future
      // path that forgets it. Dropping the variable breaks one app; emitting it
      // hands the host to whoever named it. See lib/safe-values.
      console.error(
        `[deployer] refusing to emit environment variable with unsafe name: ${JSON.stringify(k)}`
      )
      return false
    })
    .map(([k, v]) => `      ${k}: ${composeLiteral(v)}`)
    .join('\n')
}

/**
 * A value compose must take literally. Compose interpolates `$VAR` / `${VAR}`
 * inside compose files from the shell environment and the project's .env, so
 * an environment value of `${ENCRYPTION_KEY}` was replaced with the panel's
 * own secret on localhost servers (and `pa$word` silently lost `$word`).
 * `$$` is compose's escape for a literal `$`.
 */
function composeLiteral(v: string): string {
  return yamlQuoted(v.replace(/\$/g, '$$$$'))
}

function envBlock(envVars: Record<string, string>): string {
  const entries = envEntries(envVars)
  if (!entries) return ''
  return `    environment:\n${entries}`
}

function generateMethodCompose(
  methodId: DeploymentMethodId,
  project: {
    slug: string
    /** PHP version (WordPress image tag; validated by wordpressImage). */
    runtimeVersion?: string | null
    resourceCpuCores?: number | null
    resourceRamMB?: number | null
    databaseHost?: string | null
    databaseName?: string | null
    databaseUser?: string | null
    databasePassword?: string | null
    /** Capacity of the machine this lands on — limits are clamped to it. */
    server?: { cpuCores?: number | null; ramGB?: number | null } | null
  },
  settings: Record<string, unknown>,
  opts: {
    containerName: string
    deployPath: string
    containerPort: number
    externalPort: number
    envVars: Record<string, string>
  }
): string {
  const limits = resourceLimitsBlock(
    project.resourceCpuCores,
    project.resourceRamMB,
    project.server
  )
  const health = healthcheckBlock(opts.containerPort)
  const env = envBlock(opts.envVars)
  // `build: .` is the short form and takes no args, so expand it when there is
  // something to pass.
  const buildArgs = buildTimeEnv(opts.envVars)
  const buildBlock = buildArgs.length
    ? `build:\n      context: .\n      args:\n` +
      buildArgs.map(([k, v]) => `        ${k}: ${composeLiteral(v)}`).join('\n')
    : 'build: .'

  // For WordPress — wire up the DB container as a service.
  if (methodId === 'wordpress') {
    const dbHost = project.databaseHost || `${opts.containerName}-db`
    return `# Auto-generated by APSAMO Panel — WordPress
services:
  wordpress:
    image: ${wordpressImage(project.runtimeVersion)}
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:80"
    environment:
      WORDPRESS_DB_HOST: ${dbHost}:3306
      WORDPRESS_DB_USER: ${project.databaseUser || 'wp'}
      WORDPRESS_DB_NAME: ${project.databaseName || 'wp'}
      # No WORDPRESS_DB_PASSWORD here on purpose. The real credential is in
      # the managed site/wp-config.php, which is what WordPress reads.
${envEntries(opts.envVars) ? envEntries(opts.envVars) + '\n' : ''}    volumes:
      # The WHOLE site lives on disk in ./site (core, wp-content, config), so
      # the file manager, SFTP and backups see every file. The image copies
      # WordPress core in on first start without touching existing content.
      - ./site:/var/www/html
      # Sized to this site's memory and rewritten on every deploy (see
      # writeSiteTuningFiles): PHP limits and Apache worker counts.
      - ./php.ini:/usr/local/etc/php/conf.d/zz-apsamo.ini:ro
      - ./apache-tuning.conf:/etc/apache2/conf-enabled/zz-apsamo-tuning.conf:ro
      # PHP's error log (outside the site folder, so never served).
      - ${PHP_LOG_MOUNT}
${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

networks:
  deployhub:
    external: true
`
  }

  // For Laravel — single PHP-FPM container; DB is separate.
  if (methodId === 'laravel') {
    return `# Auto-generated by APSAMO Panel — Laravel
services:
  app:
    ${buildBlock}
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:${opts.containerPort}"
${env ? env + '\n' : ''}${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

networks:
  deployhub:
    external: true
`
  }

  // Generic — single service built from the repo.
  return `# Auto-generated by APSAMO Panel
services:
  app:
    ${buildBlock}
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:${opts.containerPort}"
${env ? env + '\n' : ''}${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

networks:
  deployhub:
    external: true
`
}

function generateLegacyCompose(opts: {
  projectName: string
  containerName: string
  deployPath: string
  containerPort: number
  externalPort: number
  stack: string
  envVars: Record<string, string>
  cpuCores?: number | null
  ramMB?: number | null
}): string {
  const env = envBlock(opts.envVars)
  const limits = resourceLimitsBlock(opts.cpuCores, opts.ramMB)
  const health = healthcheckBlock(opts.containerPort)

  if (opts.stack === 'wordpress') {
    return `# Auto-generated by APSAMO Panel
services:
  wordpress:
    image: wordpress:php8.2-apache
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:80"
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_USER: wp
      WORDPRESS_DB_PASSWORD: wpdbpass_${randomHex(8)}
      WORDPRESS_DB_NAME: wp
${env ? env + '\n' : ''}    volumes:
      - ./site:/var/www/html
    depends_on:
      - db
${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MYSQL_DATABASE: wp
      MYSQL_USER: wp
      MYSQL_PASSWORD: wpdbpass
      MYSQL_ROOT_PASSWORD: rootpass_${randomHex(8)}
    volumes:
      - ./db-data:/var/lib/mysql
    networks:
      - default

networks:
  deployhub:
    external: true
`
  }

  if (opts.stack === 'docker') {
    return `# Auto-generated by APSAMO Panel (custom Dockerfile)
services:
  app:
    build: .
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:${opts.containerPort}"
${env ? env + '\n' : ''}${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

networks:
  deployhub:
    external: true
`
  }

  return `# Auto-generated by APSAMO Panel
services:
  app:
    build: .
    container_name: ${opts.containerName}
    restart: unless-stopped
    ports:
      - "127.0.0.1:${opts.externalPort}:${opts.containerPort}"
${env ? env + '\n' : ''}${limits ? limits + '\n' : ''}${health ? health + '\n' : ''}    networks:
      - default
      - deployhub

networks:
  deployhub:
    external: true
`
}

// ─── Placeholder app generation ──────────────────────────────────────────

function generatePlaceholderApp(methodId: DeploymentMethodId | string, projectName: string): Record<string, string> {
  if (methodId === 'wordpress') {
    // Minimal wp-config.php that lets the WP image boot.
    return {
      'wp-config-docker.php': `<?php
// APSAMO Panel — minimal WordPress config (managed)
// Trust X-Forwarded-Proto from the Caddy proxy (prevents mixed-content).
if (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https') {
    $_SERVER['HTTPS'] = 'on';
    $_SERVER['SERVER_PORT'] = 443;
}
define('DB_NAME',     'wp');
define('DB_USER',     'wp');
define('DB_PASSWORD', 'changeme');
define('DB_HOST',     'db');
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
${renderWpSalts()}
$table_prefix = 'wp_';
define('WP_DEBUG', false);
if (!defined('ABSPATH')) define('ABSPATH', dirname(__FILE__) . '/');
require_once ABSPATH . 'wp-settings.php';
`,
    }
  }
  if (methodId === 'laravel') {
    return {
      'README.md': `# ${projectName}\n\nLaravel project bootstrapped by APSAMO Panel.\nRun \`composer create-project laravel/laravel .\` to scaffold.\n`,
    }
  }
  if (methodId === 'nodejs' || methodId === 'custom') {
    return {
      'package.json': JSON.stringify(
        {
          name: projectName.toLowerCase().replace(/\s+/g, '-'),
          version: '1.0.0',
          scripts: { start: 'node server.js' },
          dependencies: { express: '^4.19.2' },
        },
        null,
        2
      ),
      'server.js': `const express = require('express')
const app = express()
const PORT = process.env.PORT || 3000

app.get('/', (req, res) => {
  res.json({
    app: ${JSON.stringify(projectName)},
    deployed_by: 'APSAMO Panel',
    time: new Date().toISOString()
  })
})

app.get('/health', (req, res) => res.json({ status: 'ok' }))

app.listen(PORT, () => console.log('Listening on port ' + PORT))
`,
    }
  }
  if (methodId === 'php') {
    return {
      'index.php': `<?php
header('Content-Type: application/json');
echo json_encode([
  'app' => ${JSON.stringify(projectName)},
  'stack' => 'php',
  'deployed_by' => 'APSAMO Panel',
  'time' => date('c'),
  'php_version' => PHP_VERSION
]);
`,
    }
  }
  if (methodId === 'python') {
    return {
      'requirements.txt': 'flask==3.0.0\ngunicorn==21.2.0\n',
      'app.py': `from flask import Flask, jsonify
from datetime import datetime

app = Flask(__name__)

@app.route('/')
def index():
    return jsonify({
        'app': ${JSON.stringify(projectName)},
        'stack': 'python',
        'deployed_by': 'APSAMO Panel',
        'time': datetime.now().isoformat()
    })

@app.route('/health')
def health():
    return jsonify({'status': 'ok'})

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=8000)
`,
    }
  }
  if (methodId === 'static') {
    return {
      'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${projectName}</title>
</head>
<body>
  <h1>${projectName}</h1>
  <p>Deployed by APSAMO Panel.</p>
</body>
</html>
`,
    }
  }
  if (methodId === 'docker') {
    return {
      'Dockerfile': `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`,
      'index.html': `<h1>${projectName}</h1>`,
    }
  }
  return {
    'README.md': `# ${projectName}\n\nDeployed via APSAMO Panel (method: ${methodId}).\n`,
  }
}

// ─── Demo-mode log generators ────────────────────────────────────────────

function generateDemoBuildLog(
  project: { name: string; slug: string; stack: string; subdomain: string; customDomain: string | null; deploymentMethod?: string | null },
  stackName: string,
  containerName: string,
  containerPort: number,
  externalPort: number
): string {
  const url = siteUrl(project)?.replace(/^https:\/\//, '') || null
  const method = project.deploymentMethod || project.stack
  return `APSAMO Panel deployment log
==========================
Project: ${project.name}
Method:  ${method} (${stackName})
Target:  ${url ?? 'no domain connected (not routed)'}

[1/13] Planning deployment…                                       OK
[2/13] Creating the site folder…                                  OK
[3/13] Downloading source…                                        OK
[4/13] Provisioning database…                                     ${method === 'wordpress' || method === 'laravel' ? 'OK (MariaDB container)' : 'skipped'}
[5/13] Writing Dockerfile…                                        OK
[6/13] Writing docker-compose.yml…                                OK
[7/13] docker compose build --progress=plain
 => [internal] load build definition from Dockerfile              0.1s
 => [internal] load metadata for docker.io/library/${method === 'php' || method === 'wordpress' || method === 'laravel' ? 'php:8.2-apache' : method === 'python' ? 'python:3.11-slim' : method === 'static' ? 'nginx:alpine' : 'node:20-alpine'}  1.2s
 => [1/3] FROM docker.io/library/${method}                        3.4s
 => [2/3] COPY . /app                                              0.2s
 => [3/3] WORKDIR /app                                             0.0s
 => exporting to image                                             0.4s
[7/13] Build complete in 5.4s
[8/13] docker compose up -d
[8/13] Container started
[9/13] Connecting to the platform network…                       OK
[10/13] Configuring Caddy reverse proxy…                          OK
[11/13] SSL auto-provisioned via Let's Encrypt (Caddy ACME)       OK
[12/13] Post-install setup…                                       ${method === 'wordpress' ? 'WordPress core installed' : method === 'laravel' ? 'migrations + config cache' : 'skipped'}
[13/13] Verifying deployment…                                     OK — container is running

${url ? `✓ Deployment live at https://${url}` : '✓ Deployment running — connect a domain to put it online'}
Total time: 8.3s (simulated)
`
}

function generateDemoRuntimeLog(project: {
  name: string
  stack: string
  subdomain: string
  customDomain: string | null
}): string {
  const url = siteUrl(project)
  const ts = new Date().toISOString()
  if (project.stack === 'nodejs') {
    return `[${ts}] Listening on port 3000
[${ts}] GET / 200 4ms - "app":"${project.name}"
[${ts}] GET /health 200 1ms
[${ts}] Container healthy — responding to requests`
  }
  if (project.stack === 'php') {
    return `[${ts}] [apache] AH00558: apache2: Could not reliably determine the server's fully qualified domain name
[${ts}] [apache] Resuming normal operations
[${ts}] GET / 200 6ms
[${ts}] PHP 8.2.0 — ${project.name} running`
  }
  return `[${ts}] Container running — ${project.name}
[${ts}] ${url ? `Serving on ${url}` : 'Running (no domain connected)'}
[${ts}] No errors in the last 5 minutes`
}

function generateFakeContainerId(): string {
  return Array.from({ length: 64 }, () =>
    '0123456789abcdef'[Math.floor(Math.random() * 16)]
  ).join('')
}

function randomHex(len: number): string {
  return Array.from({ length: len }, () =>
    '0123456789abcdef'[Math.floor(Math.random() * 16)]
  ).join('')
}

function shellQuote(s: string): string {
  if (s === '') return "''"
  if (/^[A-Za-z0-9_\-=/.,:@+]+$/.test(s)) return s
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// Re-export stack definitions for convenience
export { STACK_DEFINITIONS, getStackDefinition }
export type { ExecResult, StreamChunk }

/**
 * Generators exposed to unit tests only (tests/unit/php-settings.test.ts):
 * the compose file and Dockerfile lines the customer's PHP settings end up in.
 * Not part of the module's API.
 */
export const __deployerTestHooks = {
  generateMethodCompose,
  generateMethodDockerfile,
  phpIniBlock,
  PHP_LOG_MOUNT,
  PHP_LOG_DIR_SCRIPT,
}
