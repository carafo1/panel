/**
 * tests/unit/email-mailbox-policy.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Pure rules behind the customer email-hosting routes (lib/email-mailbox-policy):
 * storage warnings, last sign-in, quota within the plan (per-mailbox cap and
 * shared pool), mailbox forwarding with "keep a copy", and the address guard
 * that keeps a customer on their own domain.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect } from 'bun:test'

import {
  ownMailboxAddress,
  storageStatus,
  loginTimestamp,
  signInActivity,
  decideQuota,
  forwardingGoto,
  parseForwarding,
} from '../../src/lib/email-mailbox-policy'
import { friendlyMailcowError } from '../../src/lib/mailcow'

const GB = 1024 ** 3

describe('ownMailboxAddress', () => {
  it('accepts an address on the service domain, normalised', () => {
    expect(ownMailboxAddress('Info%40Example.com', 'example.com')).toBe('info@example.com')
    expect(ownMailboxAddress(' sales@example.com ', 'EXAMPLE.com')).toBe('sales@example.com')
  })

  it('refuses another tenant’s domain and look-alikes', () => {
    expect(ownMailboxAddress('info@other.com', 'example.com')).toBeNull()
    expect(ownMailboxAddress('info@sub.example.com', 'example.com')).toBeNull()
    expect(ownMailboxAddress('info@example.com.evil.io', 'example.com')).toBeNull()
    expect(ownMailboxAddress('a@other.com@example.com', 'example.com')).toBeNull()
  })

  it('refuses a bare domain, catch-all form and malformed escapes', () => {
    expect(ownMailboxAddress('example.com', 'example.com')).toBeNull()
    expect(ownMailboxAddress('@example.com', 'example.com')).toBeNull()
    expect(ownMailboxAddress('info%E0%A4%A@example.com', 'example.com')).toBeNull()
  })
})

describe('storageStatus', () => {
  it('is ok below 80 %', () => {
    expect(storageStatus(79 * GB, 100 * GB)).toEqual({ percent: 79, level: 'ok' })
  })
  it('warns from 80 %', () => {
    expect(storageStatus(80 * GB, 100 * GB).level).toBe('warning')
    expect(storageStatus(94.9 * GB, 100 * GB).level).toBe('warning')
  })
  it('is critical from 95 %', () => {
    expect(storageStatus(95 * GB, 100 * GB).level).toBe('critical')
    expect(storageStatus(120 * GB, 100 * GB)).toEqual({ percent: 100, level: 'critical' })
  })
  it('does not round 94.96 % up into critical', () => {
    const s = storageStatus(94.96, 100)
    expect(s.level).toBe('warning')
  })
  it('treats a missing quota as ok rather than dividing by zero', () => {
    expect(storageStatus(5 * GB, 0)).toEqual({ percent: 0, level: 'ok' })
    expect(storageStatus(NaN, NaN)).toEqual({ percent: 0, level: 'ok' })
  })
})

describe('sign-in activity', () => {
  it('reads unix seconds as numbers or strings', () => {
    expect(loginTimestamp(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z')
    expect(loginTimestamp('1700000000')).toBe('2023-11-14T22:13:20.000Z')
  })
  it('treats 0, empty and junk as never', () => {
    for (const v of [0, '0', '', null, undefined, 'abc', -5]) {
      expect(loginTimestamp(v)).toBeNull()
    }
  })
  it('lastLogin is the most recent of IMAP, SMTP and webmail (SSO)', () => {
    const a = signInActivity({
      last_imap_login: '1700000000',
      last_smtp_login: 1_700_000_500,
      last_sso_login: '0',
    })
    expect(a.lastImapLogin).toBe('2023-11-14T22:13:20.000Z')
    expect(a.lastSsoLogin).toBeNull()
    expect(a.lastLogin).toBe(a.lastSmtpLogin)
  })
  it('is all null for a mailbox nobody has used', () => {
    expect(signInActivity({})).toEqual({
      lastImapLogin: null,
      lastSmtpLogin: null,
      lastSsoLogin: null,
      lastLogin: null,
    })
  })
})

describe('decideQuota', () => {
  const plan = { storagePerMailboxGB: 5, totalStorageGB: 50 }

  it('defaults a new mailbox to the full per-mailbox allowance', () => {
    expect(decideQuota({ ...plan, otherQuotasBytes: 0 })).toEqual({ ok: true, quotaGB: 5 })
  })

  it('clamps a request above the per-mailbox allowance', () => {
    expect(decideQuota({ ...plan, requestedGB: 500, otherQuotasBytes: 0 })).toEqual({
      ok: true,
      quotaGB: 5,
    })
  })

  it('defaults to what is left of the pool when less than the allowance remains', () => {
    expect(decideQuota({ ...plan, otherQuotasBytes: 47 * GB })).toEqual({
      ok: true,
      quotaGB: 3,
    })
  })

  it('refuses an explicit size larger than the unallocated pool', () => {
    const d = decideQuota({ ...plan, requestedGB: 5, otherQuotasBytes: 47 * GB })
    expect(d.ok).toBe(false)
    if (!d.ok) {
      expect(d.code).toBe('STORAGE_POOL_FULL')
      expect(d.status).toBe(409)
      expect(d.error).toContain('3 GB')
    }
  })

  it('refuses a new mailbox when the pool is fully allocated', () => {
    const d = decideQuota({ ...plan, otherQuotasBytes: 50 * GB })
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.code).toBe('STORAGE_POOL_FULL')
  })

  it('refuses shrinking a mailbox below what it already stores', () => {
    const d = decideQuota({
      ...plan,
      requestedGB: 1,
      otherQuotasBytes: 0,
      usedBytes: 2 * GB,
    })
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.code).toBe('QUOTA_BELOW_USAGE')
  })

  it('allows a resize that fits, counting only the OTHER mailboxes', () => {
    expect(
      decideQuota({ ...plan, requestedGB: 4, otherQuotasBytes: 45 * GB, usedBytes: GB })
    ).toEqual({ ok: true, quotaGB: 4 })
  })
})

describe('forwarding', () => {
  const box = 'info@example.com'

  it('forwards to external targets without keeping a copy', () => {
    expect(forwardingGoto(box, ['Me@Gmail.com'], false)).toEqual(['me@gmail.com'])
  })

  it('keeps a copy by listing the mailbox itself first', () => {
    expect(forwardingGoto(box, ['me@gmail.com'], true)).toEqual([box, 'me@gmail.com'])
  })

  it('never lists the mailbox as its own target, and de-duplicates', () => {
    expect(
      forwardingGoto(box, ['INFO@example.com', 'a@x.io', 'a@x.io', ' '], false)
    ).toEqual(['a@x.io'])
  })

  it('round-trips through parseForwarding', () => {
    const goto = forwardingGoto(box, ['a@x.io', 'b@y.io'], true)
    expect(parseForwarding(box, { destinations: goto, active: true })).toEqual({
      targets: ['a@x.io', 'b@y.io'],
      keepCopy: true,
      active: true,
    })
    expect(parseForwarding(box, { destinations: ['a@x.io'], active: true }).keepCopy).toBe(
      false
    )
  })

  it('reports no forwarding when there is no alias', () => {
    expect(parseForwarding(box, null)).toEqual({ targets: [], keepCopy: true, active: false })
  })
})

describe('friendlyMailcowError: storage pool', () => {
  it('explains a full domain quota in plain words', () => {
    expect(friendlyMailcowError('mailbox_quota_left_exceeded, 1024')).toContain(
      'already allocated'
    )
  })
})
