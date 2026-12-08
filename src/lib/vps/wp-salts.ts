/**
 * WordPress authentication keys and salts for the managed wp-config.php.
 *
 * The managed config used to define none, so WordPress fell back to salts in
 * the database (readable by anyone with database access, and shared by every
 * copy of the database). The managed config now carries its own. Keys
 * already present in the file are kept as they are, so a redeploy never logs
 * everybody out; only missing ones are generated. Pure, apart from the
 * random source.
 */
import crypto from 'crypto'

export const WP_SALT_NAMES = [
  'AUTH_KEY',
  'SECURE_AUTH_KEY',
  'LOGGED_IN_KEY',
  'NONCE_KEY',
  'AUTH_SALT',
  'SECURE_AUTH_SALT',
  'LOGGED_IN_SALT',
  'NONCE_SALT',
] as const

export type WpSaltName = (typeof WP_SALT_NAMES)[number]

/** Values safe inside a PHP single-quoted string (no quote, no backslash). */
const SAFE_VALUE_RE = /^[A-Za-z0-9!#$%&()*+,\-./:;<=>?@[\]^_`{|}~ ]{32,128}$/

/** Read the key/salt constants an existing wp-config.php defines. */
export function parseWpSalts(php: string): Partial<Record<WpSaltName, string>> {
  const out: Partial<Record<WpSaltName, string>> = {}
  for (const name of WP_SALT_NAMES) {
    const re = new RegExp(`define\\(\\s*['"]${name}['"]\\s*,\\s*'([^'\\\\]*)'\\s*\\)`)
    const m = re.exec(php)
    if (m && SAFE_VALUE_RE.test(m[1]) && !/put your unique phrase here/i.test(m[1])) out[name] = m[1]
  }
  return out
}

/** A fresh 64-character value. */
export function generateWpSalt(random: (n: number) => Buffer = crypto.randomBytes): string {
  return random(48).toString('base64').replace(/[+/=]/g, (c) => (c === '+' ? '-' : c === '/' ? '_' : '.'))
}

/** The define() lines for every key: existing values kept, missing ones generated. */
export function renderWpSalts(
  existing: Partial<Record<WpSaltName, string>> = {},
  random?: (n: number) => Buffer
): string {
  return WP_SALT_NAMES.map((name) => {
    const v = existing[name] ?? generateWpSalt(random)
    return `define('${name}', '${v}');`
  }).join('\n')
}
