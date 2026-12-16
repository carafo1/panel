/**
 * Rollback of Git-deployed sites: eligibility, the auto-deploy pin and the
 * commit override in the deployer's source command (lib/deploy-rollback.ts,
 * lib/vps/deployer.ts). The API is covered by tests/scenarios/deploy-rollback.test.ts.
 */
import { describe, it, expect } from 'bun:test'
import {
  readRollbackPin,
  rollbackEligibility,
  rollbackPinNote,
  withoutRollbackPin,
  withRollbackPin,
  type RollbackPin,
} from '@/lib/deploy-rollback'
import {
  buildGitSourceCommand,
  COMMIT_NOT_FOUND_MARK,
  commitNotFoundMessage,
  isSafeCommitSha,
  withGitCredentials,
} from '@/lib/vps/deployer'
import { canRollBackTo, triggerLabel, triggerShort } from '@/lib/site-type'

const SHA = 'a'.repeat(40)
const gitSite = {
  deploymentMethod: 'nodejs',
  deploymentSource: 'git',
  sourceProvider: 'github',
  repoUrl: 'https://github.com/acme/app.git',
  status: 'running',
  serverId: 'srv',
}
const replaced = { status: 'superseded', commit: SHA }

describe('rollback eligibility', () => {
  it('allows a replaced deployment with a commit on a running Git site', () => {
    expect(rollbackEligibility({ project: gitSite, target: replaced })).toEqual({ ok: true })
    expect(rollbackEligibility({ project: { ...gitSite, status: 'error' }, target: replaced }).ok).toBe(true)
  })

  it('refuses WordPress / managed sites, even with a repository', () => {
    const r = rollbackEligibility({ project: { ...gitSite, deploymentMethod: 'wordpress', stack: 'wordpress' }, target: replaced })
    expect(r).toMatchObject({ ok: false, status: 409, code: 'rollback_managed_site' })
    expect(!r.ok && r.error).toContain('restore a backup')
  })

  it('refuses sites not deployed from Git', () => {
    for (const p of [
      { ...gitSite, deploymentSource: 'zip' },
      { ...gitSite, repoUrl: null },
      { ...gitSite, deploymentSource: 'template' },
    ]) {
      expect(rollbackEligibility({ project: p, target: replaced })).toMatchObject({ ok: false, code: 'rollback_not_git' })
    }
  })

  it('refuses a suspended site (402), one being deleted and one without a server', () => {
    expect(rollbackEligibility({ project: { ...gitSite, status: 'suspended' }, target: replaced })).toMatchObject({ status: 402, code: 'site_suspended' })
    expect(rollbackEligibility({ project: { ...gitSite, status: 'deleting' }, target: replaced })).toMatchObject({ status: 409, code: 'site_not_deployable' })
    expect(rollbackEligibility({ project: { ...gitSite, serverId: null }, target: replaced })).toMatchObject({ code: 'NO_SERVER' })
  })

  it('refuses the live deployment, one without a commit and one that never succeeded', () => {
    expect(rollbackEligibility({ project: gitSite, target: { status: 'live', commit: SHA } })).toMatchObject({ code: 'rollback_already_live' })
    expect(rollbackEligibility({ project: gitSite, target: { status: 'superseded', commit: null } })).toMatchObject({ code: 'rollback_no_commit' })
    expect(rollbackEligibility({ project: gitSite, target: { status: 'superseded', commit: 'auto-1734567890' } })).toMatchObject({ code: 'rollback_no_commit' })
    expect(rollbackEligibility({ project: gitSite, target: { status: 'failed', commit: SHA } })).toMatchObject({ code: 'rollback_not_replaced' })
    expect(canRollBackTo({ status: 'failed', commit: SHA })).toBe(false)
  })
})

describe('auto-deploy pin', () => {
  const pin: RollbackPin = { commit: SHA, deploymentId: 'd2', targetDeploymentId: 'd1', at: '2026-12-16T10:00:00.000Z', autoDeployWasOn: true }

  it('is stored next to the other install settings, which are kept', () => {
    const raw = withRollbackPin(JSON.stringify({ gitTokenEnc: 'enc', uploadId: 'u' }), pin)
    expect(JSON.parse(raw)).toMatchObject({ gitTokenEnc: 'enc', uploadId: 'u' })
    expect(readRollbackPin(raw)).toEqual(pin)
    const cleared = withoutRollbackPin(raw)
    expect(JSON.parse(cleared)).toEqual({ gitTokenEnc: 'enc', uploadId: 'u' })
    expect(readRollbackPin(cleared)).toBeNull()
  })

  it('reads nothing from empty, broken or foreign settings', () => {
    expect(readRollbackPin(null)).toBeNull()
    expect(readRollbackPin('not json')).toBeNull()
    expect(readRollbackPin('[1,2]')).toBeNull()
    expect(readRollbackPin(JSON.stringify({ rollbackPin: { commit: 5 } }))).toBeNull()
    expect(withRollbackPin('not json', pin)).toBe(JSON.stringify({ rollbackPin: pin }))
  })

  it('explains itself and how to resume', () => {
    const note = rollbackPinNote(pin)
    expect(note).toContain('aaaaaaa')
    expect(note).toContain('Auto-deploy is paused')
    expect(note).toContain('Turn auto-deploy back on')
  })
})

describe('commit override in the deployer', () => {
  const base = { deployPath: '/opt/deployhub/projects/app', branch: 'main', cloneUrl: 'https://github.com/acme/app.git', gitPrefix: 'GIT_TERMINAL_PROMPT=0 git ' }

  it('without a commit: the branch head, exactly as before', () => {
    const cmd = buildGitSourceCommand(base)
    expect(cmd).toContain('git fetch --all && GIT_TERMINAL_PROMPT=0 git checkout main && GIT_TERMINAL_PROMPT=0 git reset --hard origin/main')
    expect(cmd).toContain('git clone --branch main -- https://github.com/acme/app.git /opt/deployhub/projects/app')
    expect(cmd).not.toContain('--detach')
  })

  it('with a commit: fetch or clone, check the commit exists, then check it out detached', () => {
    const cmd = buildGitSourceCommand({ ...base, commit: SHA.toUpperCase() })
    expect(cmd).toContain('git fetch --all;')
    expect(cmd).toContain(`git clone --branch main -- https://github.com/acme/app.git /opt/deployhub/projects/app && cd /opt/deployhub/projects/app`)
    expect(cmd).toContain(`git cat-file -e '${SHA}^{commit}'`)
    expect(cmd).toContain(`echo ${COMMIT_NOT_FOUND_MARK} >&2; exit 3`)
    expect(cmd.endsWith(`git -c advice.detachedHead=false checkout --force --detach ${SHA}`)).toBe(true)
    // Never the branch head on a rollback.
    expect(cmd).not.toContain('reset --hard origin/')
  })

  it('refuses anything but a hex commit id', () => {
    for (const bad of ['main', 'HEAD~1', `${SHA}; rm -rf /`, 'abc', '--upload-pack=x']) {
      expect(isSafeCommitSha(bad)).toBe(false)
      expect(() => buildGitSourceCommand({ ...base, commit: bad })).toThrow()
    }
    expect(isSafeCommitSha('abc1234')).toBe(true)
    expect(isSafeCommitSha(SHA)).toBe(true)
  })

  it('explains a commit that is gone from the repository', () => {
    expect(commitNotFoundMessage(SHA)).toContain('Commit aaaaaaa is no longer in the repository')
  })

  it('runs `git` itself when there is no token (the prefix used to be only the variable)', async () => {
    const creds = await withGitCredentials({} as never, 'https://github.com/acme/app.git', null)
    expect(creds.prefix).toBe('GIT_TERMINAL_PROMPT=0 git ')
    expect(`${creds.prefix}ls-remote x`).toBe('GIT_TERMINAL_PROMPT=0 git ls-remote x')
  })
})

describe('rollback runs in history', () => {
  it('are labelled as rollbacks', () => {
    expect(triggerShort('rollback')).toBe('Rollback')
    expect(triggerLabel('rollback')).toBe('Rolled back to an earlier deployment')
  })
})
