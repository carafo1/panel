/**
 * Disk safety and retention for daily backups (pure functions).
 *
 * Production: 62 GB disk, ~24 GB free, shared with Mailcow and every site.
 * Thirty full daily archives per site would fill it and take everything down.
 */
import { describe, it, expect } from 'bun:test'
import {
  diskSafetyDecision,
  parseDfBytes,
  scheduledKeepSet,
  MIN_FREE_BYTES,
} from '@/lib/vps/backups'

const GB = 1024 ** 3
const DAY = 24 * 60 * 60 * 1000

describe('diskSafetyDecision', () => {
  it('scheduled: keeps max(10 GB, 15%) free after the backup', () => {
    // 62 GB disk: 15% = 9.3 GB, so the 10 GB floor applies.
    expect(diskSafetyDecision({ totalBytes: 62 * GB, freeBytes: 24 * GB, estimateBytes: 1 * GB }, 'scheduled')).toMatchObject({
      ok: true,
      floorBytes: MIN_FREE_BYTES,
    })
    expect(diskSafetyDecision({ totalBytes: 62 * GB, freeBytes: 10.5 * GB, estimateBytes: 1 * GB }, 'scheduled').ok).toBe(false)
    // 200 GB disk: 15% = 30 GB wins over 10 GB.
    const big = diskSafetyDecision({ totalBytes: 200 * GB, freeBytes: 35 * GB, estimateBytes: 6 * GB }, 'scheduled')
    expect(big.floorBytes).toBe(30 * GB)
    expect(big.ok).toBe(false)
    expect(diskSafetyDecision({ totalBytes: 200 * GB, freeBytes: 37 * GB, estimateBytes: 6 * GB }, 'scheduled').ok).toBe(true)
  })

  it('manual: only the 10 GB floor', () => {
    expect(diskSafetyDecision({ totalBytes: 200 * GB, freeBytes: 12 * GB, estimateBytes: 1 * GB }, 'manual')).toMatchObject({
      ok: true,
      floorBytes: 10 * GB,
    })
    expect(diskSafetyDecision({ totalBytes: 62 * GB, freeBytes: 10.9 * GB, estimateBytes: 1 * GB }, 'manual').ok).toBe(false)
  })

  it('exactly at the floor is allowed; a negative estimate counts as zero', () => {
    expect(diskSafetyDecision({ totalBytes: 62 * GB, freeBytes: 11 * GB, estimateBytes: 1 * GB }, 'manual').ok).toBe(true)
    expect(diskSafetyDecision({ totalBytes: 62 * GB, freeBytes: 10 * GB, estimateBytes: -5 }, 'manual').ok).toBe(true)
  })
})

describe('parseDfBytes', () => {
  it('reads total and available from df -PB1', () => {
    const out =
      'Filesystem      1-blocks        Used   Available Capacity Mounted on\n' +
      '/dev/sda1   66571993088 40802189312 25769803776      62% /\n'
    expect(parseDfBytes(out)).toEqual({ totalBytes: 66571993088, freeBytes: 25769803776 })
  })
  it('returns null for garbage', () => {
    expect(parseDfBytes('')).toBeNull()
    expect(parseDfBytes('df: /x: No such file or directory')).toBeNull()
  })
})

describe('scheduledKeepSet', () => {
  const now = new Date('2026-12-01T12:00:00Z')
  /** One completed scheduled backup per day for `days` days, newest first. */
  const daily = (days: number, status = 'completed') =>
    Array.from({ length: days }, (_, i) => ({ id: `d${i}`, createdAt: new Date(now.getTime() - i * DAY - 3600_000), status }))

  it('no plan rule: the newest 7 dailies, nothing older', () => {
    const keep = scheduledKeepSet(daily(30), now, null)
    expect([...keep].sort()).toEqual(['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6'])
  })

  it('a plan shorter than a week caps the dailies at its days', () => {
    expect(scheduledKeepSet(daily(30), now, 3).size).toBe(3)
  })

  it('30-day plan: 7 dailies plus one per week back to 30 days, not 30 archives', () => {
    const keep = scheduledKeepSet(daily(40), now, 30)
    for (const id of ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6']) expect(keep.has(id)).toBe(true)
    const weekly = [...keep].filter((id) => Number(id.slice(1)) >= 7)
    expect(weekly.length).toBeGreaterThanOrEqual(3)
    expect(weekly.length).toBeLessThanOrEqual(4)
    // Nothing past the plan's 30 days.
    for (const id of weekly) expect(Number(id.slice(1))).toBeLessThan(30)
    expect(keep.size).toBeLessThanOrEqual(11)
  })

  it('weekly picks are stable from one day to the next (calendar weeks)', () => {
    const rows = daily(40)
    const today = scheduledKeepSet(rows, now, 30)
    const tomorrow = scheduledKeepSet(rows, new Date(now.getTime() + DAY), 30)
    const olderToday = [...today].filter((id) => Number(id.slice(1)) >= 15 && Number(id.slice(1)) < 28)
    for (const id of olderToday) expect(tomorrow.has(id)).toBe(true)
  })

  it('failed rows do not take daily slots and are dropped after 7 days', () => {
    const rows = [
      { id: 'f-new', createdAt: new Date(now.getTime() - 2 * DAY), status: 'failed' },
      { id: 'f-old', createdAt: new Date(now.getTime() - 9 * DAY), status: 'failed' },
      ...daily(10),
    ]
    const keep = scheduledKeepSet(rows, now, null)
    expect(keep.has('f-new')).toBe(true)
    expect(keep.has('f-old')).toBe(false)
    expect([...keep].filter((id) => id.startsWith('d'))).toHaveLength(7)
  })
})
