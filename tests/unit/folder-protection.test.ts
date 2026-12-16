/**
 * Password-protected folders (lib/folder-protection, lib/htpasswd): path,
 * username and password validation, htpasswd lines with bcrypt hashes Apache
 * accepts, the .htaccess block (kept apart from WordPress's own rules), the
 * WordPress warnings, and which sites can have it.
 */
import { describe, it, expect } from 'bun:test'
import {
  AUTH_DIR_HTACCESS,
  BLOCK_BEGIN,
  BLOCK_END,
  authFileName,
  folderLabel,
  folderProtectionSupport,
  htpasswdFile,
  htpasswdLine,
  needsAdminAjaxException,
  normalizeProtectedPath,
  onlyOurBlock,
  protectionWarning,
  renderProtectionBlock,
  stripProtectionBlock,
  validateProtectionPassword,
  validateProtectionUsername,
  withProtectionBlock,
} from '../../src/lib/folder-protection'
import { htpasswdHash, htpasswdVerify } from '../../src/lib/htpasswd'

const ok = (raw: unknown) => {
  const r = normalizeProtectedPath(raw)
  if (!r.ok) throw new Error(`expected ${JSON.stringify(raw)} to be accepted: ${r.error}`)
  return r.value
}
const refused = (raw: unknown) => normalizeProtectedPath(raw).ok === false

describe('folder paths', () => {
  it('normalises slashes; empty or "/" is the whole website', () => {
    expect(ok('/private/')).toBe('private')
    expect(ok('  wp-content/uploads/reports ')).toBe('wp-content/uploads/reports')
    expect(ok('')).toBe('')
    expect(ok('/')).toBe('')
    expect(ok('a_b-c.d/2026')).toBe('a_b-c.d/2026')
  })

  it('refuses traversal, hidden folders, empty parts, backslashes and odd characters', () => {
    for (const bad of [
      '..',
      '../other-site',
      'private/../../etc',
      './private',
      'private/.',
      '.git',
      'wp-content/.apsamo-auth',
      'a//b',
      'a\\b',
      'name with space',
      'a\nb',
      'a\u0000b',
      'files;rm -rf',
      "it's",
      'ünïcode',
      null,
      42,
    ]) {
      expect(refused(bad)).toBe(true)
    }
    expect(refused('a'.repeat(201))).toBe(true)
    expect(refused(Array(13).fill('a').join('/'))).toBe(true)
  })

  it('names one password file per folder, without collisions', () => {
    expect(authFileName('')).toBe('.htpasswd~')
    expect(authFileName('private')).toBe('.htpasswd-private')
    expect(authFileName('a/b')).toBe('.htpasswd-a~b')
    // '~' never appears in a validated path, so the mapping cannot collide.
    expect(refused('a~b')).toBe(true)
    // Apache's stock config refuses every file starting with ".ht".
    for (const p of ['', 'x', 'x/y']) expect(authFileName(p).startsWith('.ht')).toBe(true)
    expect(folderLabel('')).toBe('the whole website')
    expect(folderLabel('private')).toBe('/private')
  })
})

describe('usernames and passwords', () => {
  it('usernames: plain names only, never a colon (the htpasswd separator)', () => {
    expect(validateProtectionUsername(' client.one ')).toEqual({ ok: true, value: 'client.one' })
    for (const bad of ['', 'a:b', '-lead', 'a b', 'x'.repeat(65), 'ä', undefined]) {
      expect(validateProtectionUsername(bad).ok).toBe(false)
    }
  })

  it('passwords: 8+ characters, at most 72 bytes (bcrypt), no line breaks', () => {
    expect(validateProtectionPassword('correct horse').ok).toBe(true)
    expect(validateProtectionPassword('short').ok).toBe(false)
    expect(validateProtectionPassword('line\nbreak!!').ok).toBe(false)
    expect(validateProtectionPassword('é'.repeat(37)).ok).toBe(false) // 74 bytes
    expect(validateProtectionPassword('a'.repeat(72)).ok).toBe(true)
    expect(validateProtectionPassword(12345678).ok).toBe(false)
  })
})

describe('htpasswd', () => {
  it('hashes with bcrypt under the $2y$ tag Apache verifies, and the hash checks out', async () => {
    const hash = await htpasswdHash('correct horse', 4)
    expect(hash).toMatch(/^\$2y\$04\$[./A-Za-z0-9]{53}$/)
    expect(await htpasswdVerify('correct horse', hash)).toBe(true)
    expect(await htpasswdVerify('wrong horse', hash)).toBe(false)
    expect(hash).not.toContain('correct horse')
  })

  it('writes one user:hash line each and refuses anything that could break the file', async () => {
    const hash = await htpasswdHash('another pass', 4)
    expect(htpasswdLine('alice', hash)).toBe(`alice:${hash}`)
    expect(htpasswdFile([{ username: 'alice', passwordHash: hash }, { username: 'bob', passwordHash: hash }])).toBe(
      `alice:${hash}\nbob:${hash}\n`
    )
    expect(() => htpasswdLine('a:b', hash)).toThrow()
    expect(() => htpasswdLine('alice', 'plaintext')).toThrow()
    expect(() => htpasswdLine('alice', `${hash}\nmallory:x`)).toThrow()
  })
})

describe('.htaccess block', () => {
  const WP_RULES = '# BEGIN WordPress\nRewriteEngine On\nRewriteRule ^index\\.php$ - [L]\n# END WordPress\n'
  const block = renderProtectionBlock({ authUserFile: '/var/www/html/.apsamo-auth/.htpasswd-private', adminAjaxOpen: false })

  it('asks for a valid user from the password file', () => {
    expect(block.startsWith(BLOCK_BEGIN)).toBe(true)
    expect(block.trimEnd().endsWith(BLOCK_END)).toBe(true)
    expect(block).toContain('AuthType Basic')
    expect(block).toContain('AuthUserFile "/var/www/html/.apsamo-auth/.htpasswd-private"')
    expect(block).toContain('Require valid-user')
    expect(block).not.toContain('admin-ajax.php')
    expect(() => renderProtectionBlock({ authUserFile: '/x"\nRequire all granted', adminAjaxOpen: false })).toThrow()
  })

  it('keeps admin-ajax.php open when wp-admin or the whole WordPress site is protected', () => {
    expect(needsAdminAjaxException('wordpress', 'wp-admin')).toBe(true)
    expect(needsAdminAjaxException('wordpress', '')).toBe(true)
    expect(needsAdminAjaxException('wordpress', 'private')).toBe(false)
    expect(needsAdminAjaxException('php', '')).toBe(false)
    const b = renderProtectionBlock({ authUserFile: '/var/www/html/.apsamo-auth/.htpasswd-wp-admin', adminAjaxOpen: true })
    expect(b).toContain('<Files "admin-ajax.php">\n    Require all granted\n</Files>')
  })

  it('goes on top of the existing rules and comes off without touching them', () => {
    const merged = withProtectionBlock(WP_RULES, block)
    expect(merged.startsWith(BLOCK_BEGIN)).toBe(true)
    expect(merged).toContain(WP_RULES)
    // Applying twice does not duplicate.
    expect(withProtectionBlock(merged, block)).toBe(merged)
    expect(stripProtectionBlock(merged)).toBe(WP_RULES)
    expect(onlyOurBlock(merged)).toBe(false)
    expect(onlyOurBlock(withProtectionBlock('', block))).toBe(true)
    expect(withProtectionBlock(null, block)).toBe(block)
    expect(stripProtectionBlock(merged.replace(/\n/g, '\r\n'))).toBe(WP_RULES)
  })

  it('the password folder itself is never served', () => {
    expect(AUTH_DIR_HTACCESS).toContain('Require all denied')
  })
})

describe('WordPress warnings', () => {
  it('the whole site, wp-admin and asset folders need confirming; ordinary folders do not', () => {
    expect(protectionWarning('wordpress', '')).toContain('admin-ajax.php stays open')
    expect(protectionWarning('wordpress', 'wp-admin')).toContain('admin-ajax.php stays open')
    expect(protectionWarning('wordpress', 'wp-content/uploads')).toContain('look broken')
    expect(protectionWarning('wordpress', 'wp-includes')).not.toBeNull()
    expect(protectionWarning('wordpress', 'wp-content/uploads/private')).toBeNull()
    expect(protectionWarning('wordpress', 'private')).toBeNull()
    expect(protectionWarning('php', '')).toContain('every visitor')
    expect(protectionWarning('php', 'wp-admin')).toBeNull()
  })
})

describe('which sites', () => {
  it('WordPress at once, PHP with the next deploy, never Laravel (Nginx)', () => {
    expect(folderProtectionSupport('wordpress')).toEqual({ supported: true, live: true })
    expect(folderProtectionSupport('php', '/var/www/html')).toEqual({ supported: true, live: false })
    expect(folderProtectionSupport('php', null).supported).toBe(true)
    expect(folderProtectionSupport('php', '/app').supported).toBe(false)
    expect(folderProtectionSupport('laravel').supported).toBe(false)
    expect(folderProtectionSupport('laravel').reason).toContain('Nginx')
    expect(folderProtectionSupport(null).supported).toBe(false)
  })
})
