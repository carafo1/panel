/**
 * Database user password rotation
 * ===============================
 *
 * Lets a customer reset the password of their own database user without ever
 * involving root. We run `ALTER USER USER() IDENTIFIED BY …` inside the tenant's
 * container **authenticated as that same tenant user**, which MySQL/MariaDB
 * always permits for one's own account. That matters because the container's
 * root password is generated at provision time and deliberately never stored —
 * so there is no root path available even if we wanted one.
 *
 * The command runs ON THE SITE'S SERVER (over SSH, or the local client for a
 * localhost server) exactly like provisioning does. It used to spawn `docker`
 * on the panel host regardless of where the database lives, which failed with
 * a raw "spawn docker ENOENT" for every remote site. In demo mode (no real
 * server) the rotation is simulated and only the stored secret changes.
 *
 * On success the new secret is re-encrypted into the WebsiteDatabase row (and
 * mirrored onto the Project row when it is the primary database, which is what
 * WordPress/Laravel installs read), then returned to the caller exactly once.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { encrypt, decrypt } from '@/lib/encryption'
import { withConnection, exec, isServerInDemoMode } from '@/lib/vps/ssh'
import { getServerCredentials } from '@/lib/vps/provisioner'
import { mysqlFamilyClient, friendlyContainerError } from './exec'
import { parseSqlError } from './mariadb'
import { shellQuoteStrict } from './names'

/**
 * Alphanumeric only — the value is interpolated into a SQL string literal, and
 * keeping it to [A-Za-z0-9] removes every quoting/escaping edge case (this
 * mirrors how the provisioner generates the original password).
 */
export function generateDbPassword(len = 32): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

export interface ResetResult {
  ok: boolean
  /** Plaintext new password — returned once, never persisted unencrypted. */
  password?: string
  message: string
}

/**
 * The statements tried, in order. The accepted syntax differs across engines
 * and versions: MariaDB takes `SET PASSWORD = PASSWORD(…)`, while MySQL 8
 * dropped PASSWORD() and wants `ALTER USER USER() IDENTIFIED BY …` (which
 * MariaDB rejects, so it cannot be the only attempt). No FLUSH PRIVILEGES: it
 * needs RELOAD, which a tenant user does not have.
 */
export function passwordChangeStatements(next: string): string[] {
  if (!/^[A-Za-z0-9]+$/.test(next)) {
    throw new Error('generated password must be alphanumeric')
  }
  return [
    `SET PASSWORD = PASSWORD('${next}')`,
    `ALTER USER USER() IDENTIFIED BY '${next}'`,
    `ALTER USER CURRENT_USER() IDENTIFIED BY '${next}'`,
  ]
}

/**
 * Shell command that runs one SQL statement as the tenant user inside the
 * database container, on the server's shell.
 *
 *   - the SQL goes in on STDIN (printf '%s'), never on any argv;
 *   - the CURRENT password travels as MYSQL_PWD, exported only to the docker
 *     client and forwarded with `-e MYSQL_PWD` (no value) — so it is on no
 *     command line inside the container;
 *   - every value (container, user, password, SQL) is single-quoted, and the
 *     in-container script takes its arguments positionally ("$@"), so none of
 *     them can become shell syntax.
 */
export function buildPasswordResetCommand(input: {
  container: string
  user: string
  currentPassword: string
  sql: string
}): string {
  const q = shellQuoteStrict
  const client = mysqlFamilyClient('mariadb', 'mysql').map(q).join(' ')
  return [
    `printf '%s\\n' ${q(input.sql.replace(/;?\s*$/, ';'))}`,
    '|',
    `MYSQL_PWD=${q(input.currentPassword)}`,
    'docker exec -i -e MYSQL_PWD',
    q(input.container),
    client,
    q(`-u${input.user}`),
    q('--batch'),
  ].join(' ')
}

/**
 * Turn a failed run into a sentence a customer can act on. SQL errors keep
 * the engine's own message (it is about their account); anything else —
 * docker, SSH, a missing binary — is infrastructure, so the raw text goes to
 * the server log only.
 */
export function friendlyResetFailure(raw: string): string {
  const text = (raw || '').trim()
  if (/^ERROR\s+\d+/im.test(text)) {
    const parsed = parseSqlError(text)
    return `The database refused the password change: ${parsed.message}`.slice(0, 300)
  }
  return friendlyContainerError(text, 'The database')
}

const UNREACHABLE_MESSAGE =
  'The password could not be changed because the database server could not be reached. Please try again, or contact support if this persists.'

/**
 * Reset the password for a project database's user.
 * `projectId` must already have been authorised by the caller.
 */
export async function resetDatabasePassword(
  projectId: string,
  dbId: string
): Promise<ResetResult> {
  const row = await db.websiteDatabase.findFirst({ where: { id: dbId, projectId } })
  if (!row) return { ok: false, message: 'Database not found' }

  const type = (row.type || '').toLowerCase()
  if (type === 'sqlite') {
    return { ok: false, message: 'SQLite databases have no user password to reset' }
  }
  if (type === 'postgres' || type === 'postgresql') {
    return {
      ok: false,
      message: 'Password reset for PostgreSQL databases is not supported yet',
    }
  }

  const container = row.externalRef || row.host
  if (!container) return { ok: false, message: 'Database container is not provisioned' }

  let current: string
  try {
    current = decrypt(row.password)
  } catch {
    current = ''
  }
  if (!current) {
    return {
      ok: false,
      message:
        'The current password could not be decrypted, so it cannot be rotated automatically. Please contact support.',
    }
  }

  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      serverId: true,
      server: { select: { sshHost: true, sshPrivateKey: true, sshPassword: true } },
    },
  })
  if (!project) return { ok: false, message: 'Website not found' }

  const next = generateDbPassword(32)

  if (isServerInDemoMode(project.server)) {
    // Demo: there is no real container to talk to. Rotating the stored
    // secret keeps the UI flow (reveal, copy, connect strings) consistent.
    await persist(projectId, row.id, row.isPrimary, next)
    return { ok: true, password: next, message: 'Database password reset (demo mode — simulated).' }
  }
  if (!project.serverId) {
    return { ok: false, message: 'This website has no server yet.' }
  }

  let changed = false
  let lastError = 'The database refused the password change'
  try {
    const creds = await getServerCredentials(project.serverId)
    await withConnection(creds, async (client) => {
      for (const sql of passwordChangeStatements(next)) {
        const r = await exec(
          client,
          buildPasswordResetCommand({ container, user: row.username, currentPassword: current, sql }),
          { timeoutMs: 20_000 }
        )
        if (r.exitCode === 0) {
          changed = true
          return
        }
        const raw = `${r.stderr}\n${r.stdout}`.trim()
        console.error('[db-engine] password reset attempt failed', {
          dbId: row.id,
          exitCode: r.exitCode,
          output: raw.slice(0, 300),
        })
        lastError = friendlyResetFailure(raw)
        // A container/daemon problem will not be fixed by the next syntax.
        if (!/^ERROR\s+\d+/im.test(raw)) return
      }
    })
  } catch (err) {
    console.error('[db-engine] password reset could not reach the server', {
      dbId: row.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, message: UNREACHABLE_MESSAGE }
  }

  if (!changed) {
    return { ok: false, message: lastError }
  }

  // Persist only after the engine actually accepted the change, so a failure
  // can never leave the stored secret out of sync with the live account.
  await persist(projectId, row.id, row.isPrimary, next)
  return { ok: true, password: next, message: 'Database password reset' }
}

async function persist(projectId: string, rowId: string, isPrimary: boolean, next: string) {
  await db.websiteDatabase.update({
    where: { id: rowId },
    data: { password: encrypt(next) },
  })
  if (isPrimary) {
    await db.project.update({
      where: { id: projectId },
      data: { databasePassword: encrypt(next) },
    })
  }
}
