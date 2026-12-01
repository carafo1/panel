/**
 * tests/unit/database-names.test.ts
 *
 * QA D1 / D7: a customer-chosen database name reached an unquoted `sh -c`
 * readiness probe inside the database container and an SQLite file path, and
 * "Reset password" spawned docker on the panel host. Covered here:
 *
 *   - validateDatabaseName: shape, length, reserved names, injection strings
 *   - buildMysqlReadyProbe / buildPostgresReadyProbe: every value is ONE
 *     quoted shell word, never script text
 *   - buildPasswordResetCommand: SQL on stdin, password via MYSQL_PWD only,
 *     all values quoted
 *   - with bash available, both commands are run against a fake `docker`
 *     function: an injection payload in the name/user/password never runs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  validateDatabaseName,
  RESERVED_DATABASE_NAMES,
  shellQuoteStrict,
} from '../../src/lib/db-engine/names'
import { buildMysqlReadyProbe, buildPostgresReadyProbe } from '../../src/lib/vps/database'
import {
  buildPasswordResetCommand,
  passwordChangeStatements,
  friendlyResetFailure,
} from '../../src/lib/db-engine/password'

const INJECTIONS = [
  'x; touch /tmp/pwn #',
  '../../../evil',
  '$(id)',
  '`id`',
  "a'b",
  'a"b',
  'a b',
  'a|b',
  'a&&b',
  'a\nb',
  '-rf',
  'Shop', // upper case
  '1shop', // digit first
  '_shop',
  'shop-data',
  'shop.data',
  'ünïcode',
]

describe('validateDatabaseName', () => {
  it('accepts identifier-safe names', () => {
    for (const n of ['a', 'shop', 'shop_data', 'wp_site_01', 'a'.repeat(48)]) {
      expect(validateDatabaseName(n, 'mariadb')).toEqual({ ok: true, name: n })
    }
  })

  it('refuses injection strings and anything outside ^[a-z][a-z0-9_]{0,47}$', () => {
    for (const n of INJECTIONS) {
      const r = validateDatabaseName(n, 'mariadb')
      expect(r.ok).toBe(false)
    }
  })

  it('refuses names longer than 48 characters for every engine', () => {
    for (const e of ['mysql', 'mariadb', 'postgres', 'sqlite'] as const) {
      const r = validateDatabaseName('a'.repeat(49), e)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain('48')
    }
  })

  it('refuses engine-reserved names', () => {
    for (const n of RESERVED_DATABASE_NAMES) {
      const r = validateDatabaseName(n, 'postgres')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain('reserved')
    }
  })

  it('refuses empty and non-string values', () => {
    for (const v of ['', null, undefined, 42, {}, []]) {
      expect(validateDatabaseName(v).ok).toBe(false)
    }
  })
})

// ─── a small POSIX word splitter (enough for '…' and "…" quoting) ────────────

/** Split a command line into words; throws on unquoted shell metacharacters. */
function shellWords(cmd: string): string[] {
  const words: string[] = []
  let cur = ''
  let has = false
  let i = 0
  while (i < cmd.length) {
    const c = cmd[i]
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end < 0) throw new Error('unterminated single quote')
      cur += cmd.slice(i + 1, end)
      has = true
      i = end + 1
    } else if (c === '\\') {
      cur += cmd[i + 1]
      has = true
      i += 2
    } else if (c === ' ') {
      if (has) words.push(cur)
      cur = ''
      has = false
      i++
    } else if (/[;&|`$<>(){}\n"*?]/.test(c)) {
      if (has) words.push(cur)
      words.push(`<META ${c}>`)
      cur = ''
      has = false
      i++
    } else {
      cur += c
      has = true
      i++
    }
  }
  if (has) words.push(cur)
  return words
}

describe('readiness probes quote every value', () => {
  it('shellQuoteStrict always produces one literal word', () => {
    for (const v of INJECTIONS) expect(shellWords(shellQuoteStrict(v))).toEqual([v])
  })

  it('MySQL/MariaDB probe: values are positional arguments, never script text', () => {
    const evilName = 'x; touch /tmp/pwn #'
    const evilUser = "u'$(id)"
    const evilPass = 'p`id`"; rm -rf /'
    const cmd = buildMysqlReadyProbe('deployhub-db-a-1', evilUser, evilPass, evilName)
    const w = shellWords(cmd)
    expect(w.slice(0, 4)).toEqual(['docker', 'exec', 'deployhub-db-a-1', 'sh'])
    expect(w[4]).toBe('-c')
    // The script is one word and contains none of the values.
    const script = w[5]
    for (const v of [evilName, evilUser, evilPass]) expect(script).not.toContain(v)
    expect(script).toContain('"$1"')
    expect(script).toContain('"$3"')
    expect(script).toContain('MYSQL_PWD="$2"')
    expect(w.slice(6)).toEqual(['sh', evilUser, evilPass, evilName])
    // The password is not passed with -p.
    expect(script).not.toMatch(/-p/)
  })

  it('PostgreSQL probe quotes user and database', () => {
    const cmd = buildPostgresReadyProbe('c1', 'u; id', '$(id)')
    expect(shellWords(cmd)).toEqual(['docker', 'exec', 'c1', 'pg_isready', '-U', 'u; id', '-d', '$(id)'])
  })
})

describe('password reset command', () => {
  it('feeds SQL on stdin and the current password only via MYSQL_PWD', () => {
    const [sql] = passwordChangeStatements('Abc123')
    const cmd = buildPasswordResetCommand({
      container: 'deployhub-db-a-1',
      user: "wp_a'; id; '",
      currentPassword: "old'$(id)",
      sql,
    })
    const w = shellWords(cmd)
    expect(w[0]).toBe('printf')
    expect(w[2]).toBe(`${sql};`)
    expect(w[3]).toBe('<META |>')
    expect(w[4]).toBe("MYSQL_PWD=old'$(id)")
    expect(w.slice(5, 10)).toEqual(['docker', 'exec', '-i', '-e', 'MYSQL_PWD'])
    expect(w[10]).toBe('deployhub-db-a-1')
    expect(w).toContain("-uwp_a'; id; '")
    // Nothing but the one pipe is unquoted shell syntax.
    expect(w.filter((x) => x.startsWith('<META')).length).toBe(1)
    // The password never appears as a client flag.
    expect(w.some((x) => x.startsWith('-p'))).toBe(false)
  })

  it('only ever interpolates an alphanumeric password into SQL', () => {
    expect(() => passwordChangeStatements("x'); DROP USER root; --")).toThrow()
    expect(passwordChangeStatements('Abc123')).toHaveLength(3)
  })

  it('maps failures to customer-safe text', () => {
    expect(friendlyResetFailure('ERROR 1045 (28000): Access denied for user')).toContain('Access denied')
    const infra = friendlyResetFailure('Error response from daemon: No such container: deployhub-db-x')
    expect(infra).not.toContain('deployhub-db-x')
    expect(friendlyResetFailure('spawn docker ENOENT')).not.toContain('ENOENT')
  })
})

// ─── real shell, fake docker ─────────────────────────────────────────────────

describe('through a real shell (fake docker function)', () => {
  const bash = Bun.which('bash')
  let dir = ''
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'apsamo-dbname-')).replace(/\\/g, '/')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // `docker exec [-i] [-e VAR] <container> <cmd…>` runs <cmd…> locally; the
  // in-container clients (mariadb/mysql) do not exist, so the probe just fails.
  const fakeDocker = [
    'docker() {',
    '  shift',
    '  while [ "${1#-}" != "$1" ]; do if [ "$1" = -e ]; then shift; fi; shift; done',
    '  shift',
    '  "$@"',
    '}',
  ].join('\n')

  const run = (cmd: string) => {
    const r = Bun.spawnSync([bash as string, '-c', `${fakeDocker}\n${cmd}`])
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode }
  }

  it.skipIf(!bash)('an injection payload in the probe never executes', () => {
    const marker = `${dir}/pwned-probe`
    const payload = `x; touch ${marker} #`
    run(buildMysqlReadyProbe('c1', `u$(touch ${marker})`, `p\`touch ${marker}\``, payload))
    expect(existsSync(marker)).toBe(false)
  })

  it.skipIf(!bash)('the reset command delivers the SQL on stdin untouched', () => {
    const marker = `${dir}/pwned-reset`
    // Replace the mysql-family client with `cat` to observe stdin.
    const cmd = buildPasswordResetCommand({
      container: 'c1',
      user: `u$(touch ${marker})`,
      currentPassword: `old'; touch ${marker}; '`,
      sql: "SET PASSWORD = PASSWORD('Abc123')",
    }).replace(/'sh' '-c' '[^']*(?:'\\''[^']*)*' 'sh'/, 'cat_args')
    const r = run(`cat_args() { cat; }\n${cmd}`)
    expect(r.stdout).toBe("SET PASSWORD = PASSWORD('Abc123');\n")
    expect(existsSync(marker)).toBe(false)
  })
})
