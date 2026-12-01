/**
 * tests/unit/mail-admin.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Operator-only Mailcow administration (src/lib/mail-admin.ts).
 *
 * The parse* helpers are pure. The action helpers go through the real
 * mailcowRequest transport with `fetch` stubbed, so the exact URL and body
 * Mailcow would receive is asserted (delete endpoints take a BARE array,
 * edit endpoints take { items, attr }). Dovecot's auth-cache flush shells
 * out to docker, so it is spied on and never runs.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as mailcow from '../../src/lib/mailcow'
import {
  envelopeOk,
  parseContainers,
  parseQueue,
  queueAction,
  parseQuarantine,
  quarantineAdminAction,
  parseLogs,
  parseFail2ban,
  isValidNetwork,
  unban,
  parseMailboxes,
  generateTemporaryPassword,
  resetMailboxPassword,
  setMailboxActive,
  getAdminLogs,
  isValidAddress,
} from '../../src/lib/mail-admin'

// ─── fetch stub ────────────────────────────────────────────────────────────

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> }
let calls: Call[] = []
let reply: (call: Call) => unknown = () => [{ type: 'success', msg: 'ok' }]
let fetchSpy: ReturnType<typeof spyOn>
let flushSpy: ReturnType<typeof spyOn>

beforeEach(() => {
  process.env.MAILCOW_API_URL = 'https://mail.test.invalid/'
  process.env.MAILCOW_API_KEY = 'unit-test-key'
  calls = []
  reply = () => [{ type: 'success', msg: 'ok' }]
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const call: Call = {
      url: String(input),
      method: init?.method || 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers || {}) as Record<string, string>,
    }
    calls.push(call)
    return new Response(JSON.stringify(reply(call)), { status: 200 })
  }) as typeof fetch)
  flushSpy = spyOn(mailcow, 'flushDovecotAuthCache').mockImplementation(async () => {})
})

afterEach(() => {
  fetchSpy.mockRestore()
  flushSpy.mockRestore()
  process.env.MAILCOW_API_URL = ''
  process.env.MAILCOW_API_KEY = ''
})

const path = (c: Call) => new URL(c.url).pathname

// ─── envelopeOk ────────────────────────────────────────────────────────────

describe('envelopeOk', () => {
  it('is successful when any envelope reports success', () => {
    expect(envelopeOk([{ type: 'danger', msg: 'x' }, { type: 'Success' }])).toEqual({ success: true })
    expect(envelopeOk({ type: 'success' })).toEqual({ success: true })
  })

  it('joins the error messages otherwise, with a fallback', () => {
    expect(envelopeOk([{ type: 'danger', msg: ['access', 'denied'] }, { type: 'error', msg: 'bad' }])).toEqual({
      success: false,
      error: 'access denied; bad',
    })
    expect(envelopeOk([])).toEqual({ success: false, error: 'The mail server rejected the request' })
    expect(envelopeOk(null).success).toBe(false)
  })
})

// ─── parseContainers ───────────────────────────────────────────────────────

describe('parseContainers', () => {
  const raw = {
    'zzz-mailcow': { container: 'zzz-mailcow', state: 'running', started_at: 't', image: 'img' },
    'postfix-mailcow': { container: 'postfix-mailcow', state: 'running', image: 'mailcow/postfix' },
    'acme-mailcow': { container: 'acme-mailcow', state: 'running' },
    'dovecot-mailcow': { container: 'dovecot-mailcow', state: 'exited' },
    'clamd-mailcow': { container: 'clamd-mailcow', state: 'restarting' },
    'mysql-mailcow': { container: 'mysql-mailcow', state: 'running' },
  }

  it('strips the -mailcow suffix and maps fields', () => {
    const out = parseContainers(raw)
    const zzz = out.find((s) => s.name === 'zzz')!
    expect(zzz).toEqual({ name: 'zzz', state: 'running', running: true, startedAt: 't', image: 'img' })
    expect(out.every((s) => !s.name.endsWith('-mailcow'))).toBe(true)
  })

  it('sorts stopped first, then core services, then alphabetically', () => {
    expect(parseContainers(raw).map((s) => s.name)).toEqual([
      // stopped: dovecot is core so it beats clamd
      'dovecot',
      'clamd',
      // running core, alphabetical
      'mysql',
      'postfix',
      // running non-core, alphabetical
      'acme',
      'zzz',
    ])
  })

  it('falls back to the key and to state "unknown"', () => {
    const out = parseContainers({ 'redis-mailcow': {} })
    expect(out).toEqual([{ name: 'redis', state: 'unknown', running: false, startedAt: '', image: '' }])
  })

  it('returns [] for non-object input and skips non-object values', () => {
    expect(parseContainers(null)).toEqual([])
    expect(parseContainers([])).toEqual([])
    expect(parseContainers('x')).toEqual([])
    expect(parseContainers({ a: null, b: 'str', c: { state: 'running' } }).map((s) => s.name)).toEqual(['c'])
  })
})

// ─── parseQueue / queueAction ──────────────────────────────────────────────

describe('parseQueue', () => {
  it('maps string and object recipients, with delay reasons', () => {
    const [item] = parseQueue([
      {
        queue_id: 'ABC123DEF',
        queue_name: 'deferred',
        arrival_time: 1_700_000_000,
        message_size: '2048',
        sender: 'a@x.test',
        recipients: [
          'plain@y.test',
          { address: 'b@y.test', delay_reason: 'connection timed out' },
          { address: 'c@y.test' },
        ],
      },
    ])
    expect(item).toEqual({
      id: 'ABC123DEF',
      queue: 'deferred',
      arrivedAt: new Date(1_700_000_000_000).toISOString(),
      size: 2048,
      sender: 'a@x.test',
      recipients: ['plain@y.test', 'b@y.test (connection timed out)', 'c@y.test'],
    })
  })

  it('sorts newest first and handles ms timestamps', () => {
    const out = parseQueue([
      { queue_id: 'OLD111', arrival_time: 1_600_000_000 },
      { queue_id: 'NEW222', arrival_time: 1_700_000_000_000 }, // milliseconds
      { queue_id: 'MID333', arrival_time: 1_650_000_000 },
    ])
    expect(out.map((q) => q.id)).toEqual(['NEW222', 'MID333', 'OLD111'])
    expect(out[0].queue).toBe('active')
  })

  it('drops rows without a queue id and non-array input', () => {
    expect(parseQueue([{ sender: 'x' }, null, 'str'])).toEqual([])
    expect(parseQueue({})).toEqual([])
  })
})

describe('queueAction', () => {
  it('flush posts { items: [], attr: { action: "flush" } } to /edit/mailq', async () => {
    expect(await queueAction('flush')).toEqual({ success: true })
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe('https://mail.test.invalid/api/v1/edit/mailq')
    expect(calls[0].body).toEqual({ items: [], attr: { action: 'flush' } })
    expect(calls[0].headers['X-API-Key']).toBe('unit-test-key')
  })

  it('delete posts a BARE, de-duplicated array to /delete/mailq', async () => {
    expect(await queueAction('delete', ['ABC123', 'ABC123', 'DEF456'])).toEqual({ success: true })
    expect(path(calls[0])).toBe('/api/v1/delete/mailq')
    expect(calls[0].body).toEqual(['ABC123', 'DEF456'])
  })

  it('deliver/hold/unhold post { items, attr: { action } } to /edit/mailq', async () => {
    for (const action of ['deliver', 'hold', 'unhold'] as const) {
      calls = []
      await queueAction(action, ['4Xyz9AbCdEf'])
      expect(path(calls[0])).toBe('/api/v1/edit/mailq')
      expect(calls[0].body).toEqual({ items: ['4Xyz9AbCdEf'], attr: { action } })
    }
  })

  it('filters invalid ids and rejects without calling Mailcow when none remain', async () => {
    const res = await queueAction('delete', ['abc', '../etc', 'A B C D E F', 'x'.repeat(21), ''])
    expect(res).toEqual({ success: false, error: 'No valid queue ids' })
    expect(await queueAction('hold')).toEqual({ success: false, error: 'No valid queue ids' })
    expect(calls).toHaveLength(0)

    await queueAction('hold', ['BAD;rm', 'GOOD12'])
    expect(calls[0].body).toEqual({ items: ['GOOD12'], attr: { action: 'hold' } })
  })

  it('surfaces a Mailcow error envelope', async () => {
    reply = () => [{ type: 'danger', msg: 'queue item not found' }]
    expect(await queueAction('delete', ['ABC123'])).toEqual({ success: false, error: 'queue item not found' })
  })

  it('throws when Mailcow answers non-2xx (route turns it into 502/400)', async () => {
    fetchSpy.mockImplementation((async () => new Response('nope', { status: 500 })) as typeof fetch)
    await expect(queueAction('flush')).rejects.toThrow('Mail server returned 500')
  })
})

// ─── Quarantine ────────────────────────────────────────────────────────────

describe('parseQuarantine', () => {
  it('maps fields, lowercases recipient and sorts newest first', () => {
    const out = parseQuarantine([
      { id: '3', subject: 'Old', sender: 's@x', rcpt: 'A@Y.TEST ', score: '12.5', action: 'reject', created: 1_600_000_000 },
      { id: 7, sender: 's2@x', rcpt: 'b@y.test', type: 'add header', created: 1_700_000_000 },
    ])
    expect(out).toEqual([
      {
        id: 7,
        subject: '(no subject)',
        sender: 's2@x',
        recipient: 'b@y.test',
        score: 0,
        action: 'add header',
        createdAt: new Date(1_700_000_000_000).toISOString(),
      },
      {
        id: 3,
        subject: 'Old',
        sender: 's@x',
        recipient: 'a@y.test',
        score: 12.5,
        action: 'reject',
        createdAt: new Date(1_600_000_000_000).toISOString(),
      },
    ])
  })

  it('drops rows without a positive id and non-arrays', () => {
    expect(parseQuarantine([{ id: 0 }, { id: -1 }, { id: 'x' }, {}, null])).toEqual([])
    expect(parseQuarantine('x')).toEqual([])
  })

  it('defaults action to reject and createdAt to empty', () => {
    const [q] = parseQuarantine([{ id: 1 }])
    expect(q.action).toBe('reject')
    expect(q.createdAt).toBe('')
  })
})

describe('quarantineAdminAction', () => {
  it('delete posts a BARE array of string ids to /delete/qitem', async () => {
    expect(await quarantineAdminAction('delete', [5, 5, 9])).toEqual({ success: true })
    expect(path(calls[0])).toBe('/api/v1/delete/qitem')
    expect(calls[0].body).toEqual(['5', '9'])
  })

  it('release posts { items, attr: { action: "release" } } to /edit/qitem', async () => {
    await quarantineAdminAction('release', [12])
    expect(path(calls[0])).toBe('/api/v1/edit/qitem')
    expect(calls[0].body).toEqual({ items: ['12'], attr: { action: 'release' } })
  })

  it('rejects non-positive / non-integer ids without a call', async () => {
    expect(await quarantineAdminAction('delete', [0, -3, 1.5, NaN])).toEqual({
      success: false,
      error: 'No valid message ids',
    })
    expect(calls).toHaveLength(0)
  })
})

// ─── Logs ──────────────────────────────────────────────────────────────────

describe('parseLogs', () => {
  it('renders rspamd-history rows as one line and flags rejects as warn', () => {
    const [reject, clean] = parseLogs('rspamd-history', [
      {
        unix_time: 1_700_000_000,
        action: 'reject',
        score: 15.234,
        sender_smtp: 'spam@bad.test',
        rcpt_smtp: ['a@y.test', 'b@y.test'],
        ip: '203.0.113.9',
        subject: 'Buy now',
      },
      { time: 1_700_000_001, action: 'no action', sender_mime: 'ok@good.test', rcpt_smtp: 'c@y.test' },
    ])
    expect(reject.program).toBe('rspamd')
    expect(reject.priority).toBe('warn')
    expect(reject.time).toBe(new Date(1_700_000_000_000).toISOString())
    expect(reject.message).toBe(
      'REJECT · score 15.2 · from spam@bad.test · to a@y.test, b@y.test · [203.0.113.9] · “Buy now”'
    )
    expect(clean.priority).toBe('info')
    expect(clean.message).toBe('NO ACTION · from ok@good.test · to c@y.test')
  })

  it('truncates long rspamd subjects to 120 characters', () => {
    const [row] = parseLogs('rspamd-history', [{ action: 'reject', subject: 'x'.repeat(500) }])
    expect(row.message).toContain(`“${'x'.repeat(120)}”`)
    expect(row.message).not.toContain('x'.repeat(121))
  })

  it('builds an api line from method, uri and remote', () => {
    const [row] = parseLogs('api', [{ time: 1_700_000_000, method: 'POST', uri: '/api/v1/edit/mailq', remote: '10.0.0.1' }])
    expect(row).toEqual({
      time: new Date(1_700_000_000_000).toISOString(),
      program: 'api',
      priority: 'info',
      message: 'POST /api/v1/edit/mailq from 10.0.0.1',
    })
  })

  it('passes postfix rows through, keeping program and priority', () => {
    const [row] = parseLogs('postfix', [
      { time: '1700000000', program: 'postfix/smtp', priority: 'warn', message: 'status=deferred' },
    ])
    expect(row).toEqual({
      time: new Date(1_700_000_000_000).toISOString(),
      program: 'postfix/smtp',
      priority: 'warn',
      message: 'status=deferred',
    })
  })

  it('defaults program to the kind and caps messages at 1000 characters', () => {
    const [row] = parseLogs('postfix', [{ message: 'y'.repeat(5000) }])
    expect(row.program).toBe('postfix')
    expect(row.priority).toBe('info')
    expect(row.time).toBe('')
    expect(row.message).toHaveLength(1000)
  })

  it('formats ratelimited rows', () => {
    const [row] = parseLogs('ratelimited', [{ rl_name: 'domain', from: 'a@x.test', rcpt: 'b@y.test' }])
    expect(row.message).toBe('domain a@x.test → b@y.test')
  })

  it('returns [] for non-arrays and skips non-objects', () => {
    expect(parseLogs('postfix', { a: 1 })).toEqual([])
    expect(parseLogs('postfix', [null, 'x', 3])).toEqual([])
  })

  it('getAdminLogs clamps the limit into the URL', async () => {
    reply = () => []
    await getAdminLogs('postfix', 99999)
    await getAdminLogs('dovecot', -5)
    await getAdminLogs('api', NaN)
    expect(calls.map(path)).toEqual([
      '/api/v1/get/logs/postfix/1000',
      '/api/v1/get/logs/dovecot/1',
      '/api/v1/get/logs/api/200',
    ])
  })
})

// ─── fail2ban ──────────────────────────────────────────────────────────────

describe('parseFail2ban', () => {
  it('maps settings, active and permanent bans', () => {
    expect(
      parseFail2ban({
        ban_time: '1800',
        max_attempts: 10,
        retry_window: '600',
        active_bans: [
          { network: '203.0.113.0/24', banned_until: '29m', queued_for_unban: 0 },
          { network: '198.51.100.7/32', ip: '198.51.100.7', banned_until: '5m', queued_for_unban: '1' },
          { ip: 'no-network' },
          null,
        ],
        perm_bans: [{ network: '192.0.2.0/24' }, { network: '' }, null, {}],
      })
    ).toEqual({
      banTimeSeconds: 1800,
      maxAttempts: 10,
      retryWindowSeconds: 600,
      activeBans: [
        { network: '203.0.113.0/24', ip: '203.0.113.0', remaining: '29m', queuedForUnban: false },
        { network: '198.51.100.7/32', ip: '198.51.100.7', remaining: '5m', queuedForUnban: true },
      ],
      permanentBans: ['192.0.2.0/24'],
    })
  })

  it('returns zeros and empty lists for junk input', () => {
    for (const raw of [null, undefined, 'x', 42, []]) {
      expect(parseFail2ban(raw)).toEqual({
        banTimeSeconds: 0,
        maxAttempts: 0,
        retryWindowSeconds: 0,
        activeBans: [],
        permanentBans: [],
      })
    }
  })
})

describe('isValidNetwork', () => {
  it('accepts IPv4/IPv6 with optional CIDR, trimmed', () => {
    for (const v of ['1.2.3.4', '203.0.113.0/24', ' 10.0.0.1 ', '2001:db8::1', '2001:db8::/32', '::1']) {
      expect(isValidNetwork(v)).toBe(true)
    }
  })

  it('rejects anything that is not an address', () => {
    for (const v of ['', 'example.com', '1.2.3', '1.2.3.4; rm -rf /', '1.2.3.4/24/1', 'abc def', '../x', '1.2.3.4\n5.6.7.8']) {
      expect(isValidNetwork(v)).toBe(false)
    }
  })

  it('rejects hex words, out-of-range octets and prefixes', () => {
    for (const v of ['cafe', 'deadbeef', '999.999.999.999', '::::', '1.2.3.4/99', '2001:db8::/129', '1.2.3.4/']) {
      expect(isValidNetwork(v)).toBe(false)
    }
  })
})

describe('unban', () => {
  it("'all' posts { items: [], attr: { action: 'unban-all' } }", async () => {
    expect(await unban('all')).toEqual({ success: true })
    expect(path(calls[0])).toBe('/api/v1/edit/fail2ban')
    expect(calls[0].body).toEqual({ items: [], attr: { action: 'unban-all' } })
  })

  it('posts only valid, trimmed, de-duplicated networks', async () => {
    await unban([' 1.2.3.4 ', '1.2.3.4', 'evil; ls', '2001:db8::/32'])
    expect(calls[0].body).toEqual({ items: ['1.2.3.4', '2001:db8::/32'], attr: { action: 'unban' } })
  })

  it('rejects without a call when nothing is valid', async () => {
    expect(await unban(['nope', ''])).toEqual({ success: false, error: 'No valid networks' })
    expect(calls).toHaveLength(0)
  })
})

// ─── Mailboxes ─────────────────────────────────────────────────────────────

describe('parseMailboxes', () => {
  it('takes the latest login across protocols, active_int and percent used', () => {
    const [box] = parseMailboxes([
      {
        username: 'Info@Example.TEST',
        domain: 'Example.TEST',
        name: 'Info',
        active: 0, // ignored: active_int wins
        active_int: 1,
        quota: 1000,
        quota_used: 333,
        messages: '12',
        last_imap_login: 1_600_000_000,
        last_smtp_login: '1700000000',
        last_pop3_login: 0,
        last_sso_login: null,
        attributes: { force_pw_update: '1' },
        created: '2026-01-01 10:00:00',
      },
    ])
    expect(box).toEqual({
      address: 'info@example.test',
      domain: 'example.test',
      name: 'Info',
      active: true,
      quotaBytes: 1000,
      usedBytes: 333,
      percentUsed: 33,
      messages: 12,
      lastLogin: new Date(1_700_000_000_000).toISOString(),
      mustChangePassword: true,
      createdAt: '2026-01-01 10:00:00',
    })
  })

  it('handles unlimited quota, over-quota, no logins and inactive boxes', () => {
    const out = parseMailboxes([
      { username: 'a@z.test', domain: 'z.test', quota: 0, quota_used: 500, active: '0' },
      { username: 'b@z.test', domain: 'z.test', quota: 100, quota_used: 250, active_int: '1' },
    ])
    expect(out[0].percentUsed).toBe(0)
    expect(out[0].active).toBe(false)
    expect(out[0].lastLogin).toBe('')
    expect(out[0].mustChangePassword).toBe(false)
    expect(out[1].percentUsed).toBe(100)
    expect(out[1].active).toBe(true)
  })

  it('sorts by domain then address and drops rows without username', () => {
    const out = parseMailboxes([
      { username: 'z@b.test', domain: 'b.test' },
      { username: 'a@b.test', domain: 'b.test' },
      { username: 'm@a.test', domain: 'a.test' },
      { domain: 'a.test' },
      null,
    ])
    expect(out.map((b) => b.address)).toEqual(['m@a.test', 'a@b.test', 'z@b.test'])
    expect(parseMailboxes({})).toEqual([])
  })
})

describe('generateTemporaryPassword', () => {
  const ALLOWED = /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789]+$/

  it('is 18 characters from the unambiguous set with upper, lower and digit', () => {
    for (let i = 0; i < 500; i++) {
      const p = generateTemporaryPassword()
      expect(p).toHaveLength(18)
      expect(p).toMatch(ALLOWED)
      expect(p).toMatch(/[A-Z]/)
      expect(p).toMatch(/[a-z]/)
      expect(p).toMatch(/[0-9]/)
      expect(p).not.toMatch(/[0O1lI]/)
    }
  })

  it('does not repeat', () => {
    const seen = new Set(Array.from({ length: 200 }, generateTemporaryPassword))
    expect(seen.size).toBe(200)
  })
})

describe('resetMailboxPassword', () => {
  it('sets password, password2 and force_pw_update "1", flushes the auth cache, never logs it', async () => {
    const logged: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) =>
      spyOn(console, k).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      })
    )
    try {
      const res = await resetMailboxPassword(' User@Example.TEST ')
      expect(res.success).toBe(true)
      const pw = res.temporaryPassword!
      expect(pw).toHaveLength(18)

      expect(calls).toHaveLength(1)
      expect(path(calls[0])).toBe('/api/v1/edit/mailbox')
      expect(calls[0].body).toEqual({
        items: ['user@example.test'],
        attr: { password: pw, password2: pw, force_pw_update: '1' },
      })
      expect(flushSpy).toHaveBeenCalledWith('user@example.test')
      expect(logged.join('\n')).not.toContain(pw)
    } finally {
      spies.forEach((s) => s.mockRestore())
    }
  })

  it('returns the Mailcow error, no password and no flush on failure', async () => {
    reply = () => [{ type: 'danger', msg: 'password_complexity' }]
    const res = await resetMailboxPassword('user@example.test')
    expect(res).toEqual({ success: false, error: 'password_complexity' })
    expect(flushSpy).not.toHaveBeenCalled()
  })

  it('rejects an invalid address without a call', async () => {
    expect(await resetMailboxPassword('not-an-address')).toEqual({ success: false, error: 'Invalid address' })
    expect(calls).toHaveLength(0)
  })
})

describe('setMailboxActive', () => {
  it('suspends with active "0" and flushes the auth cache', async () => {
    expect(await setMailboxActive('A@B.TEST', false)).toEqual({ success: true })
    expect(calls[0].body).toEqual({ items: ['a@b.test'], attr: { active: '0' } })
    expect(flushSpy).toHaveBeenCalledWith('a@b.test')
  })

  it('activates with active "1" and does not flush', async () => {
    await setMailboxActive('a@b.test', true)
    expect(calls[0].body).toEqual({ items: ['a@b.test'], attr: { active: '1' } })
    expect(flushSpy).not.toHaveBeenCalled()
  })

  it('rejects invalid addresses', async () => {
    expect(isValidAddress('a@b')).toBe(false)
    expect(await setMailboxActive('a@b', false)).toEqual({ success: false, error: 'Invalid address' })
    expect(calls).toHaveLength(0)
  })
})
