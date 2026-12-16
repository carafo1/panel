/**
 * Auto-update: redeploy a project when its git branch moves.
 *
 * Deliberately polling rather than a GitHub webhook. A webhook needs the
 * customer to register it on every repository and needs this panel reachable
 * from GitHub; polling needs neither, works with the access token the customer
 * already gave the wizard, and works the same for GitLab, Bitbucket and any
 * plain git host.
 *
 * `git ls-remote` asks the remote for one ref and transfers no objects, so a
 * check costs about as much as a DNS lookup plus a TLS handshake. Nothing is
 * cloned unless the SHA actually changed.
 */
import { db } from './db'
import { decrypt } from './encryption'
import { getServerCredentials } from './vps/provisioner'
import { withConnection, exec, shellQuote, type SshCredentials } from './vps/ssh'
import { deployProject, withGitCredentials } from './vps/deployer'
import { claimDeploySlot } from './deploy-guard'
import { readRollbackPin } from './deploy-rollback'

export interface AutoDeployResult {
  checked: number
  triggered: Array<{ project: string; from: string; to: string }>
  upToDate: number
  skipped: Array<{ project: string; reason: string }>
  errors: Array<{ project: string; error: string }>
}

/**
 * Remove a secret from text, everywhere it appears.
 *
 * `String.replace(string, …)` substitutes only the FIRST occurrence, and the
 * previous code fell back to `.replace(' ', '***')` when the token was null —
 * which mangled a space and redacted nothing at all.
 */
function redactSecret(text: string, secret: string | null): string {
  if (!secret) return text
  return text.split(secret).join('***')
}

function parseSettings(json: string | null): Record<string, unknown> {
  if (!json) return {}
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * Check every auto-deploy project once and redeploy the ones whose branch head
 * has moved.
 */
export async function autoDeploySweep(
  opts: { onLog?: (m: string) => void } = {}
): Promise<AutoDeployResult> {
  const log = (m: string) => opts.onLog?.(m)
  const out: AutoDeployResult = {
    checked: 0,
    triggered: [],
    upToDate: 0,
    skipped: [],
    errors: [],
  }

  const projects = await db.project.findMany({
    where: {
      autoDeploy: true,
      deploymentSource: 'git',
      repoUrl: { not: null },
      serverId: { not: null },
    },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      repoUrl: true,
      sourceBranch: true,
      sourceProvider: true,
      sourceCommit: true,
      serverId: true,
      installSettings: true,
      userId: true,
    },
  })

  for (const p of projects) {
    out.checked++

    // Never deployed successfully from git yet, so there is no "current" commit
    // to compare against. Redeploying on that basis would fire on every sweep.
    if (!p.sourceCommit) {
      out.skipped.push({ project: p.slug, reason: 'no recorded commit yet' })
      continue
    }
    // Rolled back on purpose: the branch head must not replace it. Turning
    // auto-deploy back on clears the pin (lib/deploy-rollback); this is the
    // belt-and-braces check in case the flag was set some other way.
    if (readRollbackPin(p.installSettings)) {
      out.skipped.push({ project: p.slug, reason: 'rolled back; auto-deploy paused until it is turned on again' })
      continue
    }
    // Mid-deploy, or being deleted — leave it alone.
    if (!['running', 'stopped', 'error'].includes(p.status)) {
      out.skipped.push({ project: p.slug, reason: `status is ${p.status}` })
      continue
    }

    const branch = p.sourceBranch || 'main'
    // Declared out here so the catch below can redact with it. That catch is
    // where the token was published before, so it must be able to see it.
    let token: string | null = null
    try {
      const settings = parseSettings(p.installSettings)
      const tokenEnc = settings.gitTokenEnc
      if (typeof tokenEnc === 'string' && tokenEnc) {
        try {
          token = decrypt(tokenEnc)
        } catch {
          token = null
        }
      }
      const creds: SshCredentials = await getServerCredentials(p.serverId!)
      const remote = await withConnection(creds, async (client) => {
        // Clean URL + credential file: nothing in this command can carry the
        // token into a log, an error message or `ps`.
        const g = await withGitCredentials(client, p.repoUrl!, token)
        try {
          // 45s was not enough — GitHub occasionally took longer, and the
          // timeout surfaced as a sweep error every few runs.
          return await exec(
            client,
            `${g.prefix}ls-remote ${shellQuote(p.repoUrl!)} ${shellQuote(
              'refs/heads/' + branch
            )} 2>&1`,
            { timeoutMs: 120000 }
          )
        } finally {
          await g.cleanup()
        }
      })

      if (remote.exitCode !== 0) {
        // Belt and braces. The command no longer carries the token, but git's
        // own output can still echo a remote it was given.
        const msg = redactSecret(
          remote.stdout || remote.stderr || 'git ls-remote failed',
          token
        )
          .trim()
          .slice(0, 300)
        out.errors.push({ project: p.slug, error: msg })
        continue
      }

      const head = (remote.stdout || '').trim().split(/\s+/)[0] || ''
      if (!/^[0-9a-f]{40}$/i.test(head)) {
        out.skipped.push({
          project: p.slug,
          reason: `branch "${branch}" not found on the remote`,
        })
        continue
      }

      if (head === p.sourceCommit) {
        out.upToDate++
        continue
      }

      const claim = await claimDeploySlot({
        projectId: p.id,
        userId: p.userId,
        branch,
        commit: head,
        triggeredBy: 'auto',
        buildLog:
          `🔄 Auto-update: ${branch} moved\n` +
          `   ${p.sourceCommit.slice(0, 12)} → ${head.slice(0, 12)}\n\n` +
          `Connecting to the server…`,
      })
      if (!claim.ok) {
        out.skipped.push({
          project: p.slug,
          reason: 'a deployment is already running',
        })
        continue
      }

      log(`[auto-deploy] ${p.slug}: ${p.sourceCommit.slice(0, 8)} → ${head.slice(0, 8)}`)
      out.triggered.push({
        project: p.slug,
        from: p.sourceCommit.slice(0, 8),
        to: head.slice(0, 8),
      })

      void deployProject({
        projectId: p.id,
        deploymentId: claim.deploymentId,
        onLog: (m) => console.log(`[auto-deploy ${p.slug}] ${m}`),
      }).catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[auto-deploy ${p.slug}] failed:`, msg)
        await db.deployment
          .update({
            where: { id: claim.deploymentId },
            data: { status: 'failed', buildLog: `❌ Auto-update failed: ${msg}`, duration: 0 },
          })
          .catch(() => {})
        await db.project
          .update({ where: { id: p.id }, data: { status: 'error' } })
          .catch(() => {})
      })
    } catch (err) {
      // Backstop. With the credential file there should be no secret left to
      // find, but this catch is exactly where the token was published before:
      // a thrown exec timeout carries the whole command, and only the
      // command's OUTPUT had ever been redacted.
      out.errors.push({
        project: p.slug,
        error: redactSecret(
          err instanceof Error ? err.message : String(err),
          token
        ).slice(0, 300),
      })
    }
  }

  return out
}
