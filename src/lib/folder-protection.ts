/**
 * Password-protected folders (HTTP basic auth) for Apache websites
 * ================================================================
 *
 * A customer picks a folder inside their website and one or more
 * username/password pairs; visitors to that folder are asked for them by the
 * browser. Implemented the way Apache always does it, with files the site's
 * own Apache reads on every request (no restart needed):
 *
 *   <folder>/.htaccess              a marked block (BEGIN/END APSAMO Folder
 *                                   Protection) with AuthType Basic, the
 *                                   password file and `Require valid-user`.
 *                                   Anything else in the file (WordPress
 *                                   rewrites, the customer's rules) is kept.
 *   .apsamo-auth/.htpasswd-<key>    one password file per protected folder,
 *                                   bcrypt hashes made on the server. Served
 *                                   by nobody: the folder has its own
 *                                   `Require all denied`, and Apache's stock
 *                                   configuration refuses every `.ht*` file.
 *
 * Which sites: Apache reads .htaccess in the official wordpress and
 * php:*-apache images (AllowOverride All for /var/www). WordPress serves its
 * files from disk, so a change is live at once; a plain PHP site's files are
 * baked into its image, so a change goes live with the next deploy (which
 * also re-writes the blocks after a Git pull). Laravel runs on Nginx, which
 * ignores .htaccess: no protection offered there.
 *
 * WordPress: admin-ajax.php is called by themes and plugins for visitors, so
 * protecting wp-admin or the whole site keeps it open (a <Files> exception)
 * and needs the customer to confirm a warning first.
 *
 * Pure (no Node or database imports) and unit-tested in
 * tests/unit/folder-protection.test.ts; the files are written by
 * lib/vps/folder-protection.
 */
import type { PhpSiteKind } from './php-settings'

export const AUTH_DIR = '.apsamo-auth'
export const BLOCK_BEGIN = '# BEGIN APSAMO Folder Protection'
export const BLOCK_END = '# END APSAMO Folder Protection'
export const MAX_PROTECTED_FOLDERS = 20
export const MAX_USERS_PER_FOLDER = 10
export const MAX_PROTECTED_PATH_LENGTH = 200

/** One folder name: letters, digits, dot, underscore, hyphen; never hidden (no leading dot). */
const SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * A folder path inside the website, as the customer typed it ("/private/",
 * "wp-content/uploads/reports"). Normalised to no leading or trailing slash;
 * "" (or "/") means the whole website. Refused: "..", hidden folders, empty
 * segments ("a//b"), backslashes, control characters and anything but plain
 * folder names, so the value is safe in a file name and a shell command.
 */
export function normalizeProtectedPath(raw: unknown): Result<string> {
  if (typeof raw !== 'string') return { ok: false, error: 'Choose a folder.' }
  const trimmed = raw.trim()
  if (trimmed.includes('\\')) return { ok: false, error: 'Use forward slashes (/) between folder names.' }
  const inner = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
  if (inner === '') return { ok: true, value: '' }
  if (inner.length > MAX_PROTECTED_PATH_LENGTH) {
    return { ok: false, error: `The folder path can be up to ${MAX_PROTECTED_PATH_LENGTH} characters.` }
  }
  const segments = inner.split('/')
  if (segments.length > 12) return { ok: false, error: 'That folder is nested too deeply.' }
  for (const seg of segments) {
    if (seg === '') return { ok: false, error: 'The folder path has an empty part ("//").' }
    if (seg === '.' || seg === '..') return { ok: false, error: 'The folder must be inside your website (no "." or "..").' }
    if (seg.startsWith('.')) return { ok: false, error: 'Hidden folders (starting with a dot) cannot be protected here.' }
    if (!SEGMENT_RE.test(seg)) {
      return { ok: false, error: `"${seg.slice(0, 40)}" is not a folder name this tool supports. Use letters, numbers, dots, dashes and underscores.` }
    }
  }
  return { ok: true, value: segments.join('/') }
}

export function validateProtectionUsername(raw: unknown): Result<string> {
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (!v) return { ok: false, error: 'Enter a username.' }
  if (!USERNAME_RE.test(v)) {
    return { ok: false, error: 'Usernames are 1–64 characters: letters, numbers, dots, dashes and underscores, starting with a letter or number.' }
  }
  return { ok: true, value: v }
}

/** bcrypt reads at most 72 bytes; anything longer would be silently cut. */
export function validateProtectionPassword(raw: unknown): Result<string> {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, error: 'Enter a password.' }
  if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: 'The password cannot contain line breaks or control characters.' }
  if (raw.length < 8) return { ok: false, error: 'The password must be at least 8 characters.' }
  if (new TextEncoder().encode(raw).length > 72) return { ok: false, error: 'The password can be up to 72 bytes.' }
  return { ok: true, value: raw }
}

/** The folder in words: "the whole website" or "/private". */
export function folderLabel(path: string): string {
  return path ? `/${path}` : 'the whole website'
}

/**
 * The password file of a folder, inside AUTH_DIR. Built from the path itself
 * (one file per folder, no collisions): "/" becomes "~", which a folder name
 * can never contain; the whole website is ".htpasswd~".
 */
export function authFileName(path: string): string {
  return path ? `.htpasswd-${path.replace(/\//g, '~')}` : '.htpasswd~'
}

/** One htpasswd line. The hash comes from lib/htpasswd (bcrypt, $2y$). */
export function htpasswdLine(username: string, hash: string): string {
  if (!USERNAME_RE.test(username)) throw new Error('invalid username')
  if (!/^\$2y\$\d{2}\$[./A-Za-z0-9]{53}$/.test(hash)) throw new Error('invalid hash')
  return `${username}:${hash}`
}

export function htpasswdFile(entries: Array<{ username: string; passwordHash: string }>): string {
  return entries.map((e) => htpasswdLine(e.username, e.passwordHash)).join('\n') + '\n'
}

/** Does protecting this folder on this site keep admin-ajax.php open? */
export function needsAdminAjaxException(kind: PhpSiteKind, path: string): boolean {
  return kind === 'wordpress' && (path === '' || path === 'wp-admin')
}

/** The .htaccess block for a protected folder. */
export function renderProtectionBlock(opts: { authUserFile: string; adminAjaxOpen: boolean }): string {
  if (!/^\/[A-Za-z0-9._~\/-]+$/.test(opts.authUserFile)) throw new Error('invalid password file path')
  const lines = [
    BLOCK_BEGIN,
    '# Managed by APSAMO Panel (Advanced → PHP → Password-protected folders).',
    '# Edits inside this block are overwritten; the rest of the file is yours.',
    'AuthType Basic',
    'AuthName "Protected area"',
    `AuthUserFile "${opts.authUserFile}"`,
    'Require valid-user',
  ]
  if (opts.adminAjaxOpen) {
    lines.push(
      '# Themes and plugins call admin-ajax.php for visitors: keep it reachable.',
      '<Files "admin-ajax.php">',
      '    Require all granted',
      '</Files>'
    )
  }
  lines.push(BLOCK_END)
  return lines.join('\n') + '\n'
}

/** The .htaccess of AUTH_DIR: nothing in it is ever served. */
export const AUTH_DIR_HTACCESS = `# Managed by APSAMO Panel: password files for protected folders. Never served.
Require all denied
`

/** Remove our block (every copy of it) from a .htaccess, keeping the rest. */
export function stripProtectionBlock(content: string): string {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let inside = false
  for (const line of lines) {
    const t = line.trim()
    if (!inside && t === BLOCK_BEGIN) {
      inside = true
      continue
    }
    if (inside) {
      if (t === BLOCK_END) inside = false
      continue
    }
    out.push(line)
  }
  // An unterminated block (hand-edited) drops everything after BEGIN, which
  // is what we wrote; better than leaving a half-block that locks a folder.
  return out.join('\n').replace(/^\n+/, '')
}

/** A .htaccess with our block at the top and everything else kept below it. */
export function withProtectionBlock(existing: string | null | undefined, block: string): string {
  const rest = stripProtectionBlock(existing || '')
  return rest.trim() ? `${block}\n${rest.endsWith('\n') ? rest : rest + '\n'}` : block
}

/** True when the .htaccess has nothing but our block (so it can be deleted on removal). */
export function onlyOurBlock(content: string): boolean {
  return stripProtectionBlock(content).trim() === ''
}

/**
 * A warning the customer must confirm before this folder is protected, or
 * null. WordPress: the whole site and wp-admin (admin-ajax.php stays open),
 * and the folders visitors' browsers load styles, scripts and images from.
 */
export function protectionWarning(kind: PhpSiteKind, path: string): string | null {
  if (path === '') {
    return kind === 'wordpress'
      ? 'This asks every visitor for a password before they see any page of your website. admin-ajax.php stays open so forms and plugins keep working, but search engines, uptime checks and WordPress’s own background tasks will be asked for the password too.'
      : 'This asks every visitor for a password before they see any page of your website. Search engines and uptime checks will be asked for it too.'
  }
  if (kind !== 'wordpress') return null
  if (path === 'wp-admin') {
    return 'This adds a second password in front of the WordPress dashboard. admin-ajax.php stays open, because themes and plugins call it for visitors; everything else in wp-admin asks for this password before the WordPress sign-in.'
  }
  if (['wp-content', 'wp-includes', 'wp-content/themes', 'wp-content/plugins', 'wp-content/uploads'].includes(path)) {
    return 'Visitors’ browsers load styles, scripts and images from this folder. They would be asked for a password and your pages would look broken. Protect a folder inside it instead, such as wp-content/uploads/private.'
  }
  return null
}

export interface ProtectionSupport {
  supported: boolean
  /** Changes take effect at once (WordPress) or with the next deploy (PHP). */
  live: boolean
  /** Why it is not offered, for people. */
  reason?: string
}

/** Can this site have password-protected folders, and when do changes apply? */
export function folderProtectionSupport(kind: PhpSiteKind | null, documentRoot?: string | null): ProtectionSupport {
  if (kind === 'wordpress') return { supported: true, live: true }
  if (kind === 'php') {
    const root = (documentRoot || '/var/www/html').replace(/\/+$/, '')
    if (root === '/var/www' || root.startsWith('/var/www/')) return { supported: true, live: false }
    return { supported: false, live: false, reason: 'This website’s document root is outside /var/www, where Apache does not read .htaccess files.' }
  }
  if (kind === 'laravel') {
    return { supported: false, live: false, reason: 'Laravel websites run on Nginx, which does not read .htaccess files, so folder passwords cannot work here.' }
  }
  return { supported: false, live: false, reason: 'Password-protected folders work on WordPress and PHP websites served by Apache.' }
}
