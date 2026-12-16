/**
 * Automatic WordPress updates: the pure parts (lib/wp-auto-update.ts,
 * lib/vps/wordpress-updates.ts, the email words). The runs themselves are
 * covered by tests/scenarios/wp-auto-update.test.ts.
 */
import { describe, it, expect } from 'bun:test'
import {
  autoUpdateDecision,
  compareVersions,
  computeUpdatePlan,
  DEFAULT_AUTO_UPDATE_SETTINGS,
  diffInventories,
  evaluateHealth,
  isMinorCoreUpdate,
  nightStart,
  parseAutoUpdateSettings,
  plannedChanges,
  planIsEmpty,
  settingsFromRow,
  AUTO_UPDATE_WINDOW_START_HOUR,
  AUTO_UPDATE_WINDOW_END_HOUR,
} from '@/lib/wp-auto-update'
import {
  buildHealthScript,
  buildUpdateScript,
  findFatalMarkers,
  healthTarget,
  parseHealthOutput,
  type WpInventory,
} from '@/lib/vps/wordpress-updates'
import { wordPressAutoUpdateEmailWords } from '@/lib/email'
import { isWordPressUpdate } from '@/lib/activity'

const ext = (name: string, version: string, upd = '', title = name) => ({
  name,
  title,
  status: 'active',
  version,
  update: upd ? 'available' : 'none',
  update_version: upd,
})

const inventory = (over: Partial<WpInventory> = {}): WpInventory => ({
  coreVersion: '6.6.1',
  coreUpdates: ['6.6.2'],
  plugins: [ext('akismet', '5.3.3', '5.3.5', 'Akismet Anti-spam'), ext('woocommerce', '9.1.0', '9.2.0'), ext('hello-dolly', '1.7.2')],
  themes: [ext('twentytwentyfour', '1.2', '1.3')],
  ...over,
})

/** A local time today at h:m (the scheduler works in server-local time). */
const at = (h: number, m = 0) => {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  return d
}

describe('settings validation', () => {
  const valid = { enabled: true, core: true, plugins: 'all', themes: false }

  it('accepts a complete body and normalises a chosen list', () => {
    expect(parseAutoUpdateSettings(valid)).toEqual({ ok: true, value: { ...valid, plugins: 'all', pluginList: [] } as never })
    const r = parseAutoUpdateSettings({ ...valid, plugins: 'selected', pluginList: [' Akismet ', 'akismet', 'woocommerce'] })
    expect(r.ok && r.value.pluginList).toEqual(['akismet', 'woocommerce'])
  })

  it('drops the list unless plugins are chosen one by one', () => {
    const r = parseAutoUpdateSettings({ ...valid, plugins: 'all', pluginList: ['akismet'] })
    expect(r.ok && r.value.pluginList).toEqual([])
  })

  it('refuses missing fields, wrong types, unknown keys and bad slugs', () => {
    expect(parseAutoUpdateSettings(null).ok).toBe(false)
    expect(parseAutoUpdateSettings({ enabled: true }).ok).toBe(false)
    expect(parseAutoUpdateSettings({ ...valid, enabled: 'yes' }).ok).toBe(false)
    expect(parseAutoUpdateSettings({ ...valid, plugins: 'some' }).ok).toBe(false)
    const unknown = parseAutoUpdateSettings({ ...valid, major: true })
    expect(unknown.ok).toBe(false)
    expect(!unknown.ok && unknown.error).toContain('major')
    const bad = parseAutoUpdateSettings({ ...valid, plugins: 'selected', pluginList: ['../etc/passwd'] })
    expect(!bad.ok && bad.error).toContain('not a plugin slug')
    expect(parseAutoUpdateSettings({ ...valid, plugins: 'selected', pluginList: ['a; rm -rf /'] }).ok).toBe(false)
    expect(parseAutoUpdateSettings({ ...valid, plugins: 'selected', pluginList: Array.from({ length: 201 }, (_, i) => `p${i}`) }).ok).toBe(false)
  })

  it('needs at least one plugin when choosing them', () => {
    const r = parseAutoUpdateSettings({ ...valid, plugins: 'selected', pluginList: [] })
    expect(!r.ok && r.error).toContain('at least one plugin')
  })

  it('is off by default (no row) and reads a stored row safely', () => {
    expect(settingsFromRow(null)).toEqual({ ...DEFAULT_AUTO_UPDATE_SETTINGS, pausedAt: null, pausedReason: null })
    expect(DEFAULT_AUTO_UPDATE_SETTINGS.enabled).toBe(false)
    const s = settingsFromRow({ enabled: true, core: false, plugins: 'weird', pluginList: '["akismet","Bad Slug"]', themes: true, pausedAt: null, pausedReason: null })
    expect(s.plugins).toBe('all')
    expect(s.pluginList).toEqual(['akismet'])
    expect(settingsFromRow({ enabled: true, core: true, plugins: 'selected', pluginList: 'not json', themes: false, pausedAt: null, pausedReason: null }).pluginList).toEqual([])
  })
})

describe('core versions', () => {
  it('compares versions numerically', () => {
    expect(compareVersions('6.6.10', '6.6.9')).toBe(1)
    expect(compareVersions('6.6', '6.6.0')).toBe(0)
    expect(compareVersions('6.5.5', '6.6')).toBe(-1)
  })

  it('treats only x.y.Z of the installed x.y as minor — WordPress x.y is its major version', () => {
    expect(isMinorCoreUpdate('6.6.1', '6.6.2')).toBe(true)
    expect(isMinorCoreUpdate('6.6', '6.6.1')).toBe(true)
    expect(isMinorCoreUpdate('6.6.2', '6.7')).toBe(false)
    expect(isMinorCoreUpdate('6.6.2', '7.0')).toBe(false)
    expect(isMinorCoreUpdate('6.6.2', '6.6.2')).toBe(false)
    expect(isMinorCoreUpdate('6.6.2', '6.6.1')).toBe(false)
    expect(isMinorCoreUpdate(null, '6.6.1')).toBe(false)
  })
})

describe('update plan', () => {
  const on = { ...DEFAULT_AUTO_UPDATE_SETTINGS, enabled: true }

  it('defaults: minor core + all plugins with an update, no themes', () => {
    const plan = computeUpdatePlan(on, inventory())
    expect(plan).toEqual({ core: '6.6.2', plugins: ['akismet', 'woocommerce'], themes: [] })
  })

  it('never plans a major core update, even when it is the only one offered', () => {
    expect(computeUpdatePlan(on, inventory({ coreVersion: '6.6.2', coreUpdates: ['6.7.1', '7.0'] })).core).toBeNull()
    expect(computeUpdatePlan(on, inventory({ coreUpdates: ['6.7', '6.6.3', '6.6.2'] })).core).toBe('6.6.3')
  })

  it('follows core off, chosen plugins, no plugins and themes on', () => {
    expect(computeUpdatePlan({ ...on, core: false }, inventory()).core).toBeNull()
    expect(computeUpdatePlan({ ...on, plugins: 'selected', pluginList: ['woocommerce', 'hello-dolly', 'gone'] }, inventory()).plugins).toEqual(['woocommerce'])
    expect(computeUpdatePlan({ ...on, plugins: 'none' }, inventory()).plugins).toEqual([])
    expect(computeUpdatePlan({ ...on, themes: true }, inventory()).themes).toEqual(['twentytwentyfour'])
  })

  // Found on a staging copy of a moved site: updating a caching plugin the move
  // had switched off (folder renamed) reinstalled it under its own name, active.
  it('never updates a plugin switched off by the move, not even when chosen', () => {
    const inv = inventory({ plugins: [ext('litespeed-cache.apsamo-disabled', '7.9.2', '7.9.5'), ext('woocommerce', '9.1.0', '9.2.0')] })
    expect(computeUpdatePlan(on, inv).plugins).toEqual(['woocommerce'])
    expect(computeUpdatePlan({ ...on, plugins: 'selected', pluginList: ['litespeed-cache.apsamo-disabled'] }, inv).plugins).toEqual([])
  })

  it('is empty when nothing selected has an update', () => {
    const plan = computeUpdatePlan({ ...on, core: false, plugins: 'selected', pluginList: ['hello-dolly'] }, inventory())
    expect(planIsEmpty(plan)).toBe(true)
    expect(planIsEmpty(computeUpdatePlan(on, inventory()))).toBe(false)
  })

  it('names the intended changes from → to', () => {
    const changes = plannedChanges({ core: '6.6.2', plugins: ['akismet'], themes: ['twentytwentyfour'] }, inventory())
    expect(changes).toEqual([
      { kind: 'core', name: 'wordpress', title: 'WordPress', from: '6.6.1', to: '6.6.2' },
      { kind: 'plugin', name: 'akismet', title: 'Akismet Anti-spam', from: '5.3.3', to: '5.3.5' },
      { kind: 'theme', name: 'twentytwentyfour', title: 'twentytwentyfour', from: '1.2', to: '1.3' },
    ])
  })

  it('reports only what actually changed between two inventories', () => {
    const after = inventory({
      coreVersion: '6.6.2',
      plugins: [ext('akismet', '5.3.5', '', 'Akismet Anti-spam'), ext('woocommerce', '9.1.0', '9.2.0'), ext('hello-dolly', '1.7.2')],
    })
    expect(diffInventories(inventory(), after)).toEqual([
      { kind: 'core', name: 'wordpress', title: 'WordPress', from: '6.6.1', to: '6.6.2' },
      { kind: 'plugin', name: 'akismet', title: 'Akismet Anti-spam', from: '5.3.3', to: '5.3.5' },
    ])
    expect(diffInventories(inventory(), inventory())).toEqual([])
  })
})

describe('update script', () => {
  it('runs exactly the plan, core with --minor only, and lifts a left-over maintenance mode', () => {
    const s = buildUpdateScript({ core: '6.6.2', plugins: ['akismet', 'woocommerce'], themes: ['twentytwentyfour'] })
    expect(s).toContain('wp core update --minor --skip-plugins --skip-themes || rc=1')
    expect(s).toContain('wp core update-db')
    expect(s).toContain('wp plugin update akismet woocommerce --skip-plugins --skip-themes || rc=1')
    expect(s).toContain('wp theme update twentytwentyfour')
    expect(s).toContain('wp maintenance-mode deactivate')
    expect(s).not.toContain('--all')
    expect(s).not.toMatch(/core update (?!--minor)(?!-db)/)
    expect(s.trim().endsWith('exit $rc')).toBe(true)
  })

  it('leaves out what is not planned and refuses unsafe slugs', () => {
    const s = buildUpdateScript({ core: null, plugins: ['akismet'], themes: [] })
    expect(s).not.toContain('core update')
    expect(s).not.toContain('theme update')
    expect(() => buildUpdateScript({ core: null, plugins: ['x; reboot'], themes: [] })).toThrow()
  })
})

describe('health check', () => {
  it('finds PHP fatal errors and WordPress’s critical-error page, case-insensitively', () => {
    expect(findFatalMarkers('<b>Fatal error</b>: Uncaught Error in /var/www/html/wp-content/plugins/x.php')).toEqual(['<b>Fatal error</b>'])
    expect(findFatalMarkers('<p>There has been a critical error on this website.</p>')).toHaveLength(1)
    expect(findFatalMarkers('PHP Parse error: syntax error')).toEqual(['PHP Parse error'])
    expect(findFatalMarkers('<h1>Error establishing a database connection</h1>')).toHaveLength(1)
    expect(findFatalMarkers('<html><body>Welcome to my shop</body></html>')).toEqual([])
  })

  it('is healthy only when both pages answer 200 without a fatal error', () => {
    const ok = [
      { path: '/', status: 200, markers: [] },
      { path: '/wp-login.php', status: 200, markers: [] },
    ]
    expect(evaluateHealth(ok)).toEqual({ healthy: true, problems: [] })
    expect(evaluateHealth([ok[0], { path: '/wp-login.php', status: 500, markers: [] }])).toEqual({
      healthy: false,
      problems: ['the sign-in page (wp-login.php) answered HTTP 500'],
    })
    expect(evaluateHealth([{ path: '/', status: 200, markers: ['<b>Fatal error</b>'] }, ok[1]]).problems).toEqual(['the home page shows a PHP error'])
    expect(evaluateHealth([{ path: '/', status: 0, markers: [], error: 'no response' }, ok[1]]).problems).toEqual(['the home page did not answer'])
    expect(evaluateHealth([{ path: '/', status: 302, markers: [] }, ok[1]]).healthy).toBe(false)
    expect(evaluateHealth([]).problems).toHaveLength(2)
  })

  it('builds a PHP probe for the site container with the site host, and parses its result lines', () => {
    const script = buildHealthScript({ base: 'http://deployhub-shop', host: 'www.Shop.example' })
    expect(script.startsWith('php -d display_errors=0 -r ')).toBe(true)
    const b64 = /base64_decode\("([A-Za-z0-9+/=]+)"\)/.exec(script)![1]
    const cfg = JSON.parse(Buffer.from(b64, 'base64').toString())
    expect(cfg).toMatchObject({ base: 'http://deployhub-shop', host: 'www.shop.example', hosts: ['shop.example'], paths: ['/', '/wp-login.php'] })
    expect(cfg.markers).toContain('There has been a critical error on this website')
    expect(script).toContain('X-Forwarded-Proto: https')
    expect(script).toContain('"follow_location"=>0')

    const out = 'noise\n@@HC {"path":"/","status":200,"markers":[],"error":""}\n@@HC {"path":"/wp-login.php","status":500,"markers":["PHP Fatal error"],"error":""}\n@@HC {broken'
    expect(parseHealthOutput(out)).toEqual([
      { path: '/', status: 200, markers: [] },
      { path: '/wp-login.php', status: 500, markers: ['PHP Fatal error'] },
    ])
  })

  it('targets the container on its port, with the real domain as Host', () => {
    expect(healthTarget({ containerName: 'deployhub-a', containerPort: 80, customDomain: 'a.example', subdomain: 'a.apsamo.test' })).toEqual({
      base: 'http://deployhub-a',
      host: 'a.example',
    })
    expect(healthTarget({ containerName: 'deployhub-b', containerPort: 8080, customDomain: null, subdomain: 'b.apsamo.test' }).base).toBe('http://deployhub-b:8080')
  })
})

describe('nightly scheduling', () => {
  const backup = (id: string, h: number, status: string, m = 0) => ({ id, createdAt: at(h, m), status })

  it('runs only inside the window', () => {
    expect(AUTO_UPDATE_WINDOW_START_HOUR).toBeGreaterThanOrEqual(4)
    for (const h of [0, 2, 3, AUTO_UPDATE_WINDOW_END_HOUR, 12, 23]) {
      expect(autoUpdateDecision({ now: at(h, 30), runsTonight: [], backupsTonight: [backup('b', 2, 'completed')] })).toEqual({ action: 'wait', reason: 'outside_window' })
    }
  })

  it('runs after tonight’s backup completed, on that backup', () => {
    expect(autoUpdateDecision({ now: at(4, 10), runsTonight: [], backupsTonight: [backup('b1', 2, 'completed', 37)] })).toEqual({
      action: 'run',
      reason: 'backup_ok',
      backupId: 'b1',
    })
  })

  it('runs once a night', () => {
    expect(
      autoUpdateDecision({ now: at(5, 0), runsTonight: [{ startedAt: at(4, 5), status: 'no_updates' }], backupsTonight: [backup('b1', 2, 'completed')] })
    ).toEqual({ action: 'wait', reason: 'done_tonight' })
    // Yesterday's run does not count.
    const yesterday = new Date(at(4, 5).getTime() - 24 * 3600_000)
    expect(autoUpdateDecision({ now: at(5, 0), runsTonight: [{ startedAt: yesterday, status: 'updated' }], backupsTonight: [backup('b1', 2, 'completed')] }).action).toBe('run')
  })

  it('never runs when tonight’s backup failed for good or was incomplete', () => {
    const failedTwice = [backup('f1', 2, 'failed'), backup('f2', 3, 'failed')]
    expect(autoUpdateDecision({ now: at(4, 0), runsTonight: [], backupsTonight: failedTwice })).toMatchObject({ action: 'skip', reason: 'backup_failed' })
    expect(autoUpdateDecision({ now: at(4, 0), runsTonight: [], backupsTonight: [backup('p', 2, 'partial')] })).toMatchObject({ action: 'skip', reason: 'backup_failed' })
    // One failure after the backup window closed: no retry is coming.
    expect(autoUpdateDecision({ now: at(5, 10), runsTonight: [], backupsTonight: [backup('f1', 3, 'failed')] })).toMatchObject({ action: 'skip' })
  })

  it('waits for a backup retry, a running backup, or the nightly backup itself', () => {
    expect(autoUpdateDecision({ now: at(4, 0), runsTonight: [], backupsTonight: [backup('f1', 3, 'failed')] })).toEqual({ action: 'wait', reason: 'backup_retry_pending' })
    expect(autoUpdateDecision({ now: at(4, 0), runsTonight: [], backupsTonight: [backup('r', 3, 'running', 50)] })).toEqual({ action: 'wait', reason: 'backup_running' })
    expect(autoUpdateDecision({ now: at(4, 30), runsTonight: [], backupsTonight: [] })).toEqual({ action: 'wait', reason: 'waiting_for_backup' })
  })

  it('takes its own backup when none was taken by the end of the backup window', () => {
    expect(autoUpdateDecision({ now: at(5, 5), runsTonight: [], backupsTonight: [] })).toEqual({ action: 'backup_then_run', reason: 'no_backup_tonight' })
  })

  it('ignores backups from before tonight', () => {
    const lastNight = { id: 'old', createdAt: new Date(at(2).getTime() - 24 * 3600_000), status: 'completed' }
    expect(autoUpdateDecision({ now: at(5, 5), runsTonight: [], backupsTonight: [lastNight] }).action).toBe('backup_then_run')
    expect(nightStart(at(5)).getHours()).toBe(2)
  })
})

describe('summary email words', () => {
  const changes = [
    { kind: 'core' as const, name: 'wordpress', title: 'WordPress', from: '6.6.1', to: '6.6.2' },
    { kind: 'plugin' as const, name: 'akismet', title: 'Akismet Anti-spam', from: '5.3.3', to: '5.3.5' },
  ]

  it('lists what was updated, from → to', () => {
    const w = wordPressAutoUpdateEmailWords('Erin Shop', { outcome: 'updated', changes })
    expect(w.title).toBe('WordPress updates installed')
    expect(w.lines).toEqual(['WordPress: 6.6.1 → 6.6.2', 'Akismet Anti-spam (plugin): 5.3.3 → 5.3.5'])
    expect(w.intro).toContain('Erin Shop')
  })

  it('says the backup was restored and updates are paused, or that restoring failed', () => {
    const undone = wordPressAutoUpdateEmailWords('Erin Shop', { outcome: 'failed', changes, restored: true, paused: true, reason: 'the home page answered HTTP 500' })
    expect(undone.title).toBe('WordPress updates undone')
    expect(undone.intro).toContain('restored automatically')
    expect(undone.intro).toContain('HTTP 500')
    expect(undone.outro).toContain('paused')
    const stuck = wordPressAutoUpdateEmailWords('Erin Shop', { outcome: 'failed', changes, restored: false })
    expect(stuck.title).toBe('WordPress updates need attention')
    expect(stuck.intro).toContain('Our team has been alerted')
    const notRun = wordPressAutoUpdateEmailWords('Erin Shop', { outcome: 'failed', changes: [], reason: 'WordPress did not respond.' })
    expect(notRun.intro).toContain('Nothing on the site was changed')
  })

  it('counts a successful automatic update as WordPress activity', () => {
    expect(isWordPressUpdate('project.wordpress.auto_update')).toBe(true)
    expect(isWordPressUpdate('project.wordpress.auto_update_skipped')).toBe(false)
  })
})
