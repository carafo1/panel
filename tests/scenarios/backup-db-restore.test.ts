/**
 * Local restore of a website backup restores its databases too — run through
 * a REAL shell (bash, gzip, awk, tar) with a fake `docker` on PATH that
 * records what each container would have received. No Docker needed.
 *
 *   - MariaDB `--all-databases` dump: only the site database's section is
 *     imported (never the `mysql` system schema), after DROP DATABASE
 *   - pg_dumpall dump: only the site database's section, without the cluster
 *     roles, its own CREATE DATABASE or \restrict lines
 *   - the safety copy of the current database lands in _pre-restore/, and a
 *     failed import is rolled back from it
 *   - a truncated gzip dump is refused before anything changes
 *   - no password on any docker command line
 */
import { setDefaultTimeout, describe, it, expect, beforeAll, afterAll } from 'bun:test'
setDefaultTimeout(30_000)
import { gzipSync, gunzipSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { restoreFilesAndDatabases, type RunFn } from '@/lib/vps/backup-db-restore'

const bash = Bun.which('bash')
const haveShell =
  !!bash && !/system32/i.test(bash) && !!Bun.which('gzip') && !!Bun.which('awk') && !!Bun.which('tar')

let root: string
/** Windows → MSYS path for the shell (identity on Linux/macOS). */
const sh = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p)

const DUMP_HEADER = Array.from({ length: 12 }, (_, i) => `-- dump header line ${i} ${'x'.repeat(i * 7)}\n`).join('')

let caseNo = 0
function newCase(opts: { current: string; failImport?: number }) {
  const dir = join(root, `case${++caseNo}`)
  const shim = join(dir, 'shim')
  const capture = join(dir, 'capture')
  mkdirSync(shim, { recursive: true })
  mkdirSync(capture, { recursive: true })
  // A real dump starts with a header of well over 100 bytes (the safety copy
  // is refused below that); the fake one gets a comparable header.
  writeFileSync(join(dir, 'current.sql'), `${DUMP_HEADER}${opts.current}`)
  // Fake docker: `exec -i` stores stdin as import-<n>.sql; `exec` without -i
  // prints the "current" database (the safety dump); stop/start succeed.
  writeFileSync(
    join(shim, 'docker'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$FAKE_DIR/argv.log"',
      'if [ "$1" = exec ] && [ "$2" = -i ]; then',
      '  n=$(ls "$FAKE_DIR" | grep -c "^import-")',
      '  cat > "$FAKE_DIR/import-$n.sql"',
      '  if [ "$n" = "$FAKE_FAIL_IMPORT" ]; then echo "ERROR 1064 (42000) at line 3"; exit 1; fi',
      '  exit 0',
      'fi',
      'if [ "$1" = exec ]; then cat "$FAKE_CURRENT"; exit 0; fi',
      'exit 0',
      '',
    ].join('\n')
  )
  chmodSync(join(shim, 'docker'), 0o755)
  const env = {
    ...process.env,
    PATH: `${shim}${delimiter}${process.env.PATH}`,
    FAKE_DIR: sh(capture),
    FAKE_CURRENT: sh(join(dir, 'current.sql')),
    FAKE_FAIL_IMPORT: opts.failImport === undefined ? '-1' : String(opts.failImport),
  }
  const commands: string[] = []
  const run: RunFn = async (cmd) => {
    commands.push(cmd)
    // Every path under the temp root is single-quoted in the command.
    const translated = cmd.split("'").map((part) => (part.startsWith(root) ? sh(part) : part)).join("'")
    // From a script file, not `bash -c`: on Windows the argv round trip to
    // MSYS bash eats backslashes (\connect, \restrict). Production runs the
    // command through `bash -lc` on Linux, where argv is passed unchanged.
    const script = join(dir, `cmd-${commands.length}.sh`)
    writeFileSync(script, translated)
    const p = Bun.spawnSync([bash!, sh(script)], { env, stdout: 'pipe', stderr: 'pipe' })
    return { exitCode: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() }
  }
  // The files archive: one file.
  const src = join(dir, 'src')
  mkdirSync(src)
  writeFileSync(join(src, 'wp-config.php'), '<?php // restored')
  const archive = join(dir, 'backups', '2026-12-01T00-00-00-000Z-abcd1234.tar.gz')
  mkdirSync(join(dir, 'backups'))
  mkdirSync(join(dir, 'live'))
  writeFileSync(join(dir, 'live', 'stale.txt'), 'old')
  const t = Bun.spawnSync([bash!, '-c', `tar -czf '${sh(archive)}' -C '${sh(src)}' .`], { env })
  if (t.exitCode !== 0) throw new Error(`tar: ${t.stderr.toString()}`)
  const imports = () =>
    readdirSync(capture)
      .filter((n) => n.startsWith('import-'))
      .sort()
      .map((n) => readFileSync(join(capture, n), 'utf8'))
  const argv = () => (existsSync(join(capture, 'argv.log')) ? readFileSync(join(capture, 'argv.log'), 'utf8') : '')
  const args = (databases: Array<{ name: string; type: string; externalRef: string | null }>) => ({
    run,
    log: () => {},
    archivePath: archive,
    projectRoot: join(dir, 'live'),
    appContainer: 'deployhub-shop',
    databases,
    safetyDir: join(dir, 'backups', '_pre-restore'),
    now: new Date('2026-12-14T10:00:00Z'),
  })
  return { dir, archive, imports, argv, args, commands }
}

const MARIA_ALL = [
  '/*M!999999\\- enable the sandbox mode */',
  '-- MariaDB dump 10.19',
  '/*!40101 SET NAMES utf8mb4 */;',
  '--',
  '-- Current Database: `mysql`',
  '--',
  'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `mysql`;',
  'USE `mysql`;',
  "INSERT INTO `global_priv` VALUES ('%','root','{\"authentication_string\":\"*OLD\"}');",
  '--',
  '-- Current Database: `wp_shop_1a2b`',
  '--',
  'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `wp_shop_1a2b` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;',
  'USE `wp_shop_1a2b`;',
  'DROP TABLE IF EXISTS `wp_options`;',
  "INSERT INTO `wp_options` VALUES (1,'siteurl','https://shop.example');",
  '',
].join('\n')

const PG_ALL = [
  '\\restrict AbC',
  '--',
  '-- Roles',
  '--',
  'CREATE ROLE app_data;',
  "ALTER ROLE app_data WITH SUPERUSER LOGIN PASSWORD 'SCRAM-SHA-256$old';",
  '\\unrestrict AbC',
  '--',
  '-- Database "template1" dump',
  '--',
  '\\connect template1',
  'SELECT 1;',
  '--',
  '-- Database "app_data" dump',
  '--',
  '\\restrict XyZ',
  "CREATE DATABASE app_data WITH TEMPLATE = template0 ENCODING = 'UTF8';",
  'ALTER DATABASE app_data OWNER TO app_data;',
  "\\connect -reuse-previous=on \"dbname='app_data'\"",
  'CREATE TABLE notes (body text);',
  'COPY public.notes (body) FROM stdin;',
  'CREATE DATABASE is just text in a row here',
  '\\.',
  '\\unrestrict XyZ',
  '--',
  '-- Database "postgres" dump',
  '--',
  '\\connect postgres',
  'SELECT 2;',
  '',
].join('\n')

const MARIA = { name: 'wp_shop_1a2b', type: 'mariadb', externalRef: 'deployhub-db-shop-1a2b' }
const PG = { name: 'app_data', type: 'postgres', externalRef: 'deployhub-db-app-9f9f' }

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'apsamo-dbrestore-sh-'))
})
afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* Windows may hold a handle */
  }
})

describe.skipIf(!haveShell)('local restore through a real shell (fake docker)', () => {
  it('MariaDB: files restored, only the site database imported (no mysql schema), safety copy kept', async () => {
    const c = newCase({ current: '-- Current Database: `wp_shop_1a2b`\nCREATE DATABASE `wp_shop_1a2b`;\nUSE `wp_shop_1a2b`;\nSELECT "current";\n' })
    writeFileSync(`${c.archive}.db-${MARIA.name}.sql.gz`, gzipSync(MARIA_ALL))
    const r = await restoreFilesAndDatabases(c.args([MARIA]))
    expect(r).toMatchObject({ ok: true, databases: [MARIA.name] })
    expect(r.message).toBe(`Backup restored: the files and database ${MARIA.name}.`)

    // Files: the old folder content is gone, the archive's is there.
    expect(existsSync(join(c.dir, 'live', 'stale.txt'))).toBe(false)
    expect(readFileSync(join(c.dir, 'live', 'wp-config.php'), 'utf8')).toBe('<?php // restored')

    const [sql] = c.imports()
    expect(sql.startsWith('DROP DATABASE IF EXISTS `wp_shop_1a2b`;\n')).toBe(true)
    expect(sql).toContain('SET NAMES utf8mb4') // header kept
    expect(sql).toContain("INSERT INTO `wp_options` VALUES (1,'siteurl','https://shop.example');")
    expect(sql).toContain('DEFAULT CHARACTER SET utf8mb4') // the section's own CREATE DATABASE
    expect(sql).not.toContain('global_priv') // the mysql system schema is never replayed
    expect(sql).not.toContain('`mysql`')

    // Safety copy of the current database, gzipped, next to the backups.
    const safety = join(c.dir, 'backups', '_pre-restore', `2026-12-14T10-00-00-000Z-${MARIA.name}.sql.gz`)
    expect(gunzipSync(readFileSync(safety)).toString()).toContain('SELECT "current";')

    // Order and credentials on the docker command lines.
    const argv = c.argv()
    const lines = argv.trim().split('\n')
    expect(lines[0]).toMatch(/^exec deployhub-db-shop-1a2b sh -c /) // safety dump
    expect(lines[1]).toBe('stop deployhub-shop')
    expect(lines[2]).toMatch(/^exec -i deployhub-db-shop-1a2b sh -c /)
    expect(lines[3]).toBe('start deployhub-shop')
    expect(argv).not.toMatch(/MYSQL_PWD=[^"]/)
    expect(argv).not.toMatch(/\s-p\S/)
    expect(argv).toContain('MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-$MYSQL_ROOT_PASSWORD}"')
  })

  it('Postgres (pg_dumpall): only the site database section, no roles, no own CREATE DATABASE, no \\restrict', async () => {
    const c = newCase({ current: 'CREATE TABLE notes (body text);\n' })
    writeFileSync(`${c.archive}.db-${PG.name}.sql.gz`, gzipSync(PG_ALL))
    const r = await restoreFilesAndDatabases(c.args([PG]))
    expect(r.ok).toBe(true)
    const [sql] = c.imports()
    expect(sql.split('\n').slice(0, 3)).toEqual([
      'DROP DATABASE IF EXISTS "app_data" WITH (FORCE);',
      'CREATE DATABASE "app_data";',
      '\\connect app_data',
    ])
    expect(sql).toContain('ALTER DATABASE app_data OWNER TO app_data;')
    expect(sql).toContain("\\connect -reuse-previous=on \"dbname='app_data'\"")
    expect(sql).toContain('CREATE TABLE notes (body text);')
    // Row data that merely starts like a statement is kept.
    expect(sql).toContain('CREATE DATABASE is just text in a row here')
    expect(sql).not.toContain('WITH TEMPLATE = template0')
    expect(sql).not.toContain('CREATE ROLE')
    expect(sql).not.toContain('SCRAM')
    expect(sql).not.toContain('template1')
    expect(sql).not.toContain('SELECT 2;')
    expect(sql).not.toMatch(/\\(un)?restrict/)
    expect(c.argv()).toContain('psql -X -q -v ON_ERROR_STOP=1')
  })

  it('a failed import is rolled back from the safety copy of the current database', async () => {
    const current = '-- Current Database: `wp_shop_1a2b`\nCREATE DATABASE `wp_shop_1a2b`;\nUSE `wp_shop_1a2b`;\nSELECT "current";\n'
    const c = newCase({ current, failImport: 0 })
    writeFileSync(`${c.archive}.db-${MARIA.name}.sql.gz`, gzipSync(MARIA_ALL))
    const r = await restoreFilesAndDatabases(c.args([MARIA]))
    expect(r.ok).toBe(false)
    expect(r.message).toContain('put back exactly as they were')
    const [failed, rollback] = c.imports()
    expect(failed).toContain('https://shop.example')
    expect(rollback.startsWith('DROP DATABASE IF EXISTS `wp_shop_1a2b`;\n')).toBe(true)
    expect(rollback).toContain('SELECT "current";')
    expect(rollback).not.toContain('https://shop.example')
    expect(c.argv().trim().split('\n').at(-1)).toBe('start deployhub-shop')
  })

  it('a plain (not gzipped) dump is read as-is', async () => {
    const c = newCase({ current: 'x\n' })
    writeFileSync(`${c.archive}.db-${MARIA.name}.sql`, 'CREATE TABLE `t` (id int);\n')
    const r = await restoreFilesAndDatabases(c.args([MARIA]))
    expect(r.ok).toBe(true)
    // Single-database dump: the restore creates the database and selects it.
    expect(c.imports()[0]).toBe(
      'DROP DATABASE IF EXISTS `wp_shop_1a2b`;\nCREATE DATABASE `wp_shop_1a2b`;\nUSE `wp_shop_1a2b`;\nCREATE TABLE `t` (id int);\n'
    )
  })

  it('a truncated gzip dump is refused before anything changes', async () => {
    const c = newCase({ current: 'x\n' })
    const gz = gzipSync(MARIA_ALL)
    writeFileSync(`${c.archive}.db-${MARIA.name}.sql.gz`, gz.subarray(0, gz.length - 12))
    const r = await restoreFilesAndDatabases(c.args([MARIA]))
    expect(r.ok).toBe(false)
    expect(r.message).toContain('Nothing was changed')
    expect(c.argv()).toBe('') // no docker call at all: not stopped, not imported
    expect(existsSync(join(c.dir, 'live', 'stale.txt'))).toBe(true)
  })
})
