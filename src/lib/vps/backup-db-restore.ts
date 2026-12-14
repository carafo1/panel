/**
 * Local website restore: files AND databases
 * ==========================================
 *
 * A local backup (createLocalBackup in backups.ts) is the files archive plus
 * one sibling per database:
 *
 *   <archive>.db-<name>.sql.gz   MySQL/MariaDB (`--all-databases` as root) or
 *                                PostgreSQL (`pg_dumpall`), taken inside the
 *                                site's own database container
 *   <archive>.db-<name>.sqlite   a copy of a SQLite file
 *
 * Restore used to put back only the files and the SQLite copies, so a
 * WordPress restore left the database as it was: files from one day, data
 * from another. This module restores every dump into its database, in the
 * order that keeps the site consistent:
 *
 *   1. check every dump is readable and holds that database   (nothing changed yet)
 *   2. safety copy of every CURRENT database to _pre-restore/  (nothing changed yet)
 *   3. stop the site → restore the files → restore the databases → start the site
 *   4. a database import that fails puts EVERY database touched back from its
 *      safety copy, and the customer is told so.
 *
 * Safety copies are kept 24 h (prunePreRestoreDumps) so a restore can also be
 * undone by support the same day.
 *
 * Credentials: the dump was taken as the container's root (MariaDB) or its
 * POSTGRES_USER (Postgres), so it is imported the same way. The password is
 * read by the container's own shell from the container's environment into
 * MYSQL_PWD; it is never on any command line, in any log, or in this process.
 * Postgres authenticates over the container's local socket (no password).
 *
 * Every shell value is single-quoted; database names are also checked against
 * validateDatabaseName before they reach a command.
 *
 * All command execution goes through an injected `run`, so the whole sequence
 * is testable without Docker.
 */
import path from 'path'
import { open, copyFile as fsCopyFile, readdir, rm, stat, mkdir } from 'fs/promises'
import { shellQuoteStrict as q, validateDatabaseName } from '@/lib/db-engine/names'
import { IN_CONTAINER_SQL_CLIENT } from '@/lib/migration/wordpress'

// ─── Types ───────────────────────────────────────────────────────────────

export interface RunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

/** Runs one shell command on the server (bash). May throw (e.g. timeout). */
export type RunFn = (command: string, timeoutMs: number) => Promise<RunResult>

export type DumpEngine = 'mysql' | 'postgres' | 'sqlite'

export interface DatabaseForRestore {
  name: string
  type: string
  /** Container name (MySQL/MariaDB/Postgres) or live file path (SQLite). */
  externalRef: string | null
}

export interface PlannedDump {
  name: string
  engine: DumpEngine
  /** Container name, or the live SQLite file. */
  target: string
  /** The dump in the backup (local folder, or the off-site download folder). */
  dumpPath: string
  gzip: boolean
}

export interface DumpSelection {
  planned: PlannedDump[]
  /** Databases this backup holds no dump of (a 'partial' backup). Left unchanged. */
  missing: string[]
  /** Dumps that exist but cannot be restored automatically (unknown engine, no container, bad name). */
  invalid: string[]
}

/** 'multi': an --all-databases / pg_dumpall dump with per-database sections. 'single': one database. */
export type DumpFormat = 'multi' | 'single'

export const DB_RESTORE_TIMEOUT_MS = 30 * 60_000
const CHECK_TIMEOUT_MS = 10 * 60_000
export const PRE_RESTORE_SUBDIR = '_pre-restore'
export const PRE_RESTORE_KEEP_MS = 24 * 60 * 60_000

// ─── Dump selection ──────────────────────────────────────────────────────

export function engineOf(type: string | null | undefined): DumpEngine | null {
  const t = (type || '').toLowerCase()
  if (t === 'mysql' || t === 'mariadb') return 'mysql'
  if (t === 'postgres' || t === 'postgresql') return 'postgres'
  if (t === 'sqlite') return 'sqlite'
  return null
}

/** Where the dump of `name` sits next to an archive, in order of preference. */
export function dumpCandidates(archivePath: string, name: string, engine: DumpEngine | null): string[] {
  if (engine === 'sqlite') return [`${archivePath}.db-${name}.sqlite`]
  return [`${archivePath}.db-${name}.sql.gz`, `${archivePath}.db-${name}.sql`]
}

async function isFile(p: string): Promise<boolean> {
  return stat(p).then((s) => s.isFile()).catch(() => false)
}

/** True when the file starts with the gzip magic bytes (1f 8b), whatever its name. */
export async function isGzipFile(p: string): Promise<boolean> {
  const fh = await open(p, 'r')
  try {
    const buf = Buffer.alloc(2)
    const { bytesRead } = await fh.read(buf, 0, 2, 0)
    return bytesRead === 2 && buf[0] === 0x1f && buf[1] === 0x8b
  } finally {
    await fh.close()
  }
}

/**
 * Match each of the site's databases to its dump next to `archivePath`. The
 * archive may be in the site's backup folder or in the folder the off-site
 * copy was downloaded to; dumps are always its `.db-<name>.*` siblings.
 */
export async function selectDumps(archivePath: string, databases: DatabaseForRestore[]): Promise<DumpSelection> {
  const out: DumpSelection = { planned: [], missing: [], invalid: [] }
  for (const d of databases) {
    const engine = engineOf(d.type)
    let dumpPath: string | null = null
    for (const c of dumpCandidates(archivePath, d.name, engine)) {
      if (await isFile(c)) {
        dumpPath = c
        break
      }
    }
    if (!dumpPath) {
      // Also look for a dump under any extension: a dump we cannot place must
      // stop the restore rather than be silently ignored.
      const other = (await readdir(path.dirname(archivePath)).catch(() => [] as string[])).some((n) =>
        n.startsWith(`${path.basename(archivePath)}.db-${d.name}.`)
      )
      if (other) out.invalid.push(d.name)
      else out.missing.push(d.name)
      continue
    }
    if (!engine || !d.externalRef) {
      out.invalid.push(d.name)
      continue
    }
    if (engine !== 'sqlite') {
      const check = validateDatabaseName(d.name, engine === 'postgres' ? 'postgres' : 'mariadb')
      if (!check.ok) {
        out.invalid.push(d.name)
        continue
      }
    }
    out.planned.push({
      name: d.name,
      engine,
      target: d.externalRef,
      dumpPath,
      gzip: engine === 'sqlite' ? false : await isGzipFile(dumpPath),
    })
  }
  return out
}

// ─── Command builders (pure) ─────────────────────────────────────────────

/** Read a dump as plain SQL: gzip is detected by content, not by name. */
export function decompressCommand(d: { dumpPath: string; gzip: boolean }): string {
  return d.gzip ? `gzip -dc ${q(d.dumpPath)}` : `cat ${q(d.dumpPath)}`
}

/**
 * Keep the dump header and the section of database `db` only. An
 * --all-databases dump also holds the `mysql` system schema; replaying it
 * would roll back user accounts and passwords, so it is dropped.
 */
const MYSQL_FILTER =
  'BEGIN { keep = 1 } ' +
  '/^-- Current Database: / { keep = ($0 == "-- Current Database: `" db "`") } ' +
  'keep { print }'

/**
 * pg_dumpall: keep only the section of database `db` (the header holds the
 * cluster roles; replaying it would roll back passwords). The section's own
 * CREATE DATABASE is dropped because the restore creates the database itself,
 * and \restrict / \unrestrict lines are dropped because the section boundary
 * can split a pair. A single-database dump passes through unchanged (apart from
 * \restrict lines).
 */
const PG_FILTER =
  'BEGIN { keep = (multi ? 0 : 1); pre = multi } ' +
  '/^-- Database ".*" dump$/ { keep = ($0 == "-- Database \\"" db "\\" dump"); pre = 1; next } ' +
  '/^\\\\(un)?restrict / { next } ' +
  'keep && pre && /^CREATE DATABASE / { next } ' +
  'keep && pre && /^\\\\connect / { pre = 0 } ' +
  'keep { print }'

const PG_MARKER_AWK = '/^-- Database ".*" dump$/ { m = 1; if ($0 == "-- Database \\"" db "\\" dump") s = 1 }'

/**
 * Integrity + format check of a dump. Prints `<multi|single> <found 0|1> <lines>`.
 * gzip -t first, so a truncated download fails here and not halfway through
 * an import.
 */
export function buildDumpCheckCommand(d: PlannedDump): string {
  const marker =
    d.engine === 'postgres'
      ? PG_MARKER_AWK
      : '/^-- Current Database: / { m = 1; if ($0 == "-- Current Database: `" db "`") s = 1 }'
  const prog = `${marker} END { print (m ? "multi" : "single"), (s ? 1 : 0), NR }`
  return [
    'set -o pipefail;',
    d.gzip ? `gzip -t ${q(d.dumpPath)} &&` : '',
    decompressCommand(d),
    '| awk -v db=' + q(d.name),
    q(prog),
  ]
    .filter(Boolean)
    .join(' ')
}

export function parseDumpCheck(stdout: string): { format: DumpFormat; found: boolean; lines: number } | null {
  const m = /(multi|single)\s+([01])\s+(\d+)/.exec(stdout.trim())
  if (!m) return null
  return { format: m[1] as DumpFormat, found: m[2] === '1', lines: Number(m[3]) }
}

/** In-container script for the MySQL-family client as root; password from the container env. */
const MYSQL_ROOT_ENV = 'MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-$MYSQL_ROOT_PASSWORD}"; export MYSQL_PWD; '

function mysqlClientScript(): string {
  return `${MYSQL_ROOT_ENV}exec ${IN_CONTAINER_SQL_CLIENT} -u root --default-character-set=utf8mb4 --max-allowed-packet=512M`
}

function psqlScript(): string {
  return 'exec psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d postgres'
}

/**
 * Import a dump into its database, replacing it: the database is dropped and
 * created again first so tables that did not exist at backup time do not
 * survive the restore.
 */
export function buildImportCommand(d: PlannedDump, format: DumpFormat): string {
  if (d.engine === 'sqlite') throw new Error('SQLite is restored by file copy')
  const isPg = d.engine === 'postgres'
  const prefix = isPg
    ? [`DROP DATABASE IF EXISTS "${d.name}" WITH (FORCE);`, `CREATE DATABASE "${d.name}";`, `\\connect ${d.name}`]
    : format === 'multi'
      ? // The section brings its own CREATE DATABASE (with its charset) and USE.
        [`DROP DATABASE IF EXISTS \`${d.name}\`;`]
      : [`DROP DATABASE IF EXISTS \`${d.name}\`;`, `CREATE DATABASE \`${d.name}\`;`, `USE \`${d.name}\`;`]
  const filter = isPg
    ? `awk -v db=${q(d.name)} -v multi=${format === 'multi' ? 1 : 0} ${q(PG_FILTER)}`
    : `awk -v db=${q(d.name)} ${q(MYSQL_FILTER)}`
  const client = isPg ? psqlScript() : mysqlClientScript()
  return [
    'set -o pipefail;',
    `{ printf '%s\\n' ${prefix.map(q).join(' ')}; ${decompressCommand(d)} | ${filter}; }`,
    `| docker exec -i ${q(d.target)} sh -c ${q(client)}`,
    '2>&1',
  ].join(' ')
}

/** Safety copy of the CURRENT database, gzipped, to `outPath` on this host. */
export function buildSafetyDumpCommand(d: PlannedDump, outPath: string): string {
  const script =
    d.engine === 'postgres'
      ? 'exec pg_dump -U "${POSTGRES_USER:-postgres}" "$1"'
      : `${MYSQL_ROOT_ENV}DUMP="$(command -v mariadb-dump || command -v mysqldump)"; ` +
        'exec "$DUMP" -u root --single-transaction --quick --routines --triggers --events --databases "$1"'
  return [
    'set -o pipefail; umask 077;',
    `mkdir -p ${q(path.posix.dirname(outPath.replace(/\\/g, '/')))} &&`,
    `docker exec ${q(d.target)} sh -c ${q(script)} sh ${q(d.name)}`,
    `| gzip > ${q(outPath)} &&`,
    `[ "$(stat -c %s ${q(outPath)})" -gt 100 ]`,
  ].join(' ')
}

// ─── Errors ──────────────────────────────────────────────────────────────

/** Raw output for the server log only: never shown to the customer. */
function detail(r: RunResult | unknown): string {
  if (r && typeof r === 'object' && 'exitCode' in (r as RunResult)) {
    const x = r as RunResult
    return `exit ${x.exitCode}: ${(x.stderr || x.stdout || '').slice(0, 500)}`
  }
  return r instanceof Error ? r.message : String(r)
}

async function runOk(run: RunFn, cmd: string, timeoutMs: number): Promise<{ ok: true; r: RunResult } | { ok: false; detail: string }> {
  try {
    const r = await run(cmd, timeoutMs)
    return r.exitCode === 0 ? { ok: true, r } : { ok: false, detail: detail(r) }
  } catch (err) {
    return { ok: false, detail: detail(err) }
  }
}

// ─── Per-database steps ──────────────────────────────────────────────────

interface Prepared {
  item: PlannedDump
  format: DumpFormat
  /** Safety copy of the current database; null for a SQLite file that did not exist yet. */
  safetyPath: string | null
}

async function checkDump(run: RunFn, item: PlannedDump): Promise<{ format: DumpFormat } | { error: string }> {
  if (item.engine === 'sqlite') return { format: 'single' }
  const res = await runOk(run, buildDumpCheckCommand(item), CHECK_TIMEOUT_MS)
  if (!res.ok) return { error: res.detail }
  const parsed = parseDumpCheck(res.r.stdout)
  if (!parsed) return { error: `unreadable check output: ${res.r.stdout.slice(0, 200)}` }
  if (parsed.lines === 0) return { error: 'dump is empty' }
  // A multi-database dump without this database's section would leave it empty.
  if (parsed.format === 'multi' && !parsed.found) return { error: `dump holds no section for ${item.name}` }
  return { format: parsed.format }
}

async function importOne(run: RunFn, item: PlannedDump, format: DumpFormat, copy: CopyFn): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (item.engine === 'sqlite') {
    try {
      await mkdir(path.dirname(item.target), { recursive: true })
      await copy(item.dumpPath, item.target)
      return { ok: true }
    } catch (err) {
      return { ok: false, detail: detail(err) }
    }
  }
  const res = await runOk(run, buildImportCommand(item, format), DB_RESTORE_TIMEOUT_MS)
  return res.ok ? { ok: true } : res
}

async function rollbackOne(run: RunFn, p: Prepared, copy: CopyFn): Promise<boolean> {
  if (p.item.engine === 'sqlite') {
    try {
      if (p.safetyPath) await copy(p.safetyPath, p.item.target)
      else await rm(p.item.target, { force: true })
      return true
    } catch {
      return false
    }
  }
  if (!p.safetyPath) return false
  const safety: PlannedDump = { ...p.item, dumpPath: p.safetyPath, gzip: true }
  const checked = await checkDump(run, safety)
  if ('error' in checked) {
    console.error(`[backups] safety copy of ${p.item.name} is not usable: ${checked.error}`)
    return false
  }
  const res = await importOne(run, safety, checked.format, copy)
  if (!res.ok) console.error(`[backups] rollback of ${p.item.name} failed: ${res.detail}`)
  return res.ok
}

// ─── The full local restore ──────────────────────────────────────────────

type CopyFn = (src: string, dest: string) => Promise<void>

export interface LocalRestoreInput {
  run: RunFn
  log: (m: string) => void
  /** The files archive; its `.db-<name>.*` siblings are the dumps. */
  archivePath: string
  /** Where the site's files live (extracted into). */
  projectRoot: string
  /** The site's app container, stopped while files and databases change. */
  appContainer: string | null
  databases: DatabaseForRestore[]
  /** Folder for the pre-restore safety copies. */
  safetyDir: string
  now?: Date
  copyFile?: CopyFn
}

export interface LocalRestoreResult {
  ok: boolean
  /** Customer-safe. */
  message: string
  /** Databases restored from the backup. */
  databases: string[]
  /** Databases the backup held no copy of (left unchanged). */
  notInBackup: string[]
}

const list = (names: string[]) => names.join(', ')

export async function restoreFilesAndDatabases(input: LocalRestoreInput): Promise<LocalRestoreResult> {
  const { run, log } = input
  const copy = input.copyFile ?? ((s, d) => fsCopyFile(s, d))
  const stamp = (input.now ?? new Date()).toISOString().replace(/[:.]/g, '-')
  const fail = (message: string, databases: string[] = [], notInBackup: string[] = []): LocalRestoreResult => ({
    ok: false,
    message,
    databases,
    notInBackup,
  })

  // 1. Which databases does this backup hold?
  const selection = await selectDumps(input.archivePath, input.databases)
  if (selection.invalid.length) {
    console.error(`[backups] restore refused, dumps not restorable automatically: ${list(selection.invalid)}`)
    return fail(
      `This backup's copy of ${list(selection.invalid)} cannot be restored automatically. Nothing was changed. Please contact support.`
    )
  }
  for (const n of selection.missing) log(`This backup holds no copy of database ${n}; it will be left as it is.`)

  // 2. Check every dump and take a safety copy of every current database,
  //    before anything changes.
  const prepared: Prepared[] = []
  const discardSafety = async () => {
    for (const p of prepared) if (p.safetyPath) await rm(p.safetyPath, { force: true }).catch(() => {})
  }
  for (const item of selection.planned) {
    log(`Checking the backup's copy of database ${item.name}…`)
    const checked = await checkDump(run, item)
    if ('error' in checked) {
      console.error(`[backups] dump of ${item.name} failed its check: ${checked.error}`)
      await discardSafety()
      return fail(`This backup's copy of database ${item.name} is damaged or incomplete, so the restore was not started. Nothing was changed.`)
    }
    const ext = item.engine === 'sqlite' ? 'sqlite' : 'sql.gz'
    let safetyPath: string | null = path.join(input.safetyDir, `${stamp}-${item.name}.${ext}`)
    log(`Saving a safety copy of the current database ${item.name}…`)
    if (item.engine === 'sqlite') {
      try {
        await mkdir(input.safetyDir, { recursive: true, mode: 0o700 })
        if (await isFile(item.target)) await copy(item.target, safetyPath)
        else safetyPath = null
      } catch (err) {
        console.error(`[backups] safety copy of ${item.name} failed: ${detail(err)}`)
        await discardSafety()
        return fail(`A safety copy of database ${item.name} could not be made, so the restore was not started. Nothing was changed.`)
      }
    } else {
      const res = await runOk(run, buildSafetyDumpCommand(item, safetyPath), DB_RESTORE_TIMEOUT_MS)
      if (!res.ok) {
        console.error(`[backups] safety dump of ${item.name} failed: ${res.detail}`)
        await rm(safetyPath, { force: true }).catch(() => {})
        await discardSafety()
        return fail(`A safety copy of database ${item.name} could not be made, so the restore was not started. Nothing was changed.`)
      }
    }
    prepared.push({ item, format: checked.format, safetyPath })
  }

  // 3. Stop the site → files → databases → start the site (always).
  if (input.appContainer) {
    log('Stopping the website…')
    await runOk(run, `docker stop ${q(input.appContainer)} 2>/dev/null; true`, 30_000)
  }
  try {
    log('Clearing the site folder…')
    await runOk(
      run,
      `rm -rf ${q(input.projectRoot)}/* ${q(input.projectRoot)}/.[!.]* 2>/dev/null; true`,
      300_000
    )
    log('Extracting backup…')
    const ex = await runOk(run, `tar -xzf ${q(input.archivePath)} -C ${q(input.projectRoot)} 2>&1`, 300_000)
    if (!ex.ok) {
      console.error(`[backups] tar extract failed: ${ex.detail}`)
      return fail(
        prepared.length
          ? "The backup's files could not be extracted. Your databases were not changed. Please try again, or contact support."
          : "The backup's files could not be extracted. Please try again, or contact support."
      )
    }

    const done: Prepared[] = []
    for (const p of prepared) {
      log(`Restoring database ${p.item.name}…`)
      done.push(p)
      const res = await importOne(run, p.item, p.format, copy)
      if (res.ok) {
        log(`Restored database ${p.item.name}.`)
        continue
      }
      console.error(`[backups] restore of database ${p.item.name} failed: ${res.detail}`)
      log(`Restoring database ${p.item.name} failed; putting the databases back as they were…`)
      let allBack = true
      for (const r of [...done].reverse()) {
        const back = await rollbackOne(run, r, copy)
        if (!back) {
          allBack = false
          console.error(
            `[backups] database ${r.item.name} could NOT be rolled back; safety copy kept at ${r.safetyPath ?? '(none)'}`
          )
        }
      }
      return fail(
        allBack
          ? `Your files were restored, but database ${p.item.name} could not be restored. Your databases were put back exactly as they were before the restore. Please try again, or contact support if this keeps happening.`
          : `Your files were restored, but database ${p.item.name} could not be restored and could not be put back automatically. A safety copy of it was kept; please contact support.`,
        [],
        selection.missing
      )
    }
  } finally {
    if (input.appContainer) {
      log('Starting the website…')
      await runOk(run, `docker start ${q(input.appContainer)} 2>&1; true`, 60_000)
    }
  }

  const restored = prepared.map((p) => p.item.name)
  let message = restored.length
    ? `Backup restored: the files and ${restored.length === 1 ? 'database' : 'databases'} ${list(restored)}.`
    : 'Backup restored successfully.'
  if (selection.missing.length) {
    message += ` This backup holds no copy of ${list(selection.missing)}, so ${selection.missing.length === 1 ? 'it was' : 'they were'} left unchanged.`
  }
  return { ok: true, message, databases: restored, notInBackup: selection.missing }
}

// ─── Safety copy retention ───────────────────────────────────────────────

/**
 * Delete safety copies older than 24 h under <backupsRoot>/<projectId>/_pre-restore/.
 * Pass `projectDir` to sweep one site only.
 */
export async function prunePreRestoreDumps(
  backupsRoot: string,
  opts: { projectDir?: string; now?: number; maxAgeMs?: number } = {}
): Promise<number> {
  const now = opts.now ?? Date.now()
  const maxAge = opts.maxAgeMs ?? PRE_RESTORE_KEEP_MS
  const dirs = opts.projectDir
    ? [opts.projectDir]
    : (await readdir(backupsRoot).catch(() => [] as string[])).map((d) => path.join(backupsRoot, d))
  let removed = 0
  for (const d of dirs) {
    const safety = path.join(d, PRE_RESTORE_SUBDIR)
    for (const n of await readdir(safety).catch(() => [] as string[])) {
      const f = path.join(safety, n)
      const s = await stat(f).catch(() => null)
      if (!s?.isFile() || now - s.mtimeMs < maxAge) continue
      await rm(f, { force: true }).catch(() => {})
      removed++
    }
  }
  return removed
}
