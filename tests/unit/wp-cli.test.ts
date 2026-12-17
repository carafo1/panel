/**
 * WP-CLI in WordPress containers (lib/vps/wp-cli). The scripts were also run
 * against a throwaway wordpress:php8.2-apache container on a real server:
 * download + checksum, idempotent second run, `wp` as root and as www-data,
 * and the default --path.
 */
import { describe, it, expect } from 'bun:test'
import {
  WP_CLI_SHA512,
  WP_CLI_URL,
  WP_CLI_VERSION,
  CONTAINER_PHAR,
  hostInstallScript,
  containerInstallScript,
  wpWrapperScript,
} from '@/lib/vps/wp-cli'

describe('WP-CLI for WordPress containers', () => {
  it('downloads one pinned release and uses it only when the checksum matches', () => {
    expect(WP_CLI_URL).toBe(`https://github.com/wp-cli/wp-cli/releases/download/v${WP_CLI_VERSION}/wp-cli-${WP_CLI_VERSION}.phar`)
    expect(WP_CLI_SHA512).toMatch(/^[0-9a-f]{128}$/)
    const s = hostInstallScript()
    expect(s).toContain('sha512sum -c')
    // The download goes to a temporary name; a mismatch deletes it and fails.
    expect(s).toMatch(/\.download.*sha512sum -c --status; then mv -f/s)
    expect(s).toContain('checksum-mismatch; exit 1')
  })

  it('the wrapper runs as www-data, keeps every argument and defaults the path', () => {
    const w = wpWrapperScript()
    expect(w.startsWith('#!/bin/sh\n')).toBe(true)
    expect(w).toContain(`su -s /bin/sh www-data -c 'exec /usr/local/bin/wp "$@"' -- wp "$@"`)
    expect(w).toContain('--path=/var/www/html "$@"')
    expect(w).toContain(`PHAR=${CONTAINER_PHAR}`)
    expect(w).not.toContain('--allow-root')
  })

  it('copies into a container only when this version is missing, and quotes the name', () => {
    const s = containerInstallScript("site'; rm -rf /")
    expect(s.startsWith(`if docker exec 'site'\\''; rm -rf /'`)).toBe(true)
    expect(s).toContain('echo present; exit 0')
    expect(s).toContain(`:${CONTAINER_PHAR}`)
  })
})
