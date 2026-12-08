/**
 * Account security rules that need no database: the shared password policy,
 * email/name normalisation, TOTP time steps (replay protection), notification
 * preference decisions, notification grouping, email-link handling, the
 * email-normalisation plan and the Arabic switch.
 */
import { describe, it, expect } from 'bun:test'
import {
  passwordProblem,
  isCommonPassword,
  normalizeEmail,
  isValidEmail,
  cleanName,
  NAME_MAX_LENGTH,
} from '@/lib/password-policy'
import { generateSecret, generateTokenAt, matchTotpStep } from '@/lib/totp'
import {
  categoryFromLink,
  allowsInApp,
  allowsEmail,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from '@/lib/notifications'
import { groupNotifications, groupKey } from '@/components/notifications/notification-center'
import { takeLinkTokens } from '@/components/auth/use-email-links'
import { planEmailNormalization } from '../../scripts/normalize-emails'
import { servedLocale, arabicEnabled } from '@/i18n/config'

describe('password policy (register, change, reset, client)', () => {
  it('requires 8+ characters with letters and numbers', () => {
    expect(passwordProblem('')).not.toBeNull()
    expect(passwordProblem('ab1')).toMatch(/at least 8/)
    expect(passwordProblem('abcdefghij')).toMatch(/letters and numbers/)
    expect(passwordProblem('1234567890')).toMatch(/letters and numbers/)
    expect(passwordProblem('blue-Kettle-42')).toBeNull()
  })
  it('rejects very common passwords and trivial variants', () => {
    for (const p of ['password1', 'Password123', 'qwerty123', 'Welcome2026!', 'abc12345', 'letmein1', 'aaaa1111']) {
      expect({ p, problem: passwordProblem(p) }).toEqual({ p, problem: expect.stringMatching(/too common/) })
    }
    expect(isCommonPassword('river-stone-7')).toBe(false)
  })
  it('rejects non-strings and overlong input', () => {
    expect(passwordProblem(['password1'])).not.toBeNull()
    expect(passwordProblem(12345678)).not.toBeNull()
    expect(passwordProblem('a1'.repeat(40))).toMatch(/at most/)
  })
})

describe('emails are case-insensitive', () => {
  it('normalises to trimmed lower-case', () => {
    expect(normalizeEmail('  Foo.Bar@Example.COM ')).toBe('foo.bar@example.com')
    expect(normalizeEmail(['a@b.c'])).toBe('')
    expect(normalizeEmail(undefined)).toBe('')
  })
  it('validates format and length', () => {
    expect(isValidEmail('a@b.co')).toBe(true)
    expect(isValidEmail('not-an-email')).toBe(false)
    expect(isValidEmail(`${'a'.repeat(250)}@b.co`)).toBe(false)
  })
})

describe('profile / team name validation', () => {
  it('rejects non-strings instead of crashing (name=["a"] was a 500)', () => {
    expect(cleanName(['a'])).toEqual({ ok: false, error: 'Name must be text.' })
    expect(cleanName({ a: 1 }).ok).toBe(false)
    expect(cleanName(42).ok).toBe(false)
  })
  it('trims, requires a value and caps the length at 100', () => {
    expect(cleanName('  Ada  ')).toEqual({ ok: true, value: 'Ada' })
    expect(cleanName('   ').ok).toBe(false)
    expect(cleanName('x'.repeat(NAME_MAX_LENGTH)).ok).toBe(true)
    expect(cleanName('x'.repeat(NAME_MAX_LENGTH + 1)).ok).toBe(false)
    expect(cleanName('Team\u0000Name', 'Team name')).toEqual({ ok: true, value: 'TeamName' })
  })
})

describe('TOTP time steps (replay protection)', () => {
  const secret = generateSecret()
  const now = 1_800_000_000 // fixed instant, seconds
  const step = Math.floor(now / 30)

  it('maps a valid code to its 30-second step, within ±1 step', () => {
    expect(matchTotpStep(generateTokenAt(secret, now), secret, now)).toBe(step)
    expect(matchTotpStep(generateTokenAt(secret, now - 30), secret, now)).toBe(step - 1)
    expect(matchTotpStep(generateTokenAt(secret, now + 30), secret, now)).toBe(step + 1)
  })
  it('rejects codes outside the window and malformed input', () => {
    expect(matchTotpStep(generateTokenAt(secret, now - 120), secret, now)).toBeNull()
    expect(matchTotpStep('12345', secret, now)).toBeNull()
    expect(matchTotpStep('abcdef', secret, now)).toBeNull()
  })
  it('lets a caller refuse a code whose step is not newer than the last accepted one', () => {
    const code = generateTokenAt(secret, now)
    const first = matchTotpStep(code, secret, now)!
    // verifyTotpOnce stores `first`; the same code 10 s later maps to the same step → refused.
    const again = matchTotpStep(code, secret, now + 10)!
    expect(again <= first).toBe(true)
  })
})

describe('notification preferences', () => {
  it('infers the category from the panel link', () => {
    expect(categoryFromLink('/?tab=billing')).toBe('billing')
    expect(categoryFromLink('/?tab=monitoring')).toBe('monitoring')
    expect(categoryFromLink('/?tab=hosting&project=abc')).toBe('deployment')
    expect(categoryFromLink('/?tab=domains')).toBe('domain')
    expect(categoryFromLink('/?tab=teams')).toBe('team')
    expect(categoryFromLink(undefined)).toBe('account')
    expect(categoryFromLink('/?tab=support')).toBe('account')
  })
  it('honours switches but keeps security/account mandatory', () => {
    const off = Object.fromEntries(Object.keys(DEFAULT_NOTIFICATION_PREFERENCES).map((k) => [k, false])) as typeof DEFAULT_NOTIFICATION_PREFERENCES
    for (const c of ['deployment', 'domain', 'billing', 'monitoring', 'team'] as const) expect(allowsInApp(off, c)).toBe(false)
    expect(allowsInApp(off, 'security')).toBe(true)
    expect(allowsInApp(off, 'account')).toBe(true)
    expect(allowsEmail(off, 'deployment')).toBe(false)
    expect(allowsEmail(off, 'monitoring')).toBe(false)
    // Billing receipts/failures and security notices are always emailed.
    expect(allowsEmail(off, 'billing')).toBe(true)
    expect(allowsEmail(off, 'security')).toBe(true)
    expect(allowsInApp(DEFAULT_NOTIFICATION_PREFERENCES, 'deployment')).toBe(true)
  })
})

describe('notification centre grouping', () => {
  const n = (id: string, title: string, minutesAgo: number, read = false) => ({
    id,
    title,
    message: '',
    type: 'info',
    read,
    link: '/?tab=monitoring',
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  })
  it('collapses repeated down/up alerts for one site into one entry with a count', () => {
    const list = [n('1', 'Shop is back up', 1), n('2', 'Shop is down', 2), n('3', 'Blog is down', 3), n('4', 'Shop is back up', 4, true), n('5', 'Shop is down', 5, true)]
    const groups = groupNotifications(list)
    expect(groups).toHaveLength(2)
    expect(groups[0].latest.id).toBe('1')
    expect(groups[0].items.map((i) => i.id)).toEqual(['1', '2', '4', '5'])
    expect(groups[0].unread).toBe(2)
    expect(groups[1].items.map((i) => i.id)).toEqual(['3'])
    expect(groupKey({ title: 'Shop is down', link: '/?tab=monitoring' })).toBe(groupKey({ title: 'Shop is back up', link: '/?tab=monitoring' }))
  })
})

describe('email links are read once and removed from the URL', () => {
  it('extracts the tokens and returns the cleaned URL', () => {
    const r = takeLinkTokens('https://panel.example/?verify_token=abc&tab=billing#x')
    expect(r.tokens).toEqual({ verify_token: 'abc' })
    expect(r.cleanUrl).toBe('/?tab=billing#x')
  })
  it('handles invites and email changes, and leaves clean URLs alone', () => {
    expect(takeLinkTokens('https://p.example/?team_invite=t1&email_change=t2').tokens).toEqual({ team_invite: 't1', email_change: 't2' })
    expect(takeLinkTokens('https://p.example/?tab=teams').cleanUrl).toBeNull()
    // An empty token is still removed but not used.
    const empty = takeLinkTokens('https://p.example/?verify_token=')
    expect(empty.tokens).toEqual({})
    expect(empty.cleanUrl).toBe('/')
  })
})

describe('scripts/normalize-emails plan', () => {
  it('lower-cases unique addresses and reports collisions without touching them', () => {
    const plan = planEmailNormalization([
      { id: 'a', email: 'Alice@Example.com' },
      { id: 'b', email: 'bob@example.com' },
      { id: 'c', email: 'Carol@x.io' },
      { id: 'd', email: 'carol@x.io' },
    ])
    expect(plan.updates).toEqual([{ id: 'a', from: 'Alice@Example.com', to: 'alice@example.com' }])
    expect(plan.collisions).toHaveLength(1)
    expect(plan.collisions[0].normalized).toBe('carol@x.io')
    expect(plan.collisions[0].accounts.map((x) => x.id).sort()).toEqual(['c', 'd'])
  })
})

describe('Arabic is off until translated', () => {
  it('serves English unless NEXT_PUBLIC_ENABLE_ARABIC=true', () => {
    const saved = process.env.NEXT_PUBLIC_ENABLE_ARABIC
    try {
      delete process.env.NEXT_PUBLIC_ENABLE_ARABIC
      expect(arabicEnabled()).toBe(false)
      expect(servedLocale('ar')).toBe('en')
      process.env.NEXT_PUBLIC_ENABLE_ARABIC = 'true'
      expect(servedLocale('ar')).toBe('ar')
      expect(servedLocale('en')).toBe('en')
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_ENABLE_ARABIC
      else process.env.NEXT_PUBLIC_ENABLE_ARABIC = saved
    }
  })
})
