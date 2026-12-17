/**
 * WordPress users: input validation, the last-administrator and reassign
 * rules, and the WP-CLI scripts. The scripts are also RUN in a real shell
 * against a stub `wp` (quoting must survive exactly; the server-side guards
 * must refuse), and the one-click sign-in mu-plugin is run in real PHP with
 * stubbed WordPress functions when a php binary is available.
 */
import { describe, it, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  needNewLogin,
  needEmail,
  needTypedPassword,
  needUserId,
  needExistingRole,
  needDisplayName,
  normaliseListQuery,
  checkRoleChange,
  checkDelete,
  buildCreateScript,
  buildSetRoleScript,
  buildSetPasswordScript,
  buildUpdateDetailsScript,
  buildDeleteScript,
  buildSignInScript,
  buildListScript,
  buildInspectScript,
  parseNetwork,
  NETWORK_SECTION,
  lastAdminGuard,
  generatePassword,
  toWpUser,
  EXIT,
} from '@/lib/vps/wordpress-users'
import { WP_SSO_PLUGIN, WP_SSO_PLUGIN_PATH } from '@/lib/vps/wordpress-sso-plugin'
import { wpActionPermission, SiteToolError, redactSecrets } from '@/lib/vps/wordpress'
import { sanitiseCommand } from '@/lib/vps/ssh'

const refuses = (fn: () => unknown, status = 400) => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(SiteToolError)
    expect((e as SiteToolError).status).toBe(status)
    return
  }
  throw new Error('expected a refusal')
}

describe('input validation', () => {
  it('usernames: WordPress characters, never an option-looking or shell-looking value', () => {
    for (const ok of ['jane', 'jane.doe', 'j_doe-2', 'shop@example.com', 'A1']) expect(needNewLogin(ok)).toBe(ok)
    for (const bad of ['', '-rf', '--require=x.php', '.hidden', 'a b', '$(id)', '`id`', 'x;rm', "o'neil", 'a'.repeat(61), 'ünï', 'a\nb']) {
      refuses(() => needNewLogin(bad))
    }
  })

  it('emails', () => {
    expect(needEmail(' jane@example.com ')).toBe('jane@example.com')
    for (const bad of ['', 'jane', 'jane@', '@x.com', '-x@example.com', "o'neil@example.com", 'a@b', 'a b@x.com', 'a@x.com\nb', `${'a'.repeat(95)}@x.com`]) {
      refuses(() => needEmail(bad))
    }
  })

  it('typed passwords: 12–128 characters, no control characters, quotes, backslashes or edge spaces', () => {
    expect(needTypedPassword('correct horse battery')).toBe('correct horse battery')
    expect(needTypedPassword('Pa$$w0rd-$(id)`x`;|&')).toBe('Pa$$w0rd-$(id)`x`;|&')
    for (const bad of ['short', 'a'.repeat(129), 'has\nnewline12', ' leadingspace12', 'trailingspace12 ', "quote'quote12", 'dbl"quote1234', 'back\\slash123', 42, null]) {
      refuses(() => needTypedPassword(bad))
    }
  })

  it('generated passwords are 24 URL-safe characters and differ each time', () => {
    const a = generatePassword()
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/)
    expect(generatePassword()).not.toBe(a)
  })

  it('user ids are positive integers only', () => {
    expect(needUserId(7)).toBe(7)
    expect(needUserId('42')).toBe(42)
    for (const bad of [0, -1, '0', '-1', '1e3', '1.5', '1; rm -rf /', '', null, undefined, '2147483648', 'abc', ' ', [1]]) refuses(() => needUserId(bad))
  })

  it('roles must exist on the site (from wp role list)', () => {
    const roles = [{ role: 'editor', name: 'Editor' }, { role: 'shop_manager', name: 'Shop manager' }]
    expect(needExistingRole('shop_manager', roles)).toBe('shop_manager')
    refuses(() => needExistingRole('administrator', roles))
    refuses(() => needExistingRole('Editor', roles))
    refuses(() => needExistingRole('editor; id', roles))
  })

  it('display names: optional, single line, no markup', () => {
    expect(needDisplayName(undefined)).toBeUndefined()
    expect(needDisplayName('  ')).toBeUndefined()
    expect(needDisplayName('María O’Brien')).toBe('María O’Brien')
    refuses(() => needDisplayName('a\nb'))
    refuses(() => needDisplayName('<script>'))
    refuses(() => needDisplayName('x'.repeat(101)))
  })

  it('list queries are clamped and searched safely', () => {
    expect(normaliseListQuery({})).toEqual({ page: 1, perPage: 50, role: null, search: null })
    expect(normaliseListQuery({ page: '3', perPage: '500', role: 'customer', search: ' bob ' })).toEqual({ page: 3, perPage: 100, role: 'customer', search: 'bob' })
    expect(normaliseListQuery({ page: '-2', perPage: '1' })).toMatchObject({ page: 1, perPage: 10 })
    refuses(() => normaliseListQuery({ role: 'Admin; id' }))
    refuses(() => normaliseListQuery({ search: 'a*b' }))
    refuses(() => normaliseListQuery({ search: 'x'.repeat(61) }))
  })

  it('WP-CLI user rows parse comma-separated roles', () => {
    expect(toWpUser({ ID: '5', user_login: 'a', display_name: 'A', user_email: 'a@x.com', user_registered: '2025-01-01 00:00:00', roles: 'customer,subscriber' }))
      .toEqual({ id: 5, login: 'a', displayName: 'A', email: 'a@x.com', roles: ['customer', 'subscriber'], registered: '2025-01-01 00:00:00' })
    expect(toWpUser({ ID: 6, user_login: 'b', roles: '' }).roles).toEqual([])
  })
})

describe('rules', () => {
  const admin = { id: 1, login: 'boss', roles: ['administrator'] }
  const editor = { id: 2, login: 'ed', roles: ['editor'] }

  it('the last administrator cannot be demoted', () => {
    refuses(() => checkRoleChange(admin, 'editor', [1]), 409)
    expect(() => checkRoleChange(admin, 'editor', [1, 3])).not.toThrow()
    expect(() => checkRoleChange(admin, 'administrator', [1])).not.toThrow()
    expect(() => checkRoleChange(editor, 'subscriber', [1])).not.toThrow()
  })

  it('removing needs another user to receive the content, and leaves an administrator', () => {
    refuses(() => checkDelete(editor, null, [1]))
    refuses(() => checkDelete(editor, editor, [1]))
    refuses(() => checkDelete(admin, editor, [1]), 409)
    expect(() => checkDelete(admin, editor, [1, 9])).not.toThrow()
    expect(() => checkDelete(editor, admin, [1])).not.toThrow()
    expect(() => buildDeleteScript(2, 2)).toThrow(SiteToolError)
  })

  it('permissions: listing is view, every change and the sign-in need data', () => {
    expect(wpActionPermission('user_list')).toBe('view')
    for (const a of ['user_create', 'user_set_role', 'user_set_password', 'user_update', 'user_delete', 'user_sign_in'] as const) expect(wpActionPermission(a)).toBe('data')
    expect(wpActionPermission('reset_admin_password')).toBe('owner')
    expect(wpActionPermission('cache_flush')).toBe('configure')
  })
})

describe('scripts', () => {
  it('quote every customer value and keep the password out of the command log', () => {
    const s = buildCreateScript({ login: 'jane', email: 'jane@example.com', role: 'editor', password: "p w$(id)`x`;&|", displayName: 'Jane "J" Doe', sendEmail: false })
    expect(s).toContain("--user_pass='p w$(id)`x`;&|'")
    expect(s).toContain(`--display_name='Jane "J" Doe'`)
    expect(s).not.toContain('--send-email')
    expect(buildCreateScript({ login: 'j', email: 'j@x.com', role: 'editor', password: 'x'.repeat(12), sendEmail: true })).toContain(' --send-email')
    expect(sanitiseCommand(buildSetPasswordScript(3, 'Secret-Pass-123'))).not.toContain('Secret-Pass-123')
    expect(redactSecrets('Success: Updated user 3 (Secret-Pass-123).', ['Secret-Pass-123'])).not.toContain('Secret-Pass-123')
  })

  it('list filters are quoted and searched with wildcards', () => {
    const s = buildListScript({ page: 2, perPage: 50, role: 'shop_manager', search: "o'neil" })
    expect(s).toContain('--role=shop_manager')
    expect(s).toContain(`--search='*o'\\''neil*'`)
    expect(s).toContain('--number=50 --paged=2')
    expect(s).toContain('wp role list')
  })

  it('a demotion of an administrator is guarded on the server; promotion is not', () => {
    expect(buildSetRoleScript(4, 'editor')).toContain(`exit ${EXIT.lastAdmin}`)
    expect(buildSetRoleScript(4, 'administrator')).not.toContain('exit')
  })

  it('the sign-in script stores only the token hash', () => {
    const token = randomBytes(32).toString('base64url')
    const hash = createHash('sha256').update(token).digest('hex')
    const s = buildSignInScript(7, hash)
    expect(s).not.toContain(token)
    expect(s).toContain(`"h" => "${hash}"`)
    expect(s).toContain(`set_transient("apsamo_sso_${hash.slice(0, 32)}"`)
    expect(() => buildSignInScript(7, "'; rm -rf /")).toThrow()
  })
})

// ─── Run the scripts in a real shell against a stub `wp` ─────────────────────

const BASH = Bun.which('bash') || (process.platform === 'win32' ? 'C:/Users/kct/dev/git/bin/bash.exe' : null)
const haveBash = !!BASH && (process.platform !== 'win32' || existsSync(BASH))

/**
 * `wp` stub: prints each argument on its own line as [arg]; answers the
 * guard's queries from ROLES_<id> / ADMIN_COUNT; `user get` fails for
 * unknown users. `eval` prints the marker the sign-in script expects.
 */
const STUB = `
wp() {
  case "$1 $2" in
    "user get")
      v=$(eval "printf '%s' \\"\\$ROLES_$3\\"")
      [ -n "$v" ] || return 1
      case "$4" in --field=roles) printf '%s\\n' "$v";; *) echo "$3";; esac
      return 0;;
    "user list") printf '%s\\n' "$ADMIN_COUNT"; return 0;;
    "option get") echo "https://shop.example.com"; return 0;;
    "eval "*) echo APSAMO_TOKEN_SET; return 0;;
  esac
  echo "WP $*" >> "$CALLS"
  for a in "$@"; do printf '[%s]\\n' "$a"; done
}
`

function runScript(script: string, env: Record<string, string> = {}, cwd?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'wp-users-'))
  const calls = join(dir, 'calls').replace(/\\/g, '/')
  writeFileSync(join(dir, 'script.sh'), `${STUB}\n${script}\n`)
  const r = Bun.spawnSync([BASH!, join(dir, 'script.sh').replace(/\\/g, '/')], {
    env: { ...process.env, CALLS: calls, ...env },
    cwd: cwd ?? dir,
  })
  const out = r.stdout.toString()
  const made = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''
  rmSync(dir, { recursive: true, force: true })
  return { code: r.exitCode, out, calls: made }
}

describe.skipIf(!haveBash)('scripts in a real shell', () => {
  it('pass hostile values to WP-CLI byte for byte, as single arguments', () => {
    const password = "p w$(touch pwned)`id`;&|'x" // quotes refused by validation, but quoting must still hold
    const r = runScript(buildCreateScript({ login: 'jane', email: 'jane@example.com', role: 'shop_manager', password, displayName: 'Jane $HOME Doe' }))
    expect(r.code).toBe(0)
    const args = r.out.trim().split('\n')
    expect(args).toEqual([
      '[user]', '[create]', '[jane]', '[jane@example.com]', '[--role=shop_manager]', `[--user_pass=${password}]`, '[--display_name=Jane $HOME Doe]', '[--porcelain]',
    ])
  })

  it('the last-administrator guard refuses a demotion on the server', () => {
    const r = runScript(buildSetRoleScript(1, 'editor'), { ROLES_1: 'administrator', ADMIN_COUNT: '1' })
    expect(r.code).toBe(EXIT.lastAdmin)
    expect(r.calls).toBe('') // set-role never ran
    const ok = runScript(buildSetRoleScript(1, 'editor'), { ROLES_1: 'administrator', ADMIN_COUNT: '2' })
    expect(ok.code).toBe(0)
    expect(ok.calls).toContain('WP user set-role 1 editor')
    // A user with several roles, one of them administrator, counts as one.
    expect(runScript(buildSetRoleScript(1, 'editor'), { ROLES_1: 'shop_manager, administrator', ADMIN_COUNT: '1' }).code).toBe(EXIT.lastAdmin)
    // Not an administrator: no count needed.
    expect(runScript(buildSetRoleScript(2, 'subscriber'), { ROLES_2: 'editor', ADMIN_COUNT: '1' }).code).toBe(0)
    // An administrator-like role name is not administrator.
    expect(runScript(buildSetRoleScript(2, 'subscriber'), { ROLES_2: 'wc_administrator_lite', ADMIN_COUNT: '1' }).code).toBe(0)
  })

  it('fails closed when the administrator count cannot be read', () => {
    expect(runScript(lastAdminGuard(1), { ROLES_1: 'administrator', ADMIN_COUNT: 'Error: db' }).code).toBe(EXIT.lastAdmin)
  })

  it('removal checks the receiver and the last administrator before deleting', () => {
    const del = buildDeleteScript(3, 1)
    expect(runScript(del, { ROLES_3: 'editor', ADMIN_COUNT: '1' }).code).toBe(EXIT.noReassign) // receiver 1 missing
    expect(runScript(del, { ROLES_1: 'administrator', ADMIN_COUNT: '1' }).code).toBe(EXIT.noUser) // user 3 missing
    const ok = runScript(del, { ROLES_1: 'administrator', ROLES_3: 'editor', ADMIN_COUNT: '1' })
    expect(ok.code).toBe(0)
    expect(ok.calls).toContain('WP user delete 3 --reassign=1 --yes')
    const last = runScript(buildDeleteScript(1, 3), { ROLES_1: 'administrator', ROLES_3: 'editor', ADMIN_COUNT: '1' })
    expect(last.code).toBe(EXIT.lastAdmin)
    expect(last.calls).toBe('')
  })

  it('sign-in installs the plugin byte for byte, only rewrites it when changed, and refuses non-administrators', () => {
    const site = mkdtempSync(join(tmpdir(), 'wp-site-'))
    try {
      const hash = createHash('sha256').update('x').digest('hex')
      const r = runScript(buildSignInScript(1, hash), { ROLES_1: 'administrator' }, site)
      expect(r.code).toBe(0)
      expect(r.out).toContain('@@siteurl')
      expect(readFileSync(join(site, WP_SSO_PLUGIN_PATH), 'utf8')).toBe(WP_SSO_PLUGIN)
      // Second run: identical file, no temp file left behind.
      expect(runScript(buildSignInScript(1, hash), { ROLES_1: 'administrator' }, site).code).toBe(0)
      const left = Bun.spawnSync([BASH!, '-c', 'ls -A wp-content/mu-plugins'], { cwd: site }).stdout.toString().trim()
      expect(left).toBe('apsamo-sso.php')
      expect(runScript(buildSignInScript(2, hash), { ROLES_2: 'editor' }, site).code).toBe(EXIT.notAdmin)
      expect(runScript(buildSignInScript(9, hash), {}, site).code).toBe(EXIT.noUser)
    } finally {
      rmSync(site, { recursive: true, force: true })
    }
  })
})

// ─── The mu-plugin in real PHP ───────────────────────────────────────────────

const PHP =
  Bun.which('php') ||
  (process.platform === 'win32' && existsSync('C:/Users/kct/.config/php-8.5/php.exe') ? 'C:/Users/kct/.config/php-8.5/php.exe' : null)

const HARNESS = `<?php
define('ABSPATH', '/x/');
$T = json_decode(file_get_contents($argv[2]), true);
$_GET = $T['get'];
function add_action($hook, $cb, $prio = 10) { if ($hook === 'init') { $GLOBALS['init'] = $cb; } }
function nocache_headers() {}
function is_ssl() { return $GLOBALS['T']['ssl']; }
function esc_html($s) { return $s; }
function wp_die($m) { throw new Exception('DIE: ' . $m); }
function get_transient($k) { return isset($GLOBALS['T']['transients'][$k]) ? $GLOBALS['T']['transients'][$k] : false; }
function delete_transient($k) { if (!isset($GLOBALS['T']['transients'][$k])) { return false; } unset($GLOBALS['T']['transients'][$k]); return true; }
function get_user_by($f, $id) {
  $u = isset($GLOBALS['T']['users'][(string) $id]) ? $GLOBALS['T']['users'][(string) $id] : null;
  if (!$u) { return false; }
  $o = new stdClass(); $o->ID = $id; $o->roles = $u['roles']; $o->user_login = $u['login']; return $o;
}
function is_multisite() { return false; }
function is_super_admin($id) { return false; }
function wp_set_current_user($id) { $GLOBALS['current'] = $id; }
function wp_set_auth_cookie($id, $remember, $secure) { $GLOBALS['cookie'] = array($id, $remember, $secure); }
function do_action() {}
function wp_safe_redirect($u) { $GLOBALS['redirect'] = $u; }
function admin_url() { return 'https://shop.example.com/wp-admin/'; }
register_shutdown_function(function () {
  echo json_encode(array(
    'result' => isset($GLOBALS['result']) ? $GLOBALS['result'] : 'signed-in',
    'cookie' => isset($GLOBALS['cookie']) ? $GLOBALS['cookie'] : null,
    'redirect' => isset($GLOBALS['redirect']) ? $GLOBALS['redirect'] : null,
    'transients' => (object) $GLOBALS['T']['transients'],
  ));
});
require $argv[1];
if (!isset($GLOBALS['init'])) { $GLOBALS['result'] = 'inert'; exit; }
try { call_user_func($GLOBALS['init']); $GLOBALS['result'] = 'returned'; } catch (Exception $e) { $GLOBALS['result'] = $e->getMessage(); }
`

describe.skipIf(!PHP)('the sign-in mu-plugin (real PHP, stubbed WordPress)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-sso-php-'))
  writeFileSync(join(dir, 'plugin.php'), WP_SSO_PLUGIN)
  writeFileSync(join(dir, 'harness.php'), HARNESS)

  type State = { get: Record<string, unknown>; ssl: boolean; transients: Record<string, unknown>; users: Record<string, { roles: string[]; login: string }> }
  const run = (state: State) => {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, transients: state.transients }))
    const r = Bun.spawnSync([PHP!, join(dir, 'harness.php'), join(dir, 'plugin.php'), join(dir, 'state.json')])
    const out = r.stdout.toString()
    try {
      return JSON.parse(out.slice(out.indexOf('{'))) as { result: string; cookie: unknown; redirect: string | null; transients: Record<string, unknown> }
    } catch {
      throw new Error(`php said: ${out} ${r.stderr.toString()}`)
    }
  }
  const issue = (userId: number, ttl = 60) => {
    const token = randomBytes(32).toString('base64url')
    const h = createHash('sha256').update(token).digest('hex')
    return { token, key: `apsamo_sso_${h.slice(0, 32)}`, rec: { h, u: userId, e: Math.floor(Date.now() / 1000) + ttl } }
  }
  const users = { '1': { roles: ['administrator'], login: 'boss' }, '2': { roles: ['editor'], login: 'ed' } }

  it('is valid PHP and inert without the query argument', () => {
    expect(Bun.spawnSync([PHP!, '-l', join(dir, 'plugin.php')]).exitCode).toBe(0)
    expect(run({ get: {}, ssl: true, transients: {}, users }).result).toBe('inert')
  })

  it('signs an administrator in once, then the link is dead', () => {
    const t = issue(1)
    const first = run({ get: { apsamo_sso: t.token }, ssl: true, transients: { [t.key]: t.rec }, users })
    expect(first.result).toBe('signed-in')
    expect(first.cookie).toEqual([1, false, true])
    expect(first.redirect).toBe('https://shop.example.com/wp-admin/')
    expect(first.transients).toEqual({}) // deleted on use
    const again = run({ get: { apsamo_sso: t.token }, ssl: true, transients: first.transients, users })
    expect(again.result).toMatch(/^DIE: .*already used or has expired/)
    expect(again.cookie).toBeNull()
  })

  it('refuses expired links, wrong tokens, non-administrators, bad formats and plain HTTP', () => {
    const exp = issue(1, -1)
    const r1 = run({ get: { apsamo_sso: exp.token }, ssl: true, transients: { [exp.key]: exp.rec }, users })
    expect(r1.result).toMatch(/expired/)
    expect(r1.transients).toEqual({}) // an expired record is still consumed

    const t = issue(1)
    const forged = { ...t.rec, h: 'f'.repeat(64) }
    expect(run({ get: { apsamo_sso: t.token }, ssl: true, transients: { [t.key]: forged }, users }).cookie).toBeNull()

    const ed = issue(2)
    const r3 = run({ get: { apsamo_sso: ed.token }, ssl: true, transients: { [ed.key]: ed.rec }, users })
    expect(r3.result).toMatch(/not an administrator/)
    expect(r3.cookie).toBeNull()

    for (const bad of ['short', `${t.token}x`, ['array'], "x' OR 1=1"]) {
      expect(run({ get: { apsamo_sso: bad }, ssl: true, transients: { [t.key]: t.rec }, users }).cookie).toBeNull()
    }

    const http = run({ get: { apsamo_sso: t.token }, ssl: false, transients: { [t.key]: t.rec }, users })
    expect(http.result).toMatch(/HTTPS/)
    expect(http.cookie).toBeNull()
  })
})

describe('editing a user name and email', () => {
  it('updates only what changed, quoted, without mailing the old address', () => {
    expect(buildUpdateDetailsScript(1, { email: 'new@example.com' })).toBe('wp user update 1 --user_email=new@example.com --skip-email')
    expect(buildUpdateDetailsScript(2, { displayName: "Ann O'Neil" })).toBe("wp user update 2 --display_name='Ann O'\\''Neil' --skip-email")
    expect(buildUpdateDetailsScript(3, { email: 'a@b.co', displayName: 'Ann; rm -rf /' })).toBe("wp user update 3 --user_email=a@b.co --display_name='Ann; rm -rf /' --skip-email")
  })

  it('refuses an empty change', () => {
    expect(() => buildUpdateDetailsScript(1, {})).toThrow(SiteToolError)
  })
})

describe('WordPress multisite networks', () => {
  // The scripts were run on a real multisite network and on a single site:
  // a network prints its super admins as JSON, a single site prints "single".
  it('tells a network from a single site and reads the super admins', () => {
    expect(parseNetwork('single\n')).toEqual({ multisite: false, superAdmins: new Set() })
    expect(parseNetwork('')).toEqual({ multisite: false, superAdmins: new Set() })
    const n = parseNetwork('[{"user_login":"boss"},{"user_login":"ops"}]\n')
    expect(n.multisite).toBe(true)
    expect([...n.superAdmins]).toEqual(['boss', 'ops'])
  })

  it('the list and the checks before a change both ask', () => {
    expect(NETWORK_SECTION).toContain('wp core is-installed --network')
    expect(NETWORK_SECTION).toContain('wp super-admin list --format=json')
    expect(buildListScript({ page: 1, perPage: 20, role: null, search: null })).toContain("echo '@@network'")
    expect(buildInspectScript([3])).toContain("echo '@@network'")
  })
})
