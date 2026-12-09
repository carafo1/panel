/**
 * Pure rules behind the operator console: who counts as an operator, where
 * old tab names land, MRR per currency, note validation.
 */
import { describe, it, expect } from 'bun:test'
import { isOperator, isSuperAdmin, roleLabel } from '@/lib/roles'
import { toSection, OPERATOR_SECTIONS } from '@/components/operator/operator-nav'
import { mrrByCurrency, validateNoteBody, NOTE_MAX_LENGTH } from '@/lib/operator-customers'

describe('isOperator', () => {
  it('treats admin AND super_admin as operators (dashboard-layout once missed super_admin)', () => {
    expect(isOperator('admin')).toBe(true)
    expect(isOperator('super_admin')).toBe(true)
    for (const r of ['user', 'client', '', null, undefined, 'Admin', 'superadmin']) expect(isOperator(r)).toBe(false)
    expect(isSuperAdmin('super_admin')).toBe(true)
    expect(isSuperAdmin('admin')).toBe(false)
    expect(roleLabel('super_admin')).toBe('Super admin')
    expect(roleLabel('user')).toBe('Customer')
  })
})

describe('toSection', () => {
  it('keeps console sections and maps customer-app tabs and old links', () => {
    for (const s of OPERATOR_SECTIONS) expect(toSection(s.id).section).toBe(s.id)
    expect(toSection('overview').section).toBe('dashboard')
    expect(toSection('admin').section).toBe('dashboard')
    expect(toSection('hosting').section).toBe('websites')
    expect(toSection('provisioning')).toEqual({ section: 'infrastructure', sub: 'provisioning' })
    expect(toSection('billing').section).toBe('billing')
    expect(toSection('nonsense').section).toBe('dashboard')
    expect(toSection(null).section).toBe('dashboard')
  })

  it('has the twelve sections in the agreed order', () => {
    expect(OPERATOR_SECTIONS.map((s) => s.label)).toEqual([
      'Dashboard', 'Customers', 'Websites', 'Domains', 'Email', 'Billing',
      'Infrastructure', 'Support', 'Content', 'Security & audit', 'Admin team', 'Settings',
    ])
  })
})

describe('mrrByCurrency', () => {
  const sub = (status: string, price: number, billingCycle: string, currency: string | null) => ({
    status,
    plan: { price, billingCycle, currency },
  })
  it('normalises cycles to a month, keeps currencies apart and skips non-live and lifetime plans', () => {
    expect(
      mrrByCurrency([
        sub('active', 10, 'monthly', 'USD'),
        sub('trialing', 120, 'annual', 'usd'),
        sub('active', 30, 'quarterly', 'EUR'),
        sub('cancelled', 99, 'monthly', 'USD'),
        sub('past_due', 99, 'monthly', 'USD'),
        sub('active', 500, 'lifetime', 'USD'),
        sub('active', 7, 'monthly', null),
      ])
    ).toEqual([
      { currency: 'USD', amount: 27 },
      { currency: 'EUR', amount: 10 },
    ])
    expect(mrrByCurrency([])).toEqual([])
  })
})

describe('validateNoteBody', () => {
  it('trims, refuses empty and oversized notes', () => {
    expect(validateNoteBody('  hello  ')).toEqual({ ok: true, text: 'hello' })
    expect(validateNoteBody('   ').ok).toBe(false)
    expect(validateNoteBody(42).ok).toBe(false)
    expect(validateNoteBody(undefined).ok).toBe(false)
    expect(validateNoteBody('x'.repeat(NOTE_MAX_LENGTH)).ok).toBe(true)
    expect(validateNoteBody('x'.repeat(NOTE_MAX_LENGTH + 1)).ok).toBe(false)
  })
})
