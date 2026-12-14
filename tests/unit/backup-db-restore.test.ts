/**
 * Local website restore also restores the databases (backup-db-restore.ts).
 *
 * Driven through a fake `run` (no Docker, no shell): which dump is picked per
 * engine, the exact commands (never a password on any command line), the
 * order stop → files → databases → start, safety copies and rollback.
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { gzipSync } from 'zlib'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildDumpCheckCommand,
  buildImportCommand,
  buildSafetyDumpCommand,
  parseDumpCheck,
  prunePreRestoreDumps,
  restoreFilesAndDatabases,
  selectDumps,
  type PlannedDump,
  type RunFn,
} from '../../src/lib/vps/backup-db-restore'
import { IN_CONTAINER_SQL_CLIENT } from '../../src/lib/migration/wordpress'

let dir: string
let archive: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'apsamo-dbrestore-'))
  archive = join(dir, '2026-12-01T00-00-00-000Z-abcd1234.tar.gz')
  writeFileSync(archive, gzipSync(Buffer.from('files')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const SQL = '-- MariaDB dump\n--\n-- Current Database: `wp_shop_1a2b`\n--\nCREATE TABLE t (id int);\n'
const writeDump = (name: string, ext: string, body: Buffer | string) => writeFileSync(`${archive}.db-${name}.${ext}`, body)

/** Fake server shell: records every command, answers by kind. */
function fakeRun(opts: { check?: (cmd: string) => string; failImport?: (cmd: string) => boolean; failSafety?: boolean; failCheck?: boolean; failTar?: boolean } = {}) {
  const commands: string[] = []
  const run: RunFn = async (cmd) => {
    commands.push(cmd)
    const ok = { exitCode: 0, stdout: '', stderr: '' }
    if (cmd.includes(' END { print')) {
      if (opts.failCheck) return { exitCode: 1, stdout: '', stderr: 'gzip: unexpected end of file' }
      return { ...ok, stdout: opts.check ? opts.check(cmd) : 'multi 1 42\n' }
    }
    if (cmd.includes('| gzip >')) return opts.failSafety ? { exitCode: 1, stdout: '', stderr: 'Access denied' } : ok
    if (cmd.startsWith('tar -xzf')) return opts.failTar ? { exitCode: 2, stdout: 'tar: corrupt', stderr: '' } : ok
    if (cmd.includes('docker exec -i')) {
      return opts.failImport?.(cmd) ? { exitCode: 1, stdout: 'ERROR 1064 (42000) at line 9', stderr: '' } : ok
    }
    return ok
  }
  const kinds = () =>
    commands.map((c) =>
      c.includes(' END { print') ? 'check'
      : c.includes('| gzip >') ? 'safety'
      : c.startsWith('docker stop') ? 'stop'
      : c.startsWith('docker start') ? 'start'
      : c.startsWith('rm -rf') ? 'clear'
      : c.startsWith('tar -xzf') ? 'extract'
      : c.includes('docker exec -i') ? (c.includes('_pre-restore') ? 'rollback' : 'import')
      : 'other'
    )
  return { run, commands, kinds }
}

const MARIA = { name: 'wp_shop_1a2b', type: 'mariadb', externalRef: 'deployhub-db-shop-1a2b' }
const PG = { name: 'app_data', type: 'postgres', externalRef: 'deployhub-db-app-9f9f' }

function input(run: RunFn, databases: Array<{ name: string; type: string; externalRef: string | null }>) {
  const logs: string[] = []
  return {
    logs,
    args: {
      run,
      log: (m: string) => logs.push(m),
      archivePath: archive,
      projectRoot: join(dir, 'live'),
      appContainer: 'deployhub-shop',
      databases,
      safetyDir: join(dir, '_pre-restore'),
      now: new Date('2026-12-14T10:00:00Z'),
    },
  }
}

describe('dump selection', () => {
  test('picks the dump per engine and detects gzip by content, not by name', async () => {
    writeDump('wp_shop_1a2b', 'sql.gz', gzipSync(SQL))
    writeDump('app_data', 'sql', 'CREATE TABLE x (id int);\n')
    writeDump('main', 'sqlite', 'SQLite format 3\0')
    // Named .sql.gz but plain text: must be read with cat, not gzip.
    writeDump('wp_plain', 'sql.gz', SQL)
    const sel = await selectDumps(archive, [
      MARIA,
      PG,
      { name: 'main', type: 'sqlite', externalRef: join(dir, 'db', 'main.db') },
      { name: 'wp_plain', type: 'mysql', externalRef: 'deployhub-db-plain' },
      { name: 'wp_absent', type: 'mariadb', externalRef: 'deployhub-db-absent' },
    ])
    expect(sel.invalid).toEqual([])
    expect(sel.missing).toEqual(['wp_absent'])
    const by = Object.fromEntries(sel.planned.map((p) => [p.name, p]))
    expect(by.wp_shop_1a2b).toMatchObject({ engine: 'mysql', gzip: true, target: 'deployhub-db-shop-1a2b', dumpPath: `${archive}.db-wp_shop_1a2b.sql.gz` })
    expect(by.app_data).toMatchObject({ engine: 'postgres', gzip: false, dumpPath: `${archive}.db-app_data.sql` })
    expect(by.main).toMatchObject({ engine: 'sqlite', dumpPath: `${archive}.db-main.sqlite` })
    expect(by.wp_plain.gzip).toBe(false)
    expect(buildImportCommand(by.wp_plain, 'single')).toContain(`cat '${by.wp_plain.dumpPath}'`)
    expect(buildImportCommand(by.wp_shop_1a2b, 'multi')).toContain(`gzip -dc '${by.wp_shop_1a2b.dumpPath}'`)
  })

  test('a dump that exists but cannot be placed is invalid, never silently skipped', async () => {
    writeDump('wp_nocontainer', 'sql.gz', gzipSync(SQL))
    writeDump('odd', 'bak', 'x')
    writeDump('Bad-Name', 'sql.gz', gzipSync(SQL))
    const sel = await selectDumps(archive, [
      { name: 'wp_nocontainer', type: 'mariadb', externalRef: null },
      { name: 'odd', type: 'mariadb', externalRef: 'c' },
      { name: 'Bad-Name', type: 'mariadb', externalRef: 'c' },
      { name: 'wp_unknown', type: 'mongodb', externalRef: 'c' },
    ])
    expect(sel.invalid.sort()).toEqual(['Bad-Name', 'odd', 'wp_nocontainer'])
    expect(sel.missing).toEqual(['wp_unknown'])
    expect(sel.planned).toEqual([])
  })
})

describe('command construction', () => {
  const maria: PlannedDump = { name: 'wp_shop_1a2b', engine: 'mysql', target: 'deployhub-db-shop-1a2b', dumpPath: '/b/x.tar.gz.db-wp_shop_1a2b.sql.gz', gzip: true }
  const pg: PlannedDump = { name: 'app_data', engine: 'postgres', target: 'deployhub-db-app-9f9f', dumpPath: '/b/x.tar.gz.db-app_data.sql.gz', gzip: true }

  test('MariaDB import: docker exec -i into the container, root password only from the container env', () => {
    const cmd = buildImportCommand(maria, 'multi')
    expect(cmd).toContain("docker exec -i 'deployhub-db-shop-1a2b' sh -c")
    expect(cmd).toContain('MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-$MYSQL_ROOT_PASSWORD}"; export MYSQL_PWD;')
    expect(cmd).toContain(IN_CONTAINER_SQL_CLIENT)
    expect(cmd).toContain('-u root')
    // No password on any command line: no -p<x>, no --password.
    expect(cmd).not.toMatch(/\s-p\S/)
    expect(cmd).not.toContain('--password')
    expect(cmd).toContain('set -o pipefail;')
    // Multi-database dump: drop first, the section recreates; only this database's section.
    expect(cmd).toContain("'DROP DATABASE IF EXISTS `wp_shop_1a2b`;'")
    expect(cmd).not.toContain('CREATE DATABASE `wp_shop_1a2b`')
    expect(cmd).toContain("awk -v db='wp_shop_1a2b'")
    const single = buildImportCommand(maria, 'single')
    expect(single).toContain("'CREATE DATABASE `wp_shop_1a2b`;' 'USE `wp_shop_1a2b`;'")
  })

  test('Postgres import: psql in its container, stops on the first error, recreates the database', () => {
    const cmd = buildImportCommand(pg, 'multi')
    expect(cmd).toContain("docker exec -i 'deployhub-db-app-9f9f' sh -c")
    expect(cmd).toContain('psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d postgres')
    expect(cmd).toContain(`'DROP DATABASE IF EXISTS "app_data" WITH (FORCE);' 'CREATE DATABASE "app_data";' '\\connect app_data'`)
    expect(cmd).toContain('-v multi=1')
    expect(cmd).not.toMatch(/PGPASSWORD|\s-p\S/)
  })

  test('safety dump: whole database with routines, gzipped to the local safety path, size-checked', () => {
    const m = buildSafetyDumpCommand(maria, '/s/_pre-restore/t-wp_shop_1a2b.sql.gz')
    expect(m).toContain('--single-transaction --quick --routines --triggers --events --databases "$1"')
    expect(m).toContain("sh 'wp_shop_1a2b' | gzip > '/s/_pre-restore/t-wp_shop_1a2b.sql.gz'")
    expect(m).toContain("mkdir -p '/s/_pre-restore'")
    expect(m).toContain('umask 077')
    expect(m).not.toMatch(/\s-p\S/)
    const p = buildSafetyDumpCommand(pg, '/s/_pre-restore/t-app_data.sql.gz')
    expect(p).toContain('pg_dump -U "${POSTGRES_USER:-postgres}" "$1"')
  })

  test('the dump check tests gzip integrity first', () => {
    expect(buildDumpCheckCommand(maria)).toMatch(/^set -o pipefail; gzip -t '\/b\/x\.tar\.gz\.db-wp_shop_1a2b\.sql\.gz' && gzip -dc/)
    expect(buildDumpCheckCommand({ ...maria, gzip: false })).not.toContain('gzip -t')
    expect(parseDumpCheck('multi 1 120\n')).toEqual({ format: 'multi', found: true, lines: 120 })
    expect(parseDumpCheck('single 0 7')).toEqual({ format: 'single', found: false, lines: 7 })
    expect(parseDumpCheck('garbage')).toBeNull()
  })
})

describe('restoreFilesAndDatabases', () => {
  test('order: check → safety copy → stop → files → databases → start; result names the databases', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    writeDump(PG.name, 'sql.gz', gzipSync('-- Database "app_data" dump\n'))
    const f = fakeRun()
    const { args, logs } = input(f.run, [MARIA, PG])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(true)
    expect(r.databases).toEqual([MARIA.name, PG.name])
    expect(r.message).toBe(`Backup restored: the files and databases ${MARIA.name}, ${PG.name}.`)
    expect(f.kinds()).toEqual(['check', 'safety', 'check', 'safety', 'stop', 'clear', 'extract', 'import', 'import', 'start'])
    // The safety copies go next to the backups, stamped, one per database.
    const safety = f.commands.filter((c) => c.includes('| gzip >'))
    expect(safety[0]).toContain(join(dir, '_pre-restore', `2026-12-14T10-00-00-000Z-${MARIA.name}.sql.gz`))
    expect(logs).toContain(`Restored database ${MARIA.name}.`)
  })

  test('a failed import puts EVERY database touched back from its safety copy, and the site is started', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    writeDump(PG.name, 'sql.gz', gzipSync('x'))
    // The second import (Postgres) fails; its rollback import must succeed.
    const f = fakeRun({ failImport: (cmd) => cmd.includes(`db-${PG.name}.sql.gz`) })
    const { args } = input(f.run, [MARIA, PG])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.databases).toEqual([])
    expect(r.message).toContain(`database ${PG.name} could not be restored`)
    expect(r.message).toContain('put back exactly as they were')
    expect(f.kinds()).toEqual([
      'check', 'safety', 'check', 'safety', 'stop', 'clear', 'extract',
      'import', 'import', // maria ok, pg fails
      'check', 'rollback', 'check', 'rollback', // pg then maria, from the safety copies
      'start',
    ])
    const rollbacks = f.commands.filter((c) => c.includes('docker exec -i') && c.includes('_pre-restore'))
    expect(rollbacks[0]).toContain(`-${PG.name}.sql.gz`)
    expect(rollbacks[0]).toContain("docker exec -i 'deployhub-db-app-9f9f'")
    expect(rollbacks[1]).toContain(`-${MARIA.name}.sql.gz`)
    // Safety copies are gzip: read with gzip -dc.
    expect(rollbacks[1]).toContain('gzip -dc')
  })

  test('a rollback that also fails says so, and keeps the safety copy for support', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    const f = fakeRun({ failImport: () => true })
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('could not be put back automatically')
    expect(r.message).toContain('contact support')
    expect(f.kinds().at(-1)).toBe('start')
  })

  test('a damaged dump stops the restore before anything changes', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL).subarray(0, 10))
    const f = fakeRun({ failCheck: true })
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('Nothing was changed')
    expect(f.kinds()).toEqual(['check'])
  })

  test('a multi-database dump without this database is refused (it would empty the database)', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    const f = fakeRun({ check: () => 'multi 0 300' })
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(f.kinds()).toEqual(['check'])
  })

  test('a failed safety copy stops the restore before anything changes', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    const f = fakeRun({ failSafety: true })
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('safety copy')
    expect(r.message).toContain('Nothing was changed')
    expect(f.kinds()).toEqual(['check', 'safety'])
  })

  test('files that fail to extract leave the databases untouched and the site started', async () => {
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    const f = fakeRun({ failTar: true })
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('databases were not changed')
    expect(r.message).not.toContain('tar')
    expect(f.kinds()).toEqual(['check', 'safety', 'stop', 'clear', 'extract', 'start'])
  })

  test('a database the backup has no copy of is left alone and named in the result', async () => {
    const f = fakeRun()
    const { args } = input(f.run, [MARIA])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(true)
    expect(r.databases).toEqual([])
    expect(r.notInBackup).toEqual([MARIA.name])
    expect(r.message).toContain(`holds no copy of ${MARIA.name}`)
    expect(f.kinds()).toEqual(['stop', 'clear', 'extract', 'start'])
  })

  test('an unrestorable dump refuses the whole restore', async () => {
    writeDump('wp_x', 'sql.gz', gzipSync(SQL))
    const f = fakeRun()
    const { args } = input(f.run, [{ name: 'wp_x', type: 'mariadb', externalRef: null }])
    const r = await restoreFilesAndDatabases(args)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('Nothing was changed')
    expect(f.commands).toEqual([])
  })

  test('SQLite is copied back, with a safety copy that a later failure restores', async () => {
    const live = join(dir, 'db', 'main.db')
    mkdirSync(join(dir, 'db'))
    writeFileSync(live, 'CURRENT')
    writeDump('main', 'sqlite', 'FROM-BACKUP')
    writeDump(MARIA.name, 'sql.gz', gzipSync(SQL))
    const sqlite = { name: 'main', type: 'sqlite', externalRef: live }

    // Success: the file is the backup's.
    let f = fakeRun()
    let r = await restoreFilesAndDatabases(input(f.run, [sqlite, MARIA]).args)
    expect(r.ok).toBe(true)
    expect(readFileSync(live, 'utf8')).toBe('FROM-BACKUP')
    expect(r.databases).toEqual(['main', MARIA.name])

    // The MariaDB import fails after SQLite was replaced: SQLite goes back too.
    writeFileSync(live, 'CURRENT-2')
    f = fakeRun({ failImport: (cmd) => !cmd.includes('_pre-restore') })
    r = await restoreFilesAndDatabases({ ...input(f.run, [sqlite, MARIA]).args, now: new Date('2026-12-14T11:00:00Z') })
    expect(r.ok).toBe(false)
    expect(r.message).toContain('put back exactly as they were')
    expect(readFileSync(live, 'utf8')).toBe('CURRENT-2')
  })
})

describe('safety copy retention', () => {
  test('copies older than 24 h are deleted, newer ones kept', async () => {
    const site = join(dir, 'backups', 'proj1')
    const safety = join(site, '_pre-restore')
    mkdirSync(safety, { recursive: true })
    const old = join(safety, 'old-wp.sql.gz')
    const fresh = join(safety, 'fresh-wp.sql.gz')
    writeFileSync(old, 'x')
    writeFileSync(fresh, 'y')
    const now = Date.now()
    utimesSync(old, new Date(now - 25 * 3600_000), new Date(now - 25 * 3600_000))
    // A backup archive in the site folder is never touched.
    writeFileSync(join(site, 'a.tar.gz'), 'z')
    utimesSync(join(site, 'a.tar.gz'), new Date(0), new Date(0))
    expect(await prunePreRestoreDumps(join(dir, 'backups'), { now })).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(join(site, 'a.tar.gz'))).toBe(true)
  })
})
