import { describe, expect, it } from 'bun:test'
import { shortVersion } from '@/lib/software-version'

describe('shortVersion', () => {
  it('takes the number out of docker --version', () => {
    expect(shortVersion('Docker version 29.10.0, build fdd4b8e')).toBe('29.10.0')
  })

  it('keeps the v of caddy version and drops the hash', () => {
    expect(shortVersion('v2.11.9 h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=')).toBe('v2.11.9')
  })

  it('falls back to the first word when there is no number', () => {
    expect(shortVersion('  installed  ')).toBe('installed')
  })
})
