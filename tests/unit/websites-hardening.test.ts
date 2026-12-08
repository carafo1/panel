/**
 * tests/unit/websites-hardening.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Pure rules behind the websites / backups / website-email fixes:
 * backup tar exit handling, the docker inspect template, the any-depth web
 * block list, cron validation, website mailbox limits and states, Apache/PHP
 * and MariaDB sizing, wp-config keys, import leftovers, upload staging and
 * content checks, server choice, and the delete confirmation.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect } from 'bun:test'

import {
  buildBackupTarCommand,
  interpretTarExit,
  backupTimeoutMs,
  isUnusableBackup,
  BACKUP_TAR_EXCLUDES,
} from '../../src/lib/vps/backup-tar'
import { CONTAINER_STATUS_TEMPLATE, parseContainerStatusLine } from '../../src/lib/vps/deployer'
import { isBlockedWebPath, BLOCKED_ANY_DEPTH_CADDY } from '../../src/lib/vps/proxy'
import {
  validateCronSchedule,
  validateCronCommand,
  validateCronDescription,
  cronMinimumIntervalMinutes,
  CronInputError,
} from '../../src/lib/vps/cron'
import {
  decideWebsiteMailbox,
  mailboxState,
  parseQuotaBytes,
  quotaBytesToMB,
  isDomainAlreadyThere,
  GB,
} from '../../src/lib/vps/website-mailbox-policy'
import {
  preforkSizing,
  phpMemoryLimitMB,
  apacheTuningConf,
  sitePhpIni,
  effectiveSiteRamMB,
  mariadbEngineArgs,
} from '../../src/lib/vps/php-sizing'
import { parseWpSalts, renderWpSalts, WP_SALT_NAMES } from '../../src/lib/vps/wp-salts'
import { isTopLevelLeftover, isHostMuPlugin, importReferenceDir } from '../../src/lib/migration/leftovers'
import { stagingRefusal, payloadMatchesExtension } from '../../src/lib/migration/uploads'
import { chooseServer, freeResources, type ServerCandidate } from '../../src/lib/vps/server-capacity'
import { deleteConfirmationMatches, canDeleteWebsite } from '../../src/lib/vps/site-delete'
import { validateIpAddress } from '../../src/lib/vps/security'
import { buildParallelWpScript } from '../../src/lib/vps/wordpress'

// ─── Backups ────────────────────────────────────────────────────────────────

describe('backup tar', () => {
  it('treats exit 1 ("file changed as we read it") as success with a warning', () => {
    const r = interpretTarExit(1, 'tar: ./wp-content/cache/x: file changed as we read it\nTAR_EXIT=1')
    expect(r.ok).toBe(true)
    expect(r.warning).toBe(true)
  })
  it('treats exit 0 as success and exit 2 as failure', () => {
    expect(interpretTarExit(0, 'TAR_EXIT=0')).toEqual({ ok: true, warning: false, detail: '' })
    const bad = interpretTarExit(2, 'tar: Cannot open: No such file\nTAR_EXIT=2')
    expect(bad.ok).toBe(false)
    expect(bad.detail).toContain('Cannot open')
  })
  it('prefers the TAR_EXIT marker over the transport exit code', () => {
    expect(interpretTarExit(1, 'TAR_EXIT=0').warning).toBe(false)
    expect(interpretTarExit(0, 'TAR_EXIT=2').ok).toBe(false)
    expect(interpretTarExit(null, '').ok).toBe(false)
  })
  it('uses GNU flags only with GNU tar and excludes cache folders', () => {
    const cmd = buildBackupTarCommand('/b/x.tar.gz', '/opt/site')
    expect(cmd).toContain("grep -q 'GNU tar'")
    expect(cmd).toContain('--warning=no-file-changed')
    expect(cmd).toContain('--ignore-failed-read')
    expect(cmd).toContain("--exclude='wp-content/cache/*'")
    expect(cmd).toContain("--exclude='wp-content/litespeed/*'")
    expect(cmd).toContain('TAR_EXIT=$TAR_EXIT')
    expect(BACKUP_TAR_EXCLUDES.length).toBeGreaterThan(3)
  })
  it('scales the timeout with the size, capped below the backup lock', () => {
    expect(backupTimeoutMs(0)).toBe(5 * 60 * 1000)
    expect(backupTimeoutMs(3 * 1024 ** 3)).toBeGreaterThan(backupTimeoutMs(300 * 1024 ** 2))
    expect(backupTimeoutMs(10_000 * 1024 ** 3)).toBe(110 * 60 * 1000)
  })
  it('marks failed and empty backups unusable', () => {
    expect(isUnusableBackup({ status: 'failed', sizeBytes: 100 })).toBe(true)
    expect(isUnusableBackup({ status: 'completed', sizeBytes: 0 })).toBe(true)
    expect(isUnusableBackup({ status: 'partial', sizeBytes: 5000 })).toBe(false)
  })
})

// ─── Container status ──────────────────────────────────────────────────────

describe('docker inspect template', () => {
  it('guards Health and unbound ports', () => {
    expect(CONTAINER_STATUS_TEMPLATE).toContain('{{if .State.Health}}{{.State.Health.Status}}{{end}}')
    expect(CONTAINER_STATUS_TEMPLATE).toContain('{{if $conf}}')
    expect(CONTAINER_STATUS_TEMPLATE).not.toMatch(/\|\{\{\.State\.Health\.Status\}\}\|/)
  })
  it('parses a container without a healthcheck (live output shape)', () => {
    const s = parseContainerStatusLine('abc123|/deployhub-site|running||wordpress:php8.2-apache|80/tcp->30000 |2026-12-01T10:00:00Z')
    expect(s).not.toBeNull()
    expect(s!.state).toBe('running')
    expect(s!.status).toBe('running')
    expect(s!.name).toBe('deployhub-site')
    expect(s!.ports).toEqual(['80/tcp->30000'])
  })
  it('includes health when present and rejects garbage', () => {
    expect(parseContainerStatusLine('id|/n|running|healthy|img| |t')!.status).toBe('running (healthy)')
    expect(parseContainerStatusLine('')).toBeNull()
    expect(parseContainerStatusLine('Template parsing error: map has no entry for key "Health"')).toBeNull()
  })
})

// ─── Web block list ────────────────────────────────────────────────────────

describe('web block list (any depth)', () => {
  it.each([
    '/wp-config.php.imported',
    '/sub/dir/wp-config.php.bak',
    '/backup.zip',
    '/old/site.tar.gz',
    '/x/y.tgz',
    '/dump.sql',
    '/dump.SQL',
    '/a/b/site.wpress',
    '/archive.daf',
    '/index.php.bak',
    '/file.bk',
    '/wp-content/ai1wm-backups/site.wpress',
    '/wp-content/ai1wm-backups/',
    '/wp-content/updraft/backup_db.gz',
    '/backups-dup-lite/installer.php',
    '/.git/config',
    '/deep/.git/HEAD',
    '/.env',
    '/app/.env.production',
    '/monarx-analyzer.php',
    '/wp-content/monarx-analyzer.php',
  ])('blocks %s', (p) => {
    expect(isBlockedWebPath(p)).toBe(true)
  })
  it.each(['/', '/index.php', '/wp-content/uploads/photo.jpg', '/wp-login.php', '/style.css', '/environment.html', '/gitignore-guide'])(
    'serves %s',
    (p) => {
      expect(isBlockedWebPath(p)).toBe(false)
    }
  )
  it('is case-insensitive in Caddy and has no whitespace (one Caddyfile token)', () => {
    expect(BLOCKED_ANY_DEPTH_CADDY.startsWith('(?i)')).toBe(true)
    expect(/\s/.test(BLOCKED_ANY_DEPTH_CADDY)).toBe(false)
    expect(BLOCKED_ANY_DEPTH_CADDY).not.toMatch(/[{}]/)
  })
})

// ─── Cron ──────────────────────────────────────────────────────────────────

describe('cron validation', () => {
  it('accepts normal schedules', () => {
    for (const e of ['*/5 * * * *', '0 3 * * *', '15,45 * * * 1-5', '@daily', '@hourly', '0 0 1 1 7']) {
      expect(validateCronSchedule(e)).toEqual({ ok: true, message: 'Valid cron expression' })
    }
  })
  it('rejects out-of-range values', () => {
    for (const e of ['61 * * * *', '0 24 * * *', '0 0 32 * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8', '5-1 * * * *', '*/0 * * * *']) {
      expect(validateCronSchedule(e).ok).toBe(false)
    }
  })
  it('enforces the 5-minute minimum interval', () => {
    expect(validateCronSchedule('* * * * *').ok).toBe(false)
    expect(validateCronSchedule('*/2 * * * *').ok).toBe(false)
    expect(validateCronSchedule('0,1 * * * *').ok).toBe(false)
    expect(cronMinimumIntervalMinutes('0,55 * * * *')).toBe(5)
    expect(cronMinimumIntervalMinutes('30 2 * * *')).toBe(60)
  })
  it('caps the command at 2 KB and refuses control characters', () => {
    expect(validateCronCommand('  php artisan schedule:run  ')).toBe('php artisan schedule:run')
    expect(() => validateCronCommand('echo a\necho b')).toThrow(CronInputError)
    expect(() => validateCronCommand('echo a\rb')).toThrow(CronInputError)
    expect(() => validateCronCommand('x'.repeat(2049))).toThrow(CronInputError)
    expect(() => validateCronCommand('')).toThrow(CronInputError)
    expect(() => validateCronCommand(42)).toThrow(CronInputError)
  })
  it('caps the description', () => {
    expect(validateCronDescription('  nightly  ')).toBe('nightly')
    expect(validateCronDescription('')).toBeNull()
    expect(() => validateCronDescription('d'.repeat(201))).toThrow(CronInputError)
    expect(() => validateCronDescription('a\nb')).toThrow(CronInputError)
  })
})

// ─── Website mailboxes ─────────────────────────────────────────────────────

describe('website mailbox policy', () => {
  const plan = { name: 'Starter', maxEmailAccounts: 2, emailStoragePerMailboxGB: 5, emailTotalStorageGB: 8 }
  it('enforces the number of email accounts', () => {
    const r = decideWebsiteMailbox({ plan, existingCount: 2, allocatedBytes: 0, quotaBytes: GB })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(403)
    expect(decideWebsiteMailbox({ plan, existingCount: 2, allocatedBytes: 0, quotaBytes: GB, resize: true }).ok).toBe(true)
  })
  it('enforces per-mailbox and total storage', () => {
    expect(decideWebsiteMailbox({ plan, existingCount: 0, allocatedBytes: 0, quotaBytes: 6 * GB }).ok).toBe(false)
    expect(decideWebsiteMailbox({ plan, existingCount: 1, allocatedBytes: 5 * GB, quotaBytes: 4 * GB }).ok).toBe(false)
    expect(decideWebsiteMailbox({ plan, existingCount: 1, allocatedBytes: 5 * GB, quotaBytes: 3 * GB }).ok).toBe(true)
  })
  it('falls back to the disk allowance for total storage and allows no plan', () => {
    expect(decideWebsiteMailbox({ plan: { diskMB: 1024 }, existingCount: 0, allocatedBytes: 0, quotaBytes: 2 * GB }).ok).toBe(false)
    expect(decideWebsiteMailbox({ plan: null, existingCount: 99, allocatedBytes: 0, quotaBytes: 10 * GB }).ok).toBe(true)
    expect(decideWebsiteMailbox({ plan: null, existingCount: 0, allocatedBytes: 0, quotaBytes: 51 * GB }).ok).toBe(false)
  })
  it('handles quotas of 2 GB and more (no 32-bit overflow) and parses input', () => {
    expect(quotaBytesToMB(BigInt(3 * GB))).toBe(3072)
    expect(quotaBytesToMB(5 * GB)).toBe(5120)
    expect(parseQuotaBytes(undefined)).toBe(GB)
    expect(parseQuotaBytes(4 * GB)).toBe(4 * GB)
    expect(parseQuotaBytes(-1)).toBeNull()
    expect(parseQuotaBytes('abc')).toBeNull()
  })
  it('shows a mailbox the mail server never created as pending', () => {
    expect(mailboxState({ mailcowId: null, active: true })).toBe('pending')
    expect(mailboxState({ mailcowId: 'a@b.c', active: true })).toBe('active')
    expect(mailboxState({ mailcowId: 'a@b.c', active: false })).toBe('disabled')
  })
  it('only ignores "domain already exists" from the mail server', () => {
    expect(isDomainAlreadyThere('domain_exists, example.com')).toBe(true)
    expect(isDomainAlreadyThere('Mail server not configured')).toBe(false)
    expect(isDomainAlreadyThere('Mailcow API 502: Bad Gateway')).toBe(false)
  })
})

// ─── Apache / PHP / MariaDB sizing ─────────────────────────────────────────

describe('PHP and Apache sizing', () => {
  it('sizes MaxRequestWorkers from RAM: floor((RAM-200)/70), 4..40', () => {
    expect(preforkSizing(1024).maxRequestWorkers).toBe(11)
    expect(preforkSizing(512).maxRequestWorkers).toBe(4)
    expect(preforkSizing(256).maxRequestWorkers).toBe(4)
    expect(preforkSizing(2048).maxRequestWorkers).toBe(26)
    expect(preforkSizing(16384).maxRequestWorkers).toBe(40)
    expect(preforkSizing(null).maxRequestWorkers).toBe(11)
    const s = preforkSizing(1024)
    expect(s.serverLimit).toBe(s.maxRequestWorkers)
    expect([s.startServers, s.minSpareServers, s.maxSpareServers, s.maxConnectionsPerChild]).toEqual([2, 2, 4, 500])
  })
  it('keeps PHP memory_limit at 256M by default and scales it', () => {
    expect(phpMemoryLimitMB(1024)).toBe(256)
    expect(phpMemoryLimitMB(512)).toBe(192)
    expect(phpMemoryLimitMB(4096)).toBe(384)
    expect(phpMemoryLimitMB(8192)).toBe(512)
    expect(sitePhpIni(1024)).toContain('memory_limit = 256M')
    expect(sitePhpIni(1024)).toContain('upload_max_filesize = 256M')
  })
  it('writes a prefork block Apache reads after the image defaults', () => {
    const conf = apacheTuningConf(1024)
    expect(conf).toContain('<IfModule mpm_prefork_module>')
    expect(conf).toContain('MaxRequestWorkers 11')
    expect(conf).toContain('ServerLimit 11')
    expect(conf).toContain('MaxConnectionsPerChild 500')
    expect(conf).toContain('Timeout 60')
    expect(conf).toContain('KeepAliveTimeout 3')
  })
  it('clamps the effective RAM to half the host', () => {
    expect(effectiveSiteRamMB(8192, 8)).toBe(4096)
    expect(effectiveSiteRamMB(null, null)).toBe(1024)
  })
  it('sizes MariaDB caches to a 256 MB container', () => {
    const args = mariadbEngineArgs(256, true)
    const mb = (flag: string) => Number(args.find((a) => a.startsWith(flag))!.split('=')[1].replace('M', ''))
    const total =
      mb('--innodb-buffer-pool-size') + mb('--key-buffer-size') + mb('--aria-pagecache-buffer-size') + mb('--innodb-log-buffer-size')
    expect(total).toBeLessThan(160)
    expect(args).toContain('--performance-schema=OFF')
    expect(mariadbEngineArgs(1024, false).some((a) => a.startsWith('--aria'))).toBe(false)
  })
})

// ─── wp-config keys ────────────────────────────────────────────────────────

describe('wp-config keys and salts', () => {
  it('generates all eight, unique and PHP-safe', () => {
    const php = renderWpSalts()
    const parsed = parseWpSalts(php)
    expect(Object.keys(parsed).sort()).toEqual([...WP_SALT_NAMES].sort())
    expect(new Set(Object.values(parsed)).size).toBe(8)
    expect(php).not.toMatch(/\\/)
  })
  it('keeps existing keys and fills only the missing ones', () => {
    const existing = `define('AUTH_KEY', '${'k'.repeat(64)}');\ndefine( 'NONCE_SALT' , '${'n'.repeat(64)}' );`
    const parsed = parseWpSalts(existing)
    expect(parsed.AUTH_KEY).toBe('k'.repeat(64))
    expect(parsed.NONCE_SALT).toBe('n'.repeat(64))
    const out = parseWpSalts(renderWpSalts(parsed))
    expect(out.AUTH_KEY).toBe('k'.repeat(64))
    expect(out.SECURE_AUTH_KEY).toBeDefined()
  })
  it('ignores the sample placeholder', () => {
    expect(parseWpSalts("define('AUTH_KEY', 'put your unique phrase here');").AUTH_KEY).toBeUndefined()
  })
})

// ─── Import leftovers, uploads ─────────────────────────────────────────────

describe('import leftovers', () => {
  it('finds archives, dumps and config copies in the web root', () => {
    for (const n of ['backup.zip', 'site.tar.gz', 'db.sql', 'db.sql.gz', 'x.wpress', 'y.daf', 'wp-config.php.bak', 'wp-config.php.imported', 'a.bk']) {
      expect(isTopLevelLeftover(n)).toBe(true)
    }
    for (const n of ['index.php', 'wp-config.php', '.htaccess', 'robots.txt', 'dir/x.zip']) {
      expect(isTopLevelLeftover(n)).toBe(false)
    }
  })
  it('recognises other hosts must-use plugins', () => {
    for (const n of ['hostinger-auto-updates.php', 'hostinger-preview-domain.php', 'kinsta-mu-plugins', 'gd-system-plugin.php', 'endurance-page-cache.php']) {
      expect(isHostMuPlugin(n)).toBe(true)
    }
    expect(isHostMuPlugin('my-plugin.php')).toBe(false)
  })
  it('keeps reference copies outside the site folder', () => {
    expect(importReferenceDir('/opt/deployhub/migrations/', 'm1')).toBe('/opt/deployhub/migrations/reference/m1')
  })
})

describe('upload staging and content', () => {
  it('caps staged uploads per account and keeps a disk reserve', () => {
    const GiB = 1024 ** 3
    expect(stagingRefusal({ usage: { count: 5, bytes: 0 }, addBytes: 1, freeBytes: null, maxUploads: 5 })).not.toBeNull()
    expect(stagingRefusal({ usage: { count: 0, bytes: 19 * GiB }, addBytes: 2 * GiB, freeBytes: null, maxBytes: 20 * GiB })).not.toBeNull()
    expect(stagingRefusal({ usage: { count: 0, bytes: 0 }, addBytes: 3 * GiB, freeBytes: 4 * GiB, reserveBytes: 2 * GiB })).not.toBeNull()
    expect(stagingRefusal({ usage: { count: 1, bytes: GiB }, addBytes: GiB, freeBytes: 50 * GiB })).toBeNull()
  })
  it('checks magic bytes against the extension', () => {
    expect(payloadMatchesExtension('.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]))).toBe(true)
    expect(payloadMatchesExtension('.zip', Buffer.from('<html>'))).toBe(false)
    expect(payloadMatchesExtension('.tar.gz', Buffer.from([0x1f, 0x8b, 8]))).toBe(true)
    expect(payloadMatchesExtension('.sql', Buffer.from('CREATE TABLE x;'))).toBe(true)
    expect(payloadMatchesExtension('.sql', Buffer.from([0x4d, 0x5a, 0x00, 0x01]))).toBe(false)
    const tar = Buffer.alloc(512)
    tar.write('ustar', 257, 'latin1')
    expect(payloadMatchesExtension('.tar', tar)).toBe(true)
    expect(payloadMatchesExtension('.exe', Buffer.from('MZ'))).toBe(false)
  })
})

// ─── Server choice, delete, IP blocker, WordPress overview ─────────────────

describe('server choice by free resources', () => {
  const base = (o: Partial<ServerCandidate>): ServerCandidate => ({
    id: 'x', name: 'x', createdAt: new Date(0), dockerInstalled: true, ramGB: 8, storageGB: 100,
    usedRamGB: 0, usedStorageGB: 0, allottedRamMB: 0, allottedStorageGB: 0, ...o,
  })
  it('picks the server with the most free memory, not the fewest sites', () => {
    const a = base({ id: 'a', allottedRamMB: 6000 })
    const b = base({ id: 'b', allottedRamMB: 1000 })
    expect(chooseServer([a, b], { ramMB: 1024, storageGB: 10 })!.id).toBe('b')
  })
  it('returns null when no server has room', () => {
    const full = base({ id: 'f', storageGB: 20, usedStorageGB: 15 })
    expect(chooseServer([full], { ramMB: 1024, storageGB: 10 })).toBeNull()
    expect(chooseServer([], { ramMB: 1, storageGB: 1 })).toBeNull()
    expect(freeResources(base({ usedRamGB: 4, allottedRamMB: 1024 })).ramMB).toBe(4096)
  })
})

describe('website delete rules', () => {
  it('requires the typed name', () => {
    expect(deleteConfirmationMatches('My Shop', ' my shop ')).toBe(true)
    expect(deleteConfirmationMatches('My Shop', 'My Sho')).toBe(false)
    expect(deleteConfirmationMatches('My Shop', undefined)).toBe(false)
    expect(deleteConfirmationMatches('My Shop', '')).toBe(false)
  })
  it('is owner-only (same rule for single and bulk)', () => {
    expect(canDeleteWebsite('owner')).toBe(true)
    expect(canDeleteWebsite('platform_admin')).toBe(false)
    expect(canDeleteWebsite('team_owner')).toBe(false)
  })
})

describe('IP blocker', () => {
  it('refuses everyone and very wide ranges', () => {
    expect(validateIpAddress('0.0.0.0/0').ok).toBe(false)
    expect(validateIpAddress('10.0.0.0/4').ok).toBe(false)
    expect(validateIpAddress('0.0.0.0').ok).toBe(false)
    expect(validateIpAddress('10.0.0.0/8').ok).toBe(true)
    expect(validateIpAddress('203.0.113.7').ok).toBe(true)
    expect(validateIpAddress('::/0').ok).toBe(false)
  })
})

describe('WordPress overview script', () => {
  it('runs sections in waves and prints them in order', () => {
    const s = buildParallelWpScript(['echo a', 'echo b', 'echo c'], 2)
    expect(s.split('\n').filter((l) => l === 'wait').length).toBe(2)
    expect(s).toContain('for i in 0 1 2; do cat "$D/$i"; done')
  })
})
