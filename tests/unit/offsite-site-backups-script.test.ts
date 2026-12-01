/**
 * deploy/scripts/offsite-site-backups.sh — the generic off-site staging of
 * every website (replacing a restic job that hard-coded one site and aborted
 * entirely when that site's DB container was replaced).
 *
 * Runs the real script with stub `docker` and `rsync` (DOCKER_BIN/RSYNC_BIN),
 * so it needs bash + gzip but no Docker. Skipped where bash is unavailable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(process.cwd(), 'deploy', 'scripts', 'offsite-site-backups.sh')
const hasBash = Bun.spawnSync(['bash', '-c', 'command -v gzip >/dev/null && echo ok']).stdout.toString().trim() === 'ok'

/** A path as bash sees it (Git Bash on Windows wants /c/...). */
function posix(p: string): string {
  if (process.platform !== 'win32') return p
  return Bun.spawnSync(['bash', '-c', 'cygpath -u "$1"', '_', p]).stdout.toString().trim()
}

let dir: string
let projects: string
let work: string
let bin: string

function run(env: Record<string, string> = {}) {
  const r = Bun.spawnSync(['bash', posix(SCRIPT), posix(work)], {
    env: {
      ...process.env,
      PROJECTS_ROOT: posix(projects),
      DOCKER_BIN: `${posix(bin)}/docker`,
      RSYNC_BIN: `${posix(bin)}/rsync`,
      ...env,
    },
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

beforeAll(() => {
  if (!hasBash) return
  dir = mkdtempSync(join(tmpdir(), 'site-backups-'))
  projects = join(dir, 'projects')
  work = join(dir, 'work')
  bin = join(dir, 'bin')
  for (const site of ['site-a', 'site-b']) {
    mkdirSync(join(projects, site, 'wp-content'), { recursive: true })
    writeFileSync(join(projects, site, 'index.php'), `<?php // ${site}\n`)
  }
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'rsync'),
    [
      '#!/usr/bin/env bash',
      'args=("$@"); n=${#args[@]}; src="${args[n-2]}"; dst="${args[n-1]}"',
      'if [ -n "${RSYNC_FAIL:-}" ] && [[ "$src" == *"$RSYNC_FAIL"* ]]; then echo "rsync: boom" >&2; exit 23; fi',
      'mkdir -p "$dst" && cp -a "$src." "$dst"',
      '',
    ].join('\n')
  )
  writeFileSync(
    join(bin, 'docker'),
    [
      '#!/usr/bin/env bash',
      'case "$1" in',
      '  ps) printf "deployhub-db-good\\ndeployhub-db-bad\\nunrelated-app\\n" ;;',
      '  exec)',
      '    if [ "$2" = "deployhub-db-bad" ] && [ -z "${DB_BAD_OK:-}" ]; then echo "container gone" >&2; exit 1; fi',
      '    if [ "$2" = "unrelated-app" ]; then echo "must not be dumped" >&2; exit 9; fi',
      '    for i in $(seq 1 400); do echo "INSERT INTO t VALUES ($i, \'$2 row $i $RANDOM\');"; done ;;',
      'esac',
      '',
    ].join('\n')
  )
  chmodSync(join(bin, 'rsync'), 0o755)
  chmodSync(join(bin, 'docker'), 0o755)
})

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('offsite-site-backups.sh', () => {
  it('passes bash -n', () => {
    if (!hasBash) return
    const r = Bun.spawnSync(['bash', '-n', posix(SCRIPT)])
    expect(r.stderr.toString()).toBe('')
    expect(r.exitCode).toBe(0)
  })

  it('refuses a missing or unsafe work dir', () => {
    if (!hasBash) return
    expect(Bun.spawnSync(['bash', posix(SCRIPT)]).exitCode).toBe(2)
    expect(Bun.spawnSync(['bash', posix(SCRIPT), 'relative/dir']).exitCode).toBe(2)
    expect(Bun.spawnSync(['bash', posix(SCRIPT), '/']).exitCode).toBe(2)
    expect(Bun.spawnSync(['bash', posix(SCRIPT), '/var']).exitCode).toBe(2)
  })

  it('backs up every site and database, continues past failures, exits 1 at the end', () => {
    if (!hasBash) return
    const r = run({ RSYNC_FAIL: 'projects/site-b/' })
    expect(r.code).toBe(1)
    // The failing site and database did not stop the others.
    expect(readFileSync(join(work, 'sites', 'site-a', 'index.php'), 'utf8')).toContain('site-a')
    expect(statSync(join(work, 'databases', 'deployhub-db-good.sql.gz')).size).toBeGreaterThan(100)
    expect(existsSync(join(work, 'databases', 'deployhub-db-bad.sql.gz'))).toBe(false)
    expect(existsSync(join(work, 'databases', 'deployhub-db-bad.sql.gz.partial'))).toBe(false)
    // Only deployhub-db-* containers are dumped.
    expect(existsSync(join(work, 'databases', 'unrelated-app.sql.gz'))).toBe(false)
    const manifest = readFileSync(join(work, 'MANIFEST.txt'), 'utf8')
    expect(manifest).toContain('site site-a ok')
    expect(manifest).toMatch(/failed=.*files:site-b/)
    expect(manifest).toMatch(/failed=.*db:deployhub-db-bad/)
    expect(r.err).toContain('deployhub-db-bad')
  })

  it('exits 0 when everything succeeds and drops copies of deleted sites', () => {
    if (!hasBash) return
    rmSync(join(projects, 'site-b'), { recursive: true, force: true })
    mkdirSync(join(work, 'sites', 'site-b'), { recursive: true })
    const r = run({ DB_BAD_OK: '1' })
    expect(r.code).toBe(0)
    expect(existsSync(join(work, 'sites', 'site-b'))).toBe(false)
    expect(existsSync(join(work, 'sites', 'site-a', 'index.php'))).toBe(true)
    expect(statSync(join(work, 'databases', 'deployhub-db-bad.sql.gz')).size).toBeGreaterThan(100)
    expect(readFileSync(join(work, 'MANIFEST.txt'), 'utf8')).not.toContain('failed=')
  })
})
