/**
 * Pure rules behind the admin / super-admin security and money fixes.
 * DB-backed flows are in tests/scenarios/admin-hardening.test.ts.
 */
import { describe, it, expect } from 'bun:test'
import { createHash } from 'crypto'
import { markPaidRefusal, markUnpaidRefusal } from '@/lib/invoices'
import { creditApplyRefusal, walletCurrencyOf, normaliseCurrency } from '@/lib/credit'
import { validateManualCreditAdjustment, MAX_MANUAL_CREDIT_ADJUSTMENT } from '@/lib/credit-rules'
import { parseCurrency, formatMoney } from '@/lib/currency'
import { moneyForCurrency, cashReceived, cycleMonths, currenciesIn } from '@/lib/revenue'
import {
  validateSiteContentUpdate,
  DEFAULT_CONTENT,
  CONTENT_MAX_LENGTH,
} from '@/lib/content-schema'
import { lastResticSuccess, combineOffsiteStatus, OFFSITE_STALE_HOURS } from '@/lib/offsite-status'
import { hostKeyFingerprint, hostKeyMatches, HostKeyMismatchError } from '@/lib/vps/ssh'
import { broadcastEmailHtml, broadcastKey } from '@/lib/broadcast'

describe('invoice manual status rules', () => {
  it('marks paid only an owed invoice, and only with a note', () => {
    expect(markPaidRefusal({ status: 'unpaid' }, 'Bank ref 123')).toBeNull()
    expect(markPaidRefusal({ status: 'partially_paid' }, 'Bank ref 123')).toBeNull()
    expect(markPaidRefusal({ status: 'overdue' }, 'Bank ref 123')).toBeNull()
    for (const status of ['void', 'refunded', 'paid', 'draft']) {
      expect(markPaidRefusal({ status }, 'Bank ref 123')).toContain('cannot be marked paid')
    }
    expect(markPaidRefusal({ status: 'unpaid' }, '')).toContain('note is required')
    expect(markPaidRefusal({ status: 'unpaid' }, undefined)).toContain('note is required')
  })

  it('never reopens an invoice that received money', () => {
    expect(markUnpaidRefusal({ status: 'paid', amountPaid: 10 })).toContain('Refund it instead')
    expect(markUnpaidRefusal({ status: 'paid', amountPaid: 0, creditApplied: 5 })).toContain('Refund it instead')
    expect(markUnpaidRefusal({ status: 'paid', amountPaid: 0 })).toBeNull()
    expect(markUnpaidRefusal({ status: 'void', amountPaid: 0 })).not.toBeNull()
  })

  it('applies wallet credit only to an open invoice', () => {
    expect(creditApplyRefusal({ status: 'unpaid' })).toBeNull()
    expect(creditApplyRefusal({ status: 'partially_paid' })).toBeNull()
    expect(creditApplyRefusal({ status: 'void' })).toContain('void')
    expect(creditApplyRefusal({ status: 'refunded' })).toContain('refunded')
    expect(creditApplyRefusal({ status: 'paid' })).toContain('already paid')
    expect(creditApplyRefusal({ status: 'unpaid', type: 'credit_note' })).toContain('credit note')
  })
})

describe('manual credit adjustments', () => {
  it('requires a reason, caps the amount and checks the currency', () => {
    expect(validateManualCreditAdjustment({ amount: 10, reason: 'Goodwill for outage' })).toEqual({
      ok: true,
      amount: 10,
      reason: 'Goodwill for outage',
      currency: null,
    })
    expect(validateManualCreditAdjustment({ amount: 10, reason: '' }).ok).toBe(false)
    expect(validateManualCreditAdjustment({ amount: 0, reason: 'x y z' }).ok).toBe(false)
    expect(validateManualCreditAdjustment({ amount: MAX_MANUAL_CREDIT_ADJUSTMENT + 0.01, reason: 'too much' }).ok).toBe(false)
    expect(validateManualCreditAdjustment({ amount: -MAX_MANUAL_CREDIT_ADJUSTMENT - 1, reason: 'too much' }).ok).toBe(false)
    expect(validateManualCreditAdjustment({ amount: 5, reason: 'eur topup', currency: 'eur' })).toMatchObject({ ok: true, currency: 'EUR' })
    expect(validateManualCreditAdjustment({ amount: 5, reason: 'bad', currency: 'XYZ' }).ok).toBe(false)
  })

  it('treats a wallet with no recorded currency as the legacy USD wallet', () => {
    expect(walletCurrencyOf({ creditCurrency: null })).toBe('USD')
    expect(walletCurrencyOf({ creditCurrency: 'eur' })).toBe('EUR')
    expect(normaliseCurrency(' usd ')).toBe('USD')
    expect(normaliseCurrency('')).toBeNull()
  })
})

describe('currency codes', () => {
  it('accepts ISO 4217 codes only', () => {
    expect(parseCurrency('usd')).toBe('USD')
    expect(parseCurrency('SOS')).toBe('SOS')
    expect(parseCurrency('UDS')).toBeNull()
    expect(parseCurrency('$')).toBeNull()
    expect(parseCurrency(12)).toBeNull()
  })
  it('formats with the currency, never a hard-coded dollar sign', () => {
    expect(formatMoney(12.5, 'EUR')).toContain('12.50')
    expect(formatMoney(12.5, 'EUR')).not.toContain('$')
  })
})

describe('revenue figures', () => {
  const since = new Date('2026-11-01T00:00:00Z')
  const now = new Date('2026-12-01T00:00:00Z')

  it('counts cash received, not wallet credit or the invoice total', () => {
    expect(cashReceived({ status: 'paid', total: 100, amountPaid: 60, creditApplied: 40 })).toBe(60)
    expect(cashReceived({ status: 'partially_paid', total: 100, amountPaid: 25 })).toBe(25)
    expect(cashReceived({ status: 'unpaid', total: 100, amountPaid: 0 })).toBe(0)
    expect(cashReceived({ status: 'paid', type: 'credit_note', total: 100, amountPaid: 100 })).toBe(0)
  })

  it('does not subtract a full refund twice, and keeps currencies apart', () => {
    const m = moneyForCurrency({
      currency: 'USD',
      since,
      now,
      invoices: [
        { status: 'paid', currency: 'USD', total: 100, amountPaid: 100 },
        // fully refunded: still counted as money received, refund subtracted once
        { status: 'refunded', currency: 'USD', total: 50, amountPaid: 50 },
        { status: 'partially_paid', currency: 'USD', total: 40, amountPaid: 10, dueDate: '2026-11-15T00:00:00Z' },
        { status: 'paid', currency: 'EUR', total: 999, amountPaid: 999 },
      ],
      transactions: [
        { amount: 100, currency: 'USD', status: 'completed', gateway: 'manual', createdAt: '2026-11-10T00:00:00Z' },
        { amount: 30, currency: 'USD', status: 'completed', gateway: 'credit', createdAt: '2026-11-10T00:00:00Z' },
        { amount: 999, currency: 'EUR', status: 'completed', gateway: 'stripe', createdAt: '2026-11-10T00:00:00Z' },
      ],
      refunds: [{ amount: 50, currency: 'USD', status: 'completed', createdAt: '2026-11-20T00:00:00Z' }],
      subscriptions: [
        { status: 'active', plan: { price: 120, billingCycle: 'annual', currency: 'USD' } },
        { status: 'active', plan: { price: 10, billingCycle: 'monthly', currency: 'USD' } },
        { status: 'active', plan: { price: 99, billingCycle: 'lifetime', currency: 'USD' } },
        { status: 'cancelled', plan: { price: 500, billingCycle: 'monthly', currency: 'USD' } },
        { status: 'active', plan: { price: 7, billingCycle: 'monthly', currency: 'EUR' } },
      ],
    })
    expect(m.revenueAllTime).toBe(160) // 100 + 50 + 10
    expect(m.refundedAllTime).toBe(50)
    expect(m.netRevenueAllTime).toBe(110)
    expect(m.revenuePeriod).toBe(100) // the wallet-credit ledger row is not new money
    expect(m.outstanding).toBe(30)
    expect(m.outstandingCount).toBe(1)
    expect(m.overdueCount).toBe(1)
    expect(m.mrr).toBe(20) // 120/12 + 10
    expect(m.lifetimeSubsExcludedFromMrr).toBe(1)
  })

  it('normalises billing cycles and lists currencies by use', () => {
    expect(cycleMonths('annual')).toBe(12)
    expect(cycleMonths('quarterly')).toBe(3)
    expect(cycleMonths('lifetime')).toBeNull()
    expect(currenciesIn([[{ currency: 'eur' }, { currency: 'USD' }, { currency: 'usd' }]])).toEqual(['USD', 'EUR'])
  })
})

describe('site content validation', () => {
  it('accepts every default value as it ships', () => {
    const r = validateSiteContentUpdate(DEFAULT_CONTENT)
    expect(r.ok).toBe(true)
  })
  it('refuses unknown keys, over-long values and broken JSON', () => {
    const unknown = validateSiteContentUpdate({ 'Hero Title!!': 'x' })
    expect(unknown.ok).toBe(false)
    const someKey = Object.keys(DEFAULT_CONTENT)[0]!
    const long = validateSiteContentUpdate({ [someKey]: 'x'.repeat(CONTENT_MAX_LENGTH.textarea + 1) })
    expect(long.ok).toBe(false)
    expect(validateSiteContentUpdate({ 'promo.banner.text': 'Spring sale' }).ok).toBe(true)
    expect(validateSiteContentUpdate({ legacyKey: 'kept' }, new Set(['legacyKey'])).ok).toBe(true)
    expect(validateSiteContentUpdate(null).ok).toBe(false)
  })
})

describe('off-site backup status', () => {
  const log = [
    'restic snapshot …',
    '===== RESTIC BACKUP SUCCESS: 2026-12-07T04:31:02Z =====',
    'next run …',
    '===== RESTIC BACKUP SUCCESS: 2026-12-08T04:29:40Z =====',
  ].join('\n')

  it('reads the last SUCCESS line of the restic log', () => {
    expect(lastResticSuccess(log)?.toISOString()).toBe('2026-12-08T04:29:40.000Z')
    expect(lastResticSuccess('nothing here')).toBeNull()
  })

  it('reports ok when fresh, stale when old, and a newer failure over an older success', () => {
    const now = new Date('2026-12-08T10:00:00Z').getTime()
    const ok = { state: 'ok', detail: 'done', at: '2026-12-08T04:29:40Z' }
    expect(combineOffsiteStatus([ok], now).state).toBe('ok')
    const later = now + (OFFSITE_STALE_HOURS + 2) * 3_600_000
    expect(combineOffsiteStatus([ok], later).state).toBe('stale')
    const failed = { state: 'failed', detail: 'exit 1', at: '2026-12-08T05:00:00Z' }
    expect(combineOffsiteStatus([ok, failed], now).state).toBe('failed')
    // a switched-off Drive job does not hide the working restic job
    const drive = { state: 'not_configured', detail: 'no drive', at: '2026-12-08T09:00:00Z' }
    expect(combineOffsiteStatus([drive, ok], now).state).toBe('ok')
    expect(combineOffsiteStatus([], now).state).toBe('unknown')
  })
})

describe('SSH host key pinning', () => {
  const key = Buffer.from('ssh-ed25519 fake host key blob for tests')
  const sha = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')

  it('fingerprints the way ssh-keygen -lf prints it', () => {
    expect(hostKeyFingerprint(key)).toBe(sha)
  })

  it('matches SHA256 (with or without prefix/padding) and legacy MD5, refuses others', () => {
    expect(hostKeyMatches(key, sha)).toBe(true)
    expect(hostKeyMatches(key, sha.replace('SHA256:', ''))).toBe(true)
    expect(hostKeyMatches(key, sha + '=')).toBe(true)
    const md5 = createHash('md5').update(key).digest('hex').match(/../g)!.join(':')
    expect(hostKeyMatches(key, md5)).toBe(true)
    expect(hostKeyMatches(key, 'MD5:' + md5.toUpperCase())).toBe(true)
    expect(hostKeyMatches(Buffer.from('another key'), sha)).toBe(false)
  })

  it('explains a mismatch clearly', () => {
    const e = new HostKeyMismatchError('10.0.0.5', sha, 'SHA256:other')
    expect(e.message).toContain('does not match the stored fingerprint')
    expect(e.message).toContain('10.0.0.5')
  })
})

describe('broadcast', () => {
  it('escapes customer names and the message in the email body', () => {
    const html = broadcastEmailHtml('<a href="https://evil">Reset</a>', 'Line 1\n<script>x</script>')
    expect(html).not.toContain('<a href')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<br>')
  })

  it('derives a stable key for identical content, and a different one per client key', () => {
    const base = { adminUserId: 'a1', title: 'T', message: 'M', audience: 'active', sendEmail: false }
    expect(broadcastKey(base).key).toBe(broadcastKey(base).key)
    expect(broadcastKey(base).derived).toBe(true)
    expect(broadcastKey({ ...base, clientKey: 'k1' }).key).not.toBe(broadcastKey({ ...base, clientKey: 'k2' }).key)
    expect(broadcastKey({ ...base, clientKey: 'k1' }).derived).toBe(false)
  })
})
