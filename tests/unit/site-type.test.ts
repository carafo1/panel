/**
 * A managed WordPress site is installed, then has its settings re-applied;
 * a coded app (or a Git-sourced site) is deployed. Every page words a run
 * from lib/site-type, so these rules are the single source of truth.
 */
import { describe, it, expect } from 'bun:test'
import {
  hasCompletedRun,
  isGitSourced,
  managedAppName,
  runPurpose,
  runTitle,
  shortCommit,
  siteTypeLabel,
  siteWords,
  triggerLabel,
  triggerShort,
  usesDeployPipeline,
} from '../../src/lib/site-type'
import { describeSiteStatus, lastDeployLine } from '../../src/components/hosting/site/site-status'
import { advancedSectionsFor, defaultAdvanced, resolveHash } from '../../src/components/hosting/site/site-areas'
import { deploymentEmailWords } from '../../src/lib/email'

const WP = { framework: 'wordpress', stack: 'wordpress', deploymentMethod: 'wordpress', deploymentSource: 'manual' }
const WP_IMPORTED = { framework: 'wordpress', stack: 'wordpress', deploymentMethod: null, deploymentSource: 'imported' }
const WP_GIT = { ...WP, deploymentSource: 'git', sourceProvider: 'github', repoUrl: 'https://github.com/acme/wp.git' }
const NODE_GIT = { framework: 'nextjs', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'git', repoUrl: 'https://github.com/acme/app.git' }
const NODE_ZIP = { framework: 'express', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'zip' }
const STATIC = { framework: 'static', stack: 'static', deploymentMethod: 'static', deploymentSource: 'manual' }

describe('site type', () => {
  it('recognises WordPress from any of method, stack or framework', () => {
    expect(managedAppName(WP)).toBe('WordPress')
    expect(managedAppName({ framework: 'wordpress' })).toBe('WordPress')
    expect(managedAppName({ stack: 'wordpress' })).toBe('WordPress')
    expect(managedAppName(NODE_GIT)).toBeNull()
    expect(managedAppName(null)).toBeNull()
  })

  it('Git-sourced means a repository drives the files', () => {
    expect(isGitSourced(NODE_GIT)).toBe(true)
    expect(isGitSourced(WP_GIT)).toBe(true)
    // An older row with a repository and no recorded source.
    expect(isGitSourced({ repoUrl: 'https://github.com/a/b.git' })).toBe(true)
    expect(isGitSourced(NODE_ZIP)).toBe(false)
    expect(isGitSourced({ ...NODE_ZIP, repoUrl: 'https://github.com/a/b.git', sourceProvider: 'github' })).toBe(false)
    expect(isGitSourced(WP)).toBe(false)
  })

  it('only a managed site that is not Git-sourced leaves the deploy pipeline', () => {
    expect(usesDeployPipeline(WP)).toBe(false)
    expect(usesDeployPipeline(WP_IMPORTED)).toBe(false)
    expect(usesDeployPipeline(WP_GIT)).toBe(true)
    expect(usesDeployPipeline(NODE_GIT)).toBe(true)
    expect(usesDeployPipeline(NODE_ZIP)).toBe(true)
    expect(usesDeployPipeline(STATIC)).toBe(true)
  })

  it('a WordPress run is an install first, then a settings change', () => {
    expect(runPurpose(WP, true)).toBe('install')
    expect(runPurpose(WP, false)).toBe('apply')
    expect(runPurpose(NODE_GIT, true)).toBe('deploy')
    expect(runPurpose(WP_GIT, true)).toBe('deploy')
  })

  it('names the type for badges', () => {
    expect(siteTypeLabel(WP)).toBe('WordPress')
    expect(siteTypeLabel({ framework: 'nextjs' })).toBe('Next.js')
    expect(siteTypeLabel({ framework: 'static' })).toBe('Static site')
    expect(siteTypeLabel({ framework: 'laravel' })).toBe('Laravel')
    expect(siteTypeLabel({ framework: 'remix' })).toBe('Remix')
    expect(siteTypeLabel({})).toBe('Website')
  })
})

describe('site words', () => {
  it('WordPress, not installed yet: Install', () => {
    const w = siteWords(WP, { installed: false })
    expect(w.managed).toBe(true)
    expect(w.action).toBe('Install WordPress')
    expect(w.progressLabel).toBe('Installing WordPress')
    expect(w.finished).toBe('WordPress installed')
    expect(w.retry).toBe('Retry install')
  })

  it('WordPress, installed: Apply settings, never Redeploy or Deploy', () => {
    const w = siteWords(WP, { installed: true })
    expect(w.action).toBe('Apply settings')
    expect(w.progressLabel).toBe('Applying settings')
    expect(w.finished).toBe('Settings applied')
    for (const text of Object.values(w)) {
      if (typeof text === 'string') expect(text).not.toMatch(/\b(re)?deploy/i)
    }
    expect(w.actionHint).toMatch(/files, content and database are not changed/)
  })

  it('coded apps keep developer wording', () => {
    expect(siteWords(NODE_GIT, { installed: false }).action).toBe('Deploy')
    expect(siteWords(NODE_GIT, { installed: true }).action).toBe('Redeploy')
    expect(siteWords(STATIC, { installed: true }).finished).toBe('Deploy finished')
    // A Git-sourced WordPress site is deployed from its repository.
    expect(siteWords(WP_GIT, { installed: true }).action).toBe('Redeploy')
  })

  it('knows whether a site has completed a run', () => {
    expect(hasCompletedRun({ lastDeployedAt: '2026-01-01' })).toBe(true)
    expect(hasCompletedRun({ deployments: [{ status: 'failed' }, { status: 'live' }] })).toBe(true)
    expect(hasCompletedRun({ lastDeployment: { status: 'live' } })).toBe(true)
    expect(hasCompletedRun({ deployments: [{ status: 'failed' }] })).toBe(false)
    expect(hasCompletedRun({})).toBe(false)
  })
})

describe('run history wording', () => {
  it('titles each run for what it was', () => {
    expect(runTitle('install', 'live')).toBe('WordPress installed')
    expect(runTitle('install', 'failed')).toBe('WordPress install failed')
    expect(runTitle('install', 'building')).toBe('Installing WordPress')
    expect(runTitle('apply', 'live')).toBe('Settings applied')
    expect(runTitle('apply', 'failed')).toBe('Applying settings failed')
    expect(runTitle('deploy', 'live')).toBe('Deployed')
    expect(runTitle('deploy', 'failed')).toBe('Deploy failed')
  })

  it('never shows an invented commit', () => {
    expect(shortCommit('auto-1734567890123')).toBeNull()
    expect(shortCommit('bulk-1734567890123')).toBeNull()
    expect(shortCommit('reinstate-17345')).toBeNull()
    expect(shortCommit(null)).toBeNull()
    expect(shortCommit('')).toBeNull()
    expect(shortCommit('a1b2c3d4e5f6a7b8c9d0')).toBe('a1b2c3d')
  })

  it('says who started a run in plain words', () => {
    expect(triggerLabel('user')).toBe('Started from the panel')
    expect(triggerLabel('admin')).toBe('Started by support')
    expect(triggerLabel('auto')).toMatch(/automatically/)
    expect(triggerShort('user')).toBe('Panel')
    expect(triggerShort('webhook')).toBe('Git push')
    expect(triggerShort('migration')).toBe('Site import')
    expect(triggerShort('custom')).toBe('Custom')
  })

  it('the website card line uses the same words', () => {
    const ago = () => '2m ago'
    expect(lastDeployLine({ status: 'live', createdAt: 'x' }, ago, 'install')).toEqual({ text: 'WordPress installed · 2m ago', failed: false })
    expect(lastDeployLine({ status: 'live', createdAt: 'x' }, ago, 'apply')).toEqual({ text: 'Settings applied · 2m ago', failed: false })
    expect(lastDeployLine({ status: 'failed', createdAt: 'x' }, ago, 'apply')).toEqual({ text: 'Applying settings failed · 2m ago', failed: true })
    expect(lastDeployLine({ status: 'building', createdAt: 'x' }, ago, 'install')).toEqual({ text: 'Installing WordPress · started 2m ago', failed: false })
    // Unchanged for coded apps.
    expect(lastDeployLine({ status: 'live', createdAt: 'x' }, ago)).toEqual({ text: 'Last deploy: 2m ago', failed: false })
  })

  it('emails are worded for the run', () => {
    expect(deploymentEmailWords('Shop', 'failed', 'install').title).toBe('WordPress install failed')
    expect(deploymentEmailWords('Shop', 'failed', 'apply').title).toBe('Settings not applied')
    expect(deploymentEmailWords('Shop', 'failed', 'apply').body).not.toMatch(/deploy/i)
    expect(deploymentEmailWords('Shop', 'failed').title).toBe('Deploy failed')
    // The old "Your project X deployment is now failed." grammar is gone.
    expect(deploymentEmailWords('Shop', 'failed').body).not.toMatch(/is now failed/)
  })
})

describe('site status for a managed WordPress site', () => {
  const installed = siteWords(WP, { installed: true })
  const fresh = siteWords(WP, { installed: false })

  it('a run in progress is an install or a settings change, with no build log', () => {
    const m = describeSiteStatus({ status: 'building', words: installed })
    expect(m.label).toBe('Applying settings')
    expect(m.action).toBeNull()
    expect(describeSiteStatus({ status: 'creating', words: fresh }).label).toBe('Installing WordPress')
    // Coded apps still point at the build log.
    expect(describeSiteStatus({ status: 'building' }).action).toBe('view-deploy-log')
  })

  it('a failed run offers to try again, never "See why" (build log)', () => {
    const failedInstall = describeSiteStatus({ status: 'error', lastDeployment: { status: 'failed' }, words: fresh })
    expect(failedInstall.label).toBe('Install failed')
    expect(failedInstall.action).toBe('redeploy')
    expect(failedInstall.actionLabel).toBe('Retry install')
    const failedApply = describeSiteStatus({ status: 'running', hasDomain: true, lastDeployment: { status: 'failed' }, words: installed })
    expect(failedApply.label).toBe('Live')
    expect(failedApply.action).toBe('redeploy')
    expect(failedApply.detail).not.toMatch(/deploy/i)
  })

  it('a site recorded as running whose process is gone is not "Live"', () => {
    const m = describeSiteStatus({ status: 'running', hasDomain: true, liveState: 'exited' })
    expect(m.label).toBe('Offline')
    expect(m.tone).toBe('danger')
    expect(describeSiteStatus({ status: 'running', hasDomain: true, liveState: 'not_found' }).label).toBe('Offline')
    // Not read (or the read failed): the recorded status stands.
    expect(describeSiteStatus({ status: 'running', hasDomain: true, liveState: null }).label).toBe('Live')
    expect(describeSiteStatus({ status: 'running', hasDomain: true, liveState: 'running' }).label).toBe('Live')
  })
})

describe('advanced tools by site type', () => {
  it('a managed WordPress site has no Deployments tool and no auto-deploy setting', () => {
    const ids = advancedSectionsFor(false).map((s) => s.id)
    expect(ids).not.toContain('deployments')
    expect(advancedSectionsFor(false).find((s) => s.id === 'settings')?.description).not.toMatch(/deploy/i)
    expect(advancedSectionsFor(true).map((s) => s.id)).toContain('deployments')
    expect(defaultAdvanced(false)).toBe('environment')
  })

  it('old #deployments and #github links fall back to Overview for WordPress', () => {
    expect(resolveHash('#deployments', 'wordpress', false).area).toBe('overview')
    expect(resolveHash('#github', 'wordpress', false).area).toBe('overview')
    expect(resolveHash('#cron', 'wordpress', false)).toEqual({ area: 'advanced', advanced: 'cron', section: null })
    expect(resolveHash('#deployments', null, true)).toEqual({ area: 'advanced', advanced: 'deployments', section: null })
  })
})
