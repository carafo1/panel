/**
 * Recent activity: failed backups disappear once a later backup of the same
 * site succeeded; automation actions read in customer words. WordPress
 * activity counts only what is recorded.
 */
import { describe, it, expect } from 'bun:test'
import {
  activityMessage,
  hideResolvedBackupFailures,
  isSilentAction,
  wordpressActivity,
  type ActivityEntry,
} from '../../src/lib/activity'

const failure = (id: string, projectId: string | null, time: string): ActivityEntry => ({
  id,
  type: 'backup',
  message: 'Scheduled backup',
  time,
  status: 'failed',
  projectId,
  action: 'create_backup',
})

describe('failed backups in Recent activity', () => {
  const entries: ActivityEntry[] = [
    failure('a', 'site-1', '2026-12-10T03:00:00Z'),
    failure('b', 'site-2', '2026-12-12T03:00:00Z'),
    failure('c', 'site-3', '2026-12-12T03:00:00Z'),
    failure('d', null, '2026-12-12T03:00:00Z'),
    { id: 'e', type: 'ssl', message: 'HTTPS enabled', time: '2026-12-01T00:00:00Z', status: 'failed', projectId: 'site-1', action: 'enable_ssl' },
  ]

  it('hides a failure once a later backup of that site succeeded', () => {
    const out = hideResolvedBackupFailures(entries, { 'site-1': '2026-12-11T03:00:00Z' })
    expect(out.map((e) => e.id)).toEqual(['b', 'c', 'd', 'e'])
  })

  it('keeps a failure that is the latest outcome (success before it, or none known)', () => {
    const out = hideResolvedBackupFailures(entries, { 'site-2': '2026-12-11T03:00:00Z', 'site-3': null })
    expect(out.map((e) => e.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('a success at the same moment does not count as later', () => {
    expect(hideResolvedBackupFailures([entries[1]], { 'site-2': '2026-12-12T03:00:00Z' })).toHaveLength(1)
  })

  it('never touches other failed entries of the same site', () => {
    const out = hideResolvedBackupFailures(entries, { 'site-1': '2026-12-31T00:00:00Z' })
    expect(out.find((e) => e.id === 'e')).toBeDefined()
  })
})

describe('automation actions in customer words', () => {
  it('maps the internal actions', () => {
    expect(activityMessage('assign_server')).toBe('Hosting space reserved')
    expect(activityMessage('create_backup')).toBe('Scheduled backup')
    expect(activityMessage('enable_ssl')).toBe('HTTPS enabled')
    expect(activityMessage('some_new_thing')).toBe('Some new thing')
    expect(activityMessage('', 'payment_success')).toBe('Payment success')
    expect(activityMessage(null)).toBe('Automation event')
    expect(isSilentAction('no_action')).toBe(true)
    expect(isSilentAction('create_backup')).toBe(false)
  })
})

describe('WordPress activity', () => {
  const now = new Date('2026-12-15T12:00:00Z')
  it('counts installs, settings changes and updates per day, honestly', () => {
    const r = wordpressActivity(
      [
        { createdAt: '2026-12-15T08:00:00Z', status: 'live', purpose: 'apply' },
        { createdAt: '2026-12-14T08:00:00Z', status: 'superseded', purpose: 'install' },
        { createdAt: '2026-12-14T09:00:00Z', status: 'failed', purpose: 'apply' },
        // In progress: no outcome yet.
        { createdAt: '2026-12-15T09:00:00Z', status: 'building', purpose: 'apply' },
        // A code deploy is not WordPress activity.
        { createdAt: '2026-12-15T09:00:00Z', status: 'live', purpose: 'deploy' },
        // Older than the week.
        { createdAt: '2026-12-01T09:00:00Z', status: 'live', purpose: 'apply' },
      ],
      [
        { createdAt: '2026-12-13T10:00:00Z', action: 'project.wordpress.plugin_update', status: 'success' },
        { createdAt: '2026-12-15T10:00:00Z', action: 'project.wordpress.core_update' },
        // Not an update.
        { createdAt: '2026-12-15T10:00:00Z', action: 'project.wordpress.plugin_activate', status: 'success' },
        { createdAt: '2026-12-15T10:00:00Z', action: 'project.wordpress.theme_update', status: 'failure' },
      ],
      now
    )
    expect(r.days).toHaveLength(7)
    expect(r.days[6]).toEqual({ date: '2026-12-15', day: 'Tue', changes: 1, updates: 1, failed: 0 })
    expect(r.days[5]).toMatchObject({ date: '2026-12-14', changes: 1, failed: 1 })
    expect(r.days[4]).toMatchObject({ date: '2026-12-13', updates: 1 })
    expect({ changes: r.changes, updates: r.updates, failed: r.failed }).toEqual({ changes: 2, updates: 2, failed: 1 })
  })

  it('an empty week is all zeros, not invented activity', () => {
    const r = wordpressActivity([], [], now)
    expect(r.changes + r.updates + r.failed).toBe(0)
    expect(r.days.every((d) => d.changes === 0 && d.updates === 0 && d.failed === 0)).toBe(true)
  })
})
