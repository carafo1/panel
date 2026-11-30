/**
 * A redeploy must keep the Laravel APP_KEY: rotating it signed every user out
 * and made encrypted data unreadable.
 */
import { describe, expect, test } from 'bun:test'
import { generateLaravelEnv } from '../../src/lib/vps/laravel-env'

const project = { name: 'Shop', databaseHost: null, databaseName: null, databaseUser: null }
const KEY = 'base64:' + 'A'.repeat(43) + '='

describe('generateLaravelEnv APP_KEY', () => {
  test('keeps an existing key', () => {
    expect(generateLaravelEnv(project, 'shop.example', '', KEY)).toContain(`\nAPP_KEY=${KEY}\n`)
  })
  test('leaves it empty for a first deploy (artisan then generates one)', () => {
    expect(generateLaravelEnv(project, 'shop.example')).toContain('\nAPP_KEY=\n')
  })
  test('ignores a value that is not a Laravel key', () => {
    expect(generateLaravelEnv(project, 'shop.example', '', 'x\nDB_HOST=evil')).toContain('\nAPP_KEY=\n')
  })
})
