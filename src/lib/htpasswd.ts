/**
 * htpasswd-compatible password hashes, made on the server.
 *
 * bcrypt, as `htpasswd -B` writes it: Apache 2.4 (APR) verifies `$2y$`
 * hashes. bcryptjs writes `$2b$`, the same algorithm under a newer tag, so
 * only the tag is changed. Cost 10 keeps one basic-auth check (which Apache
 * runs on every protected request) around a few tens of milliseconds.
 */
import bcryptjs from 'bcryptjs'

export const HTPASSWD_BCRYPT_COST = 10

export async function htpasswdHash(password: string, cost = HTPASSWD_BCRYPT_COST): Promise<string> {
  const hash = await bcryptjs.hash(password, cost)
  return hash.replace(/^\$2[abxy]\$/, '$2y$')
}

/** Check a password against an htpasswd bcrypt hash (tests, support tooling). */
export async function htpasswdVerify(password: string, hash: string): Promise<boolean> {
  return bcryptjs.compare(password, hash.replace(/^\$2y\$/, '$2b$'))
}
