/**
 * Waafi API_PURCHASE (direct wallet charge): request outcome and wallet
 * number handling. Pure, no network.
 *
 * Guards the bug where checkout called a Waafi endpoint and request format
 * that do not exist (HTTP 404 on /PaymentGateway/api), so no Waafi payment
 * could ever be taken.
 */
import { describe, it, expect } from 'bun:test'
import { interpretWaafiPurchase, normaliseWaafiPhone } from '@/lib/waafi'

describe('normaliseWaafiPhone', () => {
  it('accepts international numbers in common spellings', () => {
    expect(normaliseWaafiPhone('252612345678')).toBe('252612345678')
    expect(normaliseWaafiPhone('+252 61 234 5678')).toBe('252612345678')
    expect(normaliseWaafiPhone('00252-61-234-5678')).toBe('252612345678')
  })

  it('adds the Somali country code to a bare local mobile number', () => {
    expect(normaliseWaafiPhone('612345678')).toBe('252612345678')
    expect(normaliseWaafiPhone('0612345678')).toBe('252612345678')
    expect(normaliseWaafiPhone('771234567')).toBe('252771234567')
  })

  it('rejects anything that is not a phone number', () => {
    expect(normaliseWaafiPhone('')).toBeNull()
    expect(normaliseWaafiPhone('abc')).toBeNull()
    expect(normaliseWaafiPhone('12345')).toBeNull()
    expect(normaliseWaafiPhone('2526123456789012345')).toBeNull()
    expect(normaliseWaafiPhone(undefined)).toBeNull()
    expect(normaliseWaafiPhone(612345678 as unknown as string)).toBeNull()
  })
})

describe('interpretWaafiPurchase', () => {
  it('is paid only when the request succeeded AND the transaction is approved', () => {
    const r = interpretWaafiPurchase({
      responseCode: '2001',
      errorCode: '0',
      responseMsg: 'RCS_SUCCESS',
      params: { state: 'APPROVED', transactionId: '1268666', txAmount: '10.0' },
    })
    expect(r.status).toBe('completed')
    expect(r.transactionId).toBe('1268666')
    expect(r.amount).toBe(10)
  })

  it('compares the state case-insensitively', () => {
    expect(interpretWaafiPurchase({ responseCode: '2001', params: { state: 'approved' } }).status).toBe('completed')
  })

  it('never reports a payment from responseCode 2001 alone', () => {
    expect(interpretWaafiPurchase({ responseCode: '2001', responseMsg: 'RCS_SUCCESS' }).status).toBe('unknown')
    expect(interpretWaafiPurchase({ responseCode: '2001', params: { state: 'PENDING' } }).status).toBe('failed')
  })

  it('treats a refusal as failed with a customer-safe message', () => {
    const cancelled = interpretWaafiPurchase({ responseCode: '5306', responseMsg: 'RCS_HPP_USERACTION_CANCELLED' })
    expect(cancelled.status).toBe('failed')
    expect(cancelled.error).toMatch(/cancelled or declined/i)

    const timeout = interpretWaafiPurchase({ responseCode: '5309', responseMsg: 'RCS_HPP_USERACTION_TIMEOUT' })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toMatch(/in time/i)

    const declined = interpretWaafiPurchase({ responseCode: '2001', params: { state: 'DECLINED' } })
    expect(declined.status).toBe('failed')
  })

  it('does not leak merchant credential problems to the customer', () => {
    const r = interpretWaafiPurchase({ responseCode: '5301', responseMsg: 'RCS_INVALID_HPPKEY' })
    expect(r.status).toBe('failed')
    expect(r.error).not.toMatch(/HPPKEY/i)
    expect(r.error).toMatch(/temporarily unavailable/i)
  })
})
