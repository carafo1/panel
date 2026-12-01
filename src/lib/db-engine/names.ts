/**
 * Customer-chosen database names
 * ==============================
 *
 * A database name typed by a customer ends up in several places that are not
 * forgiving: the engine's own identifier rules, `docker run -e MYSQL_DATABASE=…`,
 * the readiness probe that runs inside the container, and (for the SQLite
 * fallback) a file path on the panel host. Escaping each of those correctly is
 * the second line of defence; this is the first: only a conservative,
 * identifier-safe shape is accepted at all.
 *
 *   ^[a-z][a-z0-9_]{0,47}$   — lower-case letter first, then letters, digits
 *                              and underscores, at most 48 characters.
 *
 * 48 sits under every engine's limit (MySQL/MariaDB 64, PostgreSQL 63) with
 * room to spare, and is checked against the per-engine maximum anyway so a
 * future change to the pattern cannot exceed one.
 */

export type DatabaseNameEngine = 'mysql' | 'mariadb' | 'postgres' | 'sqlite'

/** Longest identifier each engine accepts for a database name. */
export const ENGINE_NAME_MAX: Record<DatabaseNameEngine, number> = {
  mysql: 64,
  mariadb: 64,
  postgres: 63,
  // A file name on the panel host; kept to the same conservative ceiling.
  sqlite: 48,
}

export const DATABASE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/

/**
 * Names that belong to the engine itself. Creating a tenant database with one
 * of these either fails inside the container or, worse, shadows a system
 * schema the tooling relies on.
 */
export const RESERVED_DATABASE_NAMES: ReadonlySet<string> = new Set([
  'mysql',
  'sys',
  'information_schema',
  'performance_schema',
  'postgres',
  'template0',
  'template1',
])

export type DatabaseNameCheck = { ok: true; name: string } | { ok: false; error: string }

/**
 * Validate a customer-supplied database name for `engine`. Does not trim or
 * lower-case: what is stored must be exactly what the customer was told was
 * accepted, so anything outside the pattern is refused rather than rewritten.
 */
export function validateDatabaseName(
  raw: unknown,
  engine: DatabaseNameEngine = 'mariadb'
): DatabaseNameCheck {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, error: 'Enter a database name.' }
  }
  const max = Math.min(48, ENGINE_NAME_MAX[engine] ?? 48)
  if (raw.length > max) {
    return { ok: false, error: `The database name can be at most ${max} characters long.` }
  }
  if (!DATABASE_NAME_PATTERN.test(raw)) {
    return {
      ok: false,
      error:
        'The database name must start with a lower-case letter and contain only lower-case letters, digits and underscores (for example: shop_data).',
    }
  }
  if (RESERVED_DATABASE_NAMES.has(raw)) {
    return { ok: false, error: `"${raw}" is reserved by the database engine. Choose another name.` }
  }
  return { ok: true, name: raw }
}

/** Thrown by the provisioner when a name fails {@link validateDatabaseName}. */
export class InvalidDatabaseNameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidDatabaseNameError'
  }
}

/**
 * POSIX single-quote a value for a shell command line. Always quotes, so the
 * result is safe whatever the input holds (spaces, `;`, `$()`, quotes, …).
 */
export function shellQuoteStrict(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}
