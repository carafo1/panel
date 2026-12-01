/**
 * The nightly-backup scheduling decision (pure; no database).
 *
 * Dates are built with the local-time constructor because the window is in
 * server-local time, so these hold in any timezone the tests run in.
 */
import { describe, it, expect } from 'bun:test'
import {
  BACKUP_RETRY_DELAY_MS,
  BACKUP_SLOT_SPREAD_MIN,
  BACKUP_WINDOW_END_HOUR,
  BACKUP_WINDOW_START_HOUR,
  backupSlotFor,
  backupSlotMinute,
  scheduledBackupDecision,
} from '@/lib/vps/scheduled-backups'

const at = (h: number, m = 0) => new Date(2026, 11, 1, h, m, 0, 0)
const decide = (projectId: string, now: Date, attempts: Array<{ createdAt: Date; status: string }> = []) =>
  scheduledBackupDecision({ projectId, now, attemptsSinceSlot: attempts })

describe('backup slots', () => {
  it('is stable per site and inside the spread', () => {
    for (const id of ['a', 'cmabc123', 'project-xyz', 'qansorobad-695a']) {
      const m = backupSlotMinute(id)
      expect(m).toBe(backupSlotMinute(id))
      expect(m).toBeGreaterThanOrEqual(0)
      expect(m).toBeLessThan(BACKUP_SLOT_SPREAD_MIN)
    }
  })

  it('spreads many sites over the window instead of starting them all at once', () => {
    const minutes = new Set(Array.from({ length: 200 }, (_, i) => backupSlotMinute(`site-${i}`)))
    expect(minutes.size).toBeGreaterThan(60)
  })

  it('places the slot on the same day between the window start and start + spread', () => {
    const slot = backupSlotFor('site-1', at(3, 30))
    expect(slot.getDate()).toBe(1)
    const minsAfterStart = (slot.getHours() - BACKUP_WINDOW_START_HOUR) * 60 + slot.getMinutes()
    expect(minsAfterStart).toBe(backupSlotMinute('site-1'))
    // Slots end before the host's off-site job at 04:15.
    expect(BACKUP_WINDOW_START_HOUR * 60 + BACKUP_SLOT_SPREAD_MIN).toBeLessThanOrEqual(4 * 60 + 15)
  })
})

describe('scheduledBackupDecision', () => {
  const id = 'site-under-test'
  const slot = backupSlotFor(id, at(3))
  const afterSlot = (min: number) => new Date(slot.getTime() + min * 60_000)

  it('never runs outside the quiet window', () => {
    expect(decide(id, at(1, 59))).toEqual({ due: false, reason: 'outside_window' })
    expect(decide(id, at(BACKUP_WINDOW_END_HOUR, 0))).toEqual({ due: false, reason: 'outside_window' })
    expect(decide(id, at(14))).toEqual({ due: false, reason: 'outside_window' })
  })

  it('waits for the site slot, then runs once', () => {
    if (slot.getTime() > at(BACKUP_WINDOW_START_HOUR).getTime()) {
      expect(decide(id, new Date(slot.getTime() - 60_000)).reason).toBe('before_slot')
    }
    expect(decide(id, slot)).toEqual({ due: true, reason: 'due' })
    expect(decide(id, afterSlot(5), [{ createdAt: afterSlot(1), status: 'completed' }])).toEqual({
      due: false,
      reason: 'done_today',
    })
    // A partial backup still counts as today's backup.
    expect(decide(id, afterSlot(5), [{ createdAt: afterSlot(1), status: 'partial' }]).reason).toBe('done_today')
  })

  it("ignores yesterday's backup", () => {
    const yesterday = new Date(slot.getTime() - 24 * 60 * 60_000)
    expect(decide(id, afterSlot(1), [{ createdAt: yesterday, status: 'completed' }]).due).toBe(true)
  })

  it('still catches up later in the window (worker restarted)', () => {
    expect(decide(id, at(BACKUP_WINDOW_END_HOUR - 1, 59)).due).toBe(true)
  })

  it('retries a failure once, after a delay, and then stops', () => {
    const failedAt = afterSlot(0)
    const soon = new Date(failedAt.getTime() + BACKUP_RETRY_DELAY_MS - 60_000)
    const later = new Date(failedAt.getTime() + BACKUP_RETRY_DELAY_MS)
    if (later.getHours() < BACKUP_WINDOW_END_HOUR) {
      expect(decide(id, soon, [{ createdAt: failedAt, status: 'failed' }]).reason).toBe('retry_wait')
      expect(decide(id, later, [{ createdAt: failedAt, status: 'failed' }])).toEqual({ due: true, reason: 'retry' })
      expect(
        decide(id, later, [
          { createdAt: failedAt, status: 'failed' },
          { createdAt: new Date(failedAt.getTime() + 1000), status: 'failed' },
        ]).reason
      ).toBe('max_attempts')
    }
  })
})
