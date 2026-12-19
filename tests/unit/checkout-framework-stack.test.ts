/**
 * The framework chosen when buying hosting (plan checkout dialog and the
 * first-run setup wizard) decides which stack the site is built on.
 * PHP was missing from both pickers; this pins that "php" builds a PHP site.
 */
import { describe, it, expect } from 'bun:test'
import { frameworkToStack } from '@/lib/provision-on-payment'

describe('frameworkToStack', () => {
  it('builds PHP sites on the PHP stack', () => {
    expect(frameworkToStack('php')).toBe('php')
    expect(frameworkToStack('PHP')).toBe('php')
    expect(frameworkToStack('laravel')).toBe('php')
  })

  it('keeps the other picker choices on their stacks', () => {
    expect(frameworkToStack('nextjs')).toBe('nodejs')
    expect(frameworkToStack('react')).toBe('nodejs')
    expect(frameworkToStack('node')).toBe('nodejs')
    expect(frameworkToStack('nodejs')).toBe('nodejs')
    expect(frameworkToStack('wordpress')).toBe('wordpress')
    expect(frameworkToStack(undefined)).toBe('nodejs')
  })
})
