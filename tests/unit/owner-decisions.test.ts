/**
 * Pure rules behind the owner decisions (lib/site-type, lib/website-plan):
 * which sites may have pipelines, which runs are Live or Replaced, when
 * rollback is offered, and which subscription sets the website limit.
 */
import { describe, it, expect } from 'bun:test'
import {
  canDeployFromGit,
  canRollBackTo,
  deployStatusLabel,
  hasCompletedRun,
  isSuccessfulRun,
  runTitle,
  withReplacedRuns,
} from '../../src/lib/site-type'
import {
  isWebsitePlan,
  NO_WEBSITE_PLAN_MESSAGE,
  pickWebsiteSubscription,
  productTypeOf,
  websiteLimitOf,
} from '../../src/lib/website-plan'

const WP = { framework: 'wordpress', stack: 'wordpress', deploymentMethod: 'wordpress', deploymentSource: 'manual' }
const WP_GIT = { ...WP, deploymentSource: 'git', sourceProvider: 'github', repoUrl: 'https://github.com/acme/wp.git' }
const NODE_GIT = { framework: 'nextjs', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'git', repoUrl: 'https://github.com/acme/app.git' }
const NODE_NEW = { framework: 'nextjs', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: null }
const NODE_ZIP = { framework: 'express', stack: 'nodejs', deploymentMethod: 'nodejs', deploymentSource: 'zip' }
const STATIC = { framework: 'static', stack: 'static', deploymentMethod: 'static', deploymentSource: 'manual' }

describe('pipelines: which sites can deploy from Git', () => {
  it('Git-sourced sites and coded apps without a source yet', () => {
    expect(canDeployFromGit(NODE_GIT)).toBe(true)
    expect(canDeployFromGit(NODE_NEW)).toBe(true)
    expect(canDeployFromGit(WP_GIT)).toBe(true)
  })

  it('never WordPress installs or sites built from uploads', () => {
    expect(canDeployFromGit(WP)).toBe(false)
    expect(canDeployFromGit(NODE_ZIP)).toBe(false)
    expect(canDeployFromGit(STATIC)).toBe(false)
    expect(canDeployFromGit({ ...WP, deploymentSource: 'imported' })).toBe(false)
    expect(canDeployFromGit(null)).toBe(false)
  })
})

describe('replaced deployments', () => {
  const t = (minutesAgo: number) => new Date(Date.UTC(2026, 0, 1, 12, 0) - minutesAgo * 60_000).toISOString()

  it('keeps only the newest live run of each project live', () => {
    const rows = [
      { id: 'a3', projectId: 'A', status: 'failed', createdAt: t(1) },
      { id: 'a2', projectId: 'A', status: 'live', createdAt: t(10) },
      { id: 'b1', projectId: 'B', status: 'live', createdAt: t(15) },
      { id: 'a1', projectId: 'A', status: 'live', createdAt: t(60) },
      { id: 'a0', projectId: 'A', status: 'superseded', createdAt: t(90) },
    ]
    expect(withReplacedRuns(rows).map((r) => `${r.id}:${r.status}`)).toEqual([
      'a3:failed',
      'a2:live',
      'b1:live',
      'a1:superseded',
      'a0:superseded',
    ])
    // Reading never mutates the input.
    expect(rows[3].status).toBe('live')
  })

  it('works on any order and on a single site without projectId', () => {
    const rows = [
      { id: 'x1', status: 'live', createdAt: t(60) },
      { id: 'x2', status: 'live', createdAt: t(5) },
    ]
    expect(withReplacedRuns(rows).map((r) => r.status)).toEqual(['superseded', 'live'])
  })

  it('a newest-first slice gives the same answer as the full history', () => {
    const full = [
      { id: 'n4', projectId: 'P', status: 'failed', createdAt: t(1) },
      { id: 'n3', projectId: 'P', status: 'live', createdAt: t(2) },
      { id: 'n2', projectId: 'P', status: 'live', createdAt: t(3) },
      { id: 'n1', projectId: 'P', status: 'live', createdAt: t(4) },
    ]
    const sliced = withReplacedRuns(full.slice(0, 3)).map((r) => r.status)
    expect(sliced).toEqual(withReplacedRuns(full).slice(0, 3).map((r) => r.status))
  })

  it('a replaced run still counts as a successful one', () => {
    expect(isSuccessfulRun('live')).toBe(true)
    expect(isSuccessfulRun('superseded')).toBe(true)
    expect(isSuccessfulRun('failed')).toBe(false)
    expect(isSuccessfulRun(null)).toBe(false)
    expect(hasCompletedRun({ deployments: [{ status: 'superseded' }] })).toBe(true)
    expect(runTitle('deploy', 'superseded')).toBe('Deployed')
    expect(runTitle('install', 'superseded')).toBe('WordPress installed')
  })

  it('labels', () => {
    expect(deployStatusLabel('live')).toBe('Live')
    expect(deployStatusLabel('superseded')).toBe('Replaced')
    expect(deployStatusLabel('rolled_back')).toBe('Rolled back')
  })

  it('rollback is offered on a replaced run with a real commit, never on the live one', () => {
    const sha = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'
    expect(canRollBackTo({ status: 'superseded', commit: sha })).toBe(true)
    expect(canRollBackTo({ status: 'live', commit: sha })).toBe(false)
    expect(canRollBackTo({ status: 'superseded', commit: 'auto-1734000000' })).toBe(false)
    expect(canRollBackTo({ status: 'superseded', commit: null })).toBe(false)
    expect(canRollBackTo({ status: 'failed', commit: sha })).toBe(false)
  })
})

describe('website limits: only website-hosting plans count', () => {
  const hosting = { planType: 'hosting', slug: 'starter', name: 'Starter', projects: 3 }
  const email = { planType: 'email', slug: 'mail-basic', name: 'Mail', projects: 0 }
  const legacyEmail = { planType: null, slug: 'email-basic', name: 'Old mail', projects: 0 }

  it('recognises plan types, including legacy email slugs', () => {
    expect(productTypeOf(hosting)).toBe('hosting')
    expect(productTypeOf(email)).toBe('email')
    expect(productTypeOf(legacyEmail)).toBe('email')
    expect(isWebsitePlan(hosting)).toBe(true)
    expect(isWebsitePlan(email)).toBe(false)
    expect(isWebsitePlan(null)).toBe(false)
  })

  it('an email-only customer has no website plan (limit 0)', () => {
    const sub = pickWebsiteSubscription([{ status: 'active', createdAt: '2026-12-01', plan: email }])
    expect(sub).toBeNull()
    expect(websiteLimitOf(sub?.plan)).toBe(0)
    expect(NO_WEBSITE_PLAN_MESSAGE).toBe("Your plan doesn't include websites. Upgrade to add one.")
  })

  it('a mixed customer: the hosting plan wins even when the email plan is newer', () => {
    const sub = pickWebsiteSubscription([
      { status: 'active', createdAt: '2026-12-10', plan: email },
      { status: 'active', createdAt: '2026-11-01', plan: hosting },
    ])
    expect(sub?.plan).toBe(hosting)
    expect(websiteLimitOf(sub?.plan)).toBe(3)
  })

  it('the newest live hosting subscription wins; trialing and past_due are live', () => {
    const big = { ...hosting, name: 'Pro', projects: 10 }
    expect(
      pickWebsiteSubscription([
        { status: 'trialing', createdAt: '2026-12-01', plan: big },
        { status: 'active', createdAt: '2026-10-01', plan: hosting },
      ])?.plan
    ).toBe(big)
    expect(pickWebsiteSubscription([{ status: 'past_due', createdAt: '2026-12-01', plan: hosting }])?.plan).toBe(hosting)
    expect(pickWebsiteSubscription([{ status: 'cancelled', createdAt: '2026-12-01', plan: hosting }])).toBeNull()
    expect(pickWebsiteSubscription([{ status: 'pending', createdAt: '2026-12-01', plan: hosting }])).toBeNull()
  })

  it('without createdAt, the first (newest-first) entry wins', () => {
    const a = { ...hosting, name: 'A' }
    const b = { ...hosting, name: 'B' }
    expect(pickWebsiteSubscription([{ status: 'active', plan: a }, { status: 'active', plan: b }])?.plan).toBe(a)
  })

  it('0 or null websites on a hosting plan means unlimited', () => {
    expect(websiteLimitOf({ projects: 0 })).toBeNull()
    expect(websiteLimitOf({ projects: null })).toBeNull()
    expect(websiteLimitOf({ projects: 5 })).toBe(5)
    expect(websiteLimitOf(null)).toBe(0)
  })
})
