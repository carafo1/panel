/**
 * Daily automatic website backups, retention for them, the one-backup-per-
 * site lock, and the email DNS sweep's choice of domains.
 *
 * createBackup is injected into the scheduler (no SSH/tar here); the lock is
 * exercised against the real createBackup, which returns before doing any
 * work when another backup of the site holds the lock.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import {
  acquireBackupLock,
  createBackup,
  pruneBackups,
  releaseBackupLock,
  DEFAULT_KEEP_MANUAL,
  DEFAULT_KEEP_SCHEDULED,
  NOT_ENOUGH_SPACE_CUSTOMER,
  type BackupResult,
} from '@/lib/vps/backups'
import { backupSlotFor, runScheduledBackups } from '@/lib/vps/scheduled-backups'
import { sweepEmailDns } from '@/lib/email-dns-publish'
import { reconcileReport } from '@/lib/reconcile'
import { makeUser, makeProject, makePlan, uid, DAY } from './helpers'

let serverId: string

beforeAll(async () => {
  const s = await db.server.create({
    data: { name: uid('srv'), ip: '127.0.0.1', sshHost: 'localhost', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 },
  })
  serverId = s.id
})

/** 04:59 local today: every site's slot (02:00–03:59) has passed, window still open. */
const lateInWindow = () => {
  const d = new Date()
  d.setHours(4, 59, 0, 0)
  return d
}

async function site(userStatus = 'active', extra: Record<string, unknown> = {}) {
  const u = await makeUser('bk')
  if (userStatus !== 'active') await db.user.update({ where: { id: u.id }, data: { status: userStatus } })
  const p = await makeProject(u.id, { deployPath: `/opt/deployhub/projects/${uid('p')}`, serverId, ...extra })
  return { user: u, project: p }
}

/** The clock the fake backup stamps its rows with (the scheduler's injected now). */
let clock = new Date()

function fakeCreate(outcome: (id: string) => BackupResult['status']) {
  const calls: string[] = []
  const fn = async (projectId: string, opts: { type: 'scheduled'; note: string }) => {
    calls.push(projectId)
    const status = outcome(projectId)
    await db.websiteBackup.create({
      data: { projectId, filename: `${uid('f')}.tar.gz`, status, type: opts.type, note: opts.note, createdAt: clock },
    })
    return { id: '', filename: 'x', sizeBytes: 0, status, message: status === 'failed' ? 'tar failed: disk full' : 'ok' }
  }
  return { calls, fn }
}

describe('runScheduledBackups', () => {
  it('backs up running sites once a day and skips stopped, suspended and staging sites', async () => {
    const running = await site()
    const stopped = await site('active', { status: 'stopped' })
    const suspendedSite = await site('active', { status: 'suspended' })
    const suspendedUser = await site('suspended')
    const staging = await site('active', { environment: 'staging' })
    const undeployed = await site('active', { deployPath: null })

    const { calls, fn } = fakeCreate(() => 'completed')
    const now = lateInWindow()
    clock = now
    const first = await runScheduledBackups({ now, createBackup: fn, maxPerRun: 1000 })
    expect(calls).toContain(running.project.id)
    for (const s of [stopped, suspendedSite, suspendedUser, staging, undeployed]) {
      expect(calls).not.toContain(s.project.id)
    }
    expect(first.completed).toContain(running.project.id)

    // Second pass the same night: already done.
    calls.length = 0
    await runScheduledBackups({ now: new Date(now.getTime() + 1000), createBackup: fn, maxPerRun: 1000 })
    expect(calls).not.toContain(running.project.id)
  })

  it('does nothing outside the window', async () => {
    await site()
    const { calls, fn } = fakeCreate(() => 'completed')
    const noon = new Date()
    noon.setHours(12, 0, 0, 0)
    const r = await runScheduledBackups({ now: noon, createBackup: fn })
    expect(calls).toEqual([])
    expect(r.eligible).toBe(0)
  })

  it('records a failure for the admin and does not retry it immediately', async () => {
    const s = await site()
    const { calls, fn } = fakeCreate((id) => (id === s.project.id ? 'failed' : 'completed'))
    const now = lateInWindow()
    clock = now
    const r = await runScheduledBackups({ now, createBackup: fn, maxPerRun: 1000 })
    expect(r.failed.map((f) => f.projectId)).toContain(s.project.id)

    const log = await db.automationLog.findFirst({
      where: { projectId: s.project.id, eventType: 'scheduled_backup', status: 'failed' },
    })
    expect(log?.error).toContain('disk full')

    const report = await reconcileReport()
    expect(report.failedBackups.map((b) => b.projectId)).toContain(s.project.id)

    calls.length = 0
    await runScheduledBackups({ now: new Date(now.getTime() + 60_000), createBackup: fn, maxPerRun: 1000 })
    expect(calls).not.toContain(s.project.id)
  })

  it('treats an attempt from before today\'s slot as not done', async () => {
    const s = await site()
    const now = lateInWindow()
    clock = now
    const slot = backupSlotFor(s.project.id, now)
    const old = await db.websiteBackup.create({
      data: { projectId: s.project.id, filename: 'old.tar.gz', status: 'completed', type: 'scheduled' },
    })
    await db.websiteBackup.update({ where: { id: old.id }, data: { createdAt: new Date(slot.getTime() - DAY) } })
    const { calls, fn } = fakeCreate(() => 'completed')
    await runScheduledBackups({ now, createBackup: fn, maxPerRun: 1000 })
    expect(calls).toContain(s.project.id)
  })
})

describe('one backup per site at a time', () => {
  it('a second backup is refused while one holds the lock, and allowed after', async () => {
    const s = await site()
    const holder = await acquireBackupLock(s.project.id)
    expect(holder).toBeTruthy()
    expect(await acquireBackupLock(s.project.id)).toBeNull()

    const busy = await createBackup(s.project.id, { type: 'scheduled' })
    expect(busy.busy).toBe(true)
    expect(busy.status).toBe('failed')
    // A busy refusal writes no backup row.
    expect(await db.websiteBackup.count({ where: { projectId: s.project.id } })).toBe(0)

    const busyManual = await createBackup(s.project.id, { type: 'manual', lockWaitMs: 50 })
    expect(busyManual.busy).toBe(true)

    await releaseBackupLock(s.project.id, holder!)
    const again = await acquireBackupLock(s.project.id)
    expect(again).toBeTruthy()
    await releaseBackupLock(s.project.id, again!)
  })

  it('the scheduler skips a site whose backup is already running', async () => {
    const s = await site()
    const holder = await acquireBackupLock(s.project.id)
    const { calls, fn } = fakeCreate(() => 'completed')
    const r = await runScheduledBackups({ now: lateInWindow(), createBackup: fn, maxPerRun: 1000 })
    expect(calls).not.toContain(s.project.id)
    expect(r.busy).toContain(s.project.id)
    await releaseBackupLock(s.project.id, holder!)
  })
})

describe('retention with daily backups', () => {
  it('keeps the newest scheduled backups in their own bucket, so they never evict manual ones', async () => {
    // No server: deleteBackup takes its demo path (no shell, no files).
    const u = await makeUser('bk-ret')
    const s = { project: await makeProject(u.id) }
    const base = Date.now() - 30 * DAY
    const mk = async (type: string, i: number) => {
      const r = await db.websiteBackup.create({
        data: { projectId: s.project.id, filename: `${type}-${i}-${uid('f')}.tar.gz`, status: 'completed', type },
      })
      await db.websiteBackup.update({ where: { id: r.id }, data: { createdAt: type === 'scheduled' ? new Date(Date.now() - (DEFAULT_KEEP_SCHEDULED + 5 - i) * DAY + 3_600_000) : new Date(base + i * 60_000) } })
      return r.id
    }
    const manual = [] as string[]
    for (let i = 0; i < 3; i++) manual.push(await mk('manual', i))
    const scheduled = [] as string[]
    for (let i = 0; i < DEFAULT_KEEP_SCHEDULED + 5; i++) scheduled.push(await mk('scheduled', i))

    // No subscription: the default policy applies.
    const res = await pruneBackups(s.project.id)
    expect(res.policy).toBe('default')
    const left = new Set((await db.websiteBackup.findMany({ where: { projectId: s.project.id } })).map((r) => r.id))
    for (const id of manual) expect(left.has(id)).toBe(true)
    for (const id of scheduled.slice(-DEFAULT_KEEP_SCHEDULED)) expect(left.has(id)).toBe(true)
    for (const id of scheduled.slice(0, 5)) expect(left.has(id)).toBe(false)
    expect(manual.length).toBeLessThan(DEFAULT_KEEP_MANUAL)
  })

  it('a 30-day plan keeps 7 dailies plus weekly roll-ups, not 30 archives', async () => {
    const u = await makeUser('bk-plan')
    const plan = await makePlan({ backupRetentionDays: 30 })
    await db.subscription.create({
      data: {
        userId: u.id,
        planId: plan.id,
        status: 'active',
        currentPeriodStart: new Date(Date.now() - DAY),
        currentPeriodEnd: new Date(Date.now() + 29 * DAY),
      },
    })
    const p = await makeProject(u.id)
    for (let i = 0; i < 30; i++) {
      const r = await db.websiteBackup.create({
        data: { projectId: p.id, filename: `s-${i}-${uid('f')}.tar.gz`, status: 'completed', type: 'scheduled' },
      })
      await db.websiteBackup.update({ where: { id: r.id }, data: { createdAt: new Date(Date.now() - i * DAY - 3_600_000) } })
    }
    const res = await pruneBackups(p.id)
    expect(res.policy).toBe('plan')
    const left = await db.websiteBackup.count({ where: { projectId: p.id } })
    // The 23 older backups (7–29 days) fall into 4 or 5 weekly buckets, depending on
    // where today sits in the week, so the count is 7 dailies + 4 or 5 roll-ups.
    expect(left).toBeGreaterThanOrEqual(DEFAULT_KEEP_SCHEDULED + 4)
    expect(left).toBeLessThanOrEqual(DEFAULT_KEEP_SCHEDULED + 5)
  })
})

describe('disk guard', () => {
  const GB = 1024 ** 3
  const low = async () => ({ totalBytes: 62 * GB, freeBytes: 10.5 * GB, estimateBytes: 1 * GB })
  const ample = async () => ({ totalBytes: 62 * GB, freeBytes: 24 * GB, estimateBytes: 1 * GB })

  it('skips a scheduled backup when it would leave too little free, and records why', async () => {
    const u = await makeUser('bk-disk')
    const p = await makeProject(u.id, { deployPath: '/opt/deployhub/projects/x' })
    const r = await createBackup(p.id, { type: 'scheduled', spaceProbe: low })
    expect(r.status).toBe('failed')
    expect(r.insufficientSpace).toBe(true)
    const row = await db.websiteBackup.findFirst({ where: { projectId: p.id } })
    expect(row).toMatchObject({ type: 'scheduled', status: 'failed' })
    expect(row?.note).toContain('not enough disk space')
    const report = await reconcileReport()
    expect(report.failedBackups.find((b) => b.projectId === p.id)?.reason).toContain('not enough disk space')
  })

  it('skips a scheduled backup when free space cannot be measured', async () => {
    const u = await makeUser('bk-disk')
    const p = await makeProject(u.id, { deployPath: '/opt/deployhub/projects/x' })
    const r = await createBackup(p.id, { type: 'scheduled', spaceProbe: async () => null })
    expect(r.insufficientSpace).toBe(true)
  })

  it('refuses a manual backup below 10 GB with a customer message and no row', async () => {
    const u = await makeUser('bk-disk')
    const p = await makeProject(u.id, { deployPath: '/opt/deployhub/projects/x' })
    const r = await createBackup(p.id, { type: 'manual', spaceProbe: low })
    expect(r.insufficientSpace).toBe(true)
    expect(r.message).toBe(NOT_ENOUGH_SPACE_CUSTOMER)
    expect(r.message).not.toMatch(/\/opt|GB free/)
    expect(await db.websiteBackup.count({ where: { projectId: p.id } })).toBe(0)
  })

  it('runs when there is room (and a manual backup still runs if space cannot be measured)', async () => {
    const u = await makeUser('bk-disk')
    const p = await makeProject(u.id, { deployPath: '/opt/deployhub/projects/x' })
    // No server: the demo path writes a completed row without touching disk.
    expect((await createBackup(p.id, { type: 'scheduled', spaceProbe: ample })).status).toBe('completed')
    expect((await createBackup(p.id, { type: 'manual', spaceProbe: async () => null })).status).toBe('completed')
  })
})

describe('sweepEmailDns', () => {
  it('examines active email services and email-hosted domains, once each', async () => {
    const u = await makeUser('mail')
    const plan = await db.plan.create({
      data: {
        name: uid('ep'), slug: uid('ep'), description: 't', price: 1,
        ram: '-', cpu: '-', storage: '-', bandwidth: '-', billingCycle: 'monthly',
      },
    })
    const svcDomain = `${uid('svc')}.example.test`.toLowerCase()
    const hosted = `${uid('hosted')}.example.test`.toLowerCase()
    const cancelled = `${uid('gone')}.example.test`.toLowerCase()
    await db.emailService.create({ data: { userId: u.id, planId: plan.id, domain: svcDomain, status: 'active' } })
    await db.emailService.create({ data: { userId: u.id, planId: plan.id, domain: cancelled, status: 'cancelled' } })
    await db.domain.create({ data: { userId: u.id, name: hosted, status: 'active', emailHosted: true } })
    await db.domain.create({ data: { userId: u.id, name: svcDomain, status: 'active', emailHosted: true } })

    const seen: string[] = []
    const r = await sweepEmailDns({
      dnsConfigured: () => true,
      mailcowConfigured: () => true,
      zoneExists: async (d) => {
        seen.push(d)
        return false
      },
      log: () => {},
    })
    expect(seen).toContain(svcDomain)
    expect(seen).toContain(hosted)
    expect(seen).not.toContain(cancelled)
    expect(seen.filter((d) => d === svcDomain)).toHaveLength(1)
    expect(r.published).toEqual([])
    expect(r.errors).toEqual([])
  })

  it('does not touch the database or DNS when PowerDNS is not configured', async () => {
    const r = await sweepEmailDns()
    expect(r.skipped).toBe('dns_hosting_not_configured')
  })
})
