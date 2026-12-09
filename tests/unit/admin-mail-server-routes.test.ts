/**
 * tests/unit/admin-mail-server-routes.test.ts
 * ════════════════════════════════════════════════════════════════════════════
 * GET  /api/admin/mail-server            (operator views)
 * POST /api/admin/mail-server/actions    (operator actions)
 *
 * No database or mail server: requireAdminRole, logAudit and the two Prisma
 * lookups are spied on per test (and restored), and Mailcow is reached through
 * the real transport with `fetch` stubbed. Dovecot's cache flush is spied on so
 * docker is never run.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as auth from '../../src/lib/auth'
import * as audit from '../../src/lib/audit'
import * as mailcow from '../../src/lib/mailcow'
import { db } from '../../src/lib/db'
import { GET } from '../../src/app/api/admin/mail-server/route'
import { POST } from '../../src/app/api/admin/mail-server/actions/route'

type Call = { path: string; method: string; body: unknown }
let calls: Call[] = []
let mailcowReplies: Record<string, unknown> = {}
let auditCalls: Array<Record<string, unknown>> = []
let isAdmin = true
const restore: Array<{ mockRestore: () => void }> = []

const ADMIN = { userId: 'admin-1', email: 'ops@panel.test', role: 'admin', status: 'active' }
const SUPER_ADMIN = { ...ADMIN, role: 'super_admin' }
let asSuper = false

beforeEach(() => {
  process.env.MAILCOW_API_URL = 'https://mail.test.invalid'
  process.env.MAILCOW_API_KEY = 'unit-test-key'
  calls = []
  auditCalls = []
  isAdmin = true
  asSuper = false
  mailcowReplies = {}

  restore.push(
    spyOn(auth, 'requireAdminRole').mockImplementation((async () =>
      isAdmin ? (asSuper ? SUPER_ADMIN : ADMIN) : null) as unknown as typeof auth.requireAdminRole),
    // The owner lookup for the reset notice: no database in unit tests.
    spyOn(db.emailService, 'findUnique').mockImplementation((async () => null) as never),
    spyOn(audit, 'logAudit').mockImplementation(async (opts) => {
      auditCalls.push(opts as unknown as Record<string, unknown>)
    }),
    spyOn(mailcow, 'flushDovecotAuthCache').mockImplementation(async () => {}),
    spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URL(String(input)).pathname.replace('/api/v1', '')
      calls.push({ path: p, method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const body = p in mailcowReplies ? mailcowReplies[p] : [{ type: 'success', msg: 'ok' }]
      if (body instanceof Response) return body
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch)
  )
})

afterEach(() => {
  while (restore.length) restore.pop()!.mockRestore()
  process.env.MAILCOW_API_URL = ''
  process.env.MAILCOW_API_KEY = ''
})

function stubDelegate(delegate: object, impl: (args: unknown) => unknown) {
  const d = delegate as { findMany: unknown }
  const original = d.findMany
  d.findMany = (args: unknown) => Promise.resolve(impl(args))
  return { mockRestore: () => void (d.findMany = original) }
}

const get = (qs = '') => GET(new Request(`http://localhost/api/admin/mail-server${qs}`))
const post = (body: unknown) =>
  POST(
    new Request('http://localhost/api/admin/mail-server/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )

// ─── GET ───────────────────────────────────────────────────────────────────

describe('GET /api/admin/mail-server', () => {
  it('403 for a non-admin, without touching Mailcow', async () => {
    isAdmin = false
    for (const v of ['', '?view=queue', '?view=mailboxes', '?view=logs&kind=postfix']) {
      const res = await get(v)
      expect(res.status).toBe(403)
    }
    expect(calls).toHaveLength(0)
  })

  it('503 when Mailcow is not configured', async () => {
    process.env.MAILCOW_API_KEY = ''
    const res = await get('?view=queue')
    expect(res.status).toBe(503)
  })

  it('400 for an unknown view or log kind', async () => {
    expect((await get('?view=secrets')).status).toBe(400)
    expect((await get('?view=__proto__')).status).toBe(400)
    const bad = await get('?view=logs&kind=../../etc/passwd')
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'Unknown log type' })
    expect(calls).toHaveLength(0)
  })

  it('queue view returns parsed items', async () => {
    mailcowReplies['/get/mailq/all'] = [{ queue_id: 'ABC123', queue_name: 'deferred', recipients: ['a@b.test'] }]
    const res = await get('?view=queue')
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.items).toHaveLength(1)
    expect(json.items[0].id).toBe('ABC123')
  })

  it('logs view passes kind and clamped limit', async () => {
    mailcowReplies['/get/logs/dovecot/1000'] = [{ message: 'login ok', time: 1_700_000_000 }]
    const res = await get('?view=logs&kind=dovecot&limit=5000')
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.kind).toBe('dovecot')
    expect(json.entries[0].message).toBe('login ok')
    expect(calls[0].path).toBe('/get/logs/dovecot/1000')
  })

  it('overview counts queue, deferred, quarantine and bans; tolerates partial failures', async () => {
    mailcowReplies['/get/status/containers'] = {
      'postfix-mailcow': { state: 'running' },
      'dovecot-mailcow': { state: 'exited' },
    }
    mailcowReplies['/get/status/version'] = { version: '2026-11' }
    mailcowReplies['/get/status/vmail'] = { used: '1G', total: '10G', used_percent: '10%' }
    mailcowReplies['/get/mailq/all'] = [
      { queue_id: 'AAA111', queue_name: 'deferred' },
      { queue_id: 'BBB222', queue_name: 'active' },
    ]
    mailcowReplies['/get/quarantine/all'] = new Response('boom', { status: 500 })
    mailcowReplies['/get/fail2ban'] = { active_bans: [{ network: '1.2.3.4/32' }] }

    const res = await get()
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.health.version).toBe('2026-11')
    expect(json.health.services.map((s: { name: string }) => s.name)).toEqual(['dovecot', 'postfix'])
    expect(json.health.runningCount).toBe(1)
    expect(json.health.disk).toEqual({ used: '1G', total: '10G', usedPercent: 10 })
    expect(json.queued).toBe(2)
    expect(json.deferred).toBe(1)
    expect(json.quarantined).toBeNull()
    expect(json.activeBans).toBe(1)
  })

  it('overview still returns the counts when the health lookup fails', async () => {
    mailcowReplies['/get/status/containers'] = new Response('boom', { status: 500 })
    mailcowReplies['/get/mailq/all'] = [{ queue_id: 'AAA111', queue_name: 'deferred' }]
    mailcowReplies['/get/quarantine/all'] = []
    mailcowReplies['/get/fail2ban'] = { active_bans: [] }

    const res = await get()
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.health).toBeNull()
    expect(json.queued).toBe(1)
    expect(json.quarantined).toBe(0)
    expect(json.activeBans).toBe(0)
  })

  it('overview is 502 only when every lookup fails', async () => {
    for (const p of ['/get/status/containers', '/get/mailq/all', '/get/quarantine/all', '/get/fail2ban']) {
      mailcowReplies[p] = new Response('down', { status: 503 })
    }
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await get()).status).toBe(502)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('502 with a generic message when the mail server fails', async () => {
    mailcowReplies['/get/fail2ban'] = new Response('down', { status: 503 })
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await get('?view=security')
      expect(res.status).toBe(502)
      expect((await res.json()).error).toMatch(/Could not reach the mail server/)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('mailboxes view attaches owners, email-hosting winning over website', async () => {
    mailcowReplies['/get/mailbox/all'] = [
      { username: 'a@site.test', domain: 'site.test' },
      { username: 'b@both.test', domain: 'both.test' },
      { username: 'c@orphan.test', domain: 'orphan.test' },
    ]
    const svcArgs: unknown[] = []
    const domArgs: unknown[] = []
    // Prisma delegates ignore spyOn's property redefinition (the real query
    // still ran), so the method is replaced by plain assignment and restored.
    restore.push(
      stubDelegate(db.emailService, (args) => {
        svcArgs.push(args)
        return [{ domain: 'both.test', status: 'active', user: { id: 'u2', email: 'two@x.test', name: 'Two' } }]
      }),
      stubDelegate(db.domain, (args) => {
        domArgs.push(args)
        return [
          { name: 'site.test', user: { id: 'u1', email: 'one@x.test', name: null } },
          { name: 'both.test', user: { id: 'u3', email: 'three@x.test', name: 'Three' } },
        ]
      })
    )
    const res = await get('?view=mailboxes')
    expect(res.status).toBe(200)
    const { items } = await res.json()
    const byAddr = Object.fromEntries(items.map((i: { address: string; owner: unknown }) => [i.address, i.owner]))
    expect(byAddr['a@site.test']).toEqual({ id: 'u1', email: 'one@x.test', name: null, source: 'website' })
    expect(byAddr['b@both.test']).toEqual({ id: 'u2', email: 'two@x.test', name: 'Two', source: 'email-hosting' })
    expect(byAddr['c@orphan.test']).toBeNull()
    // One query each, with the de-duplicated domain list.
    expect(svcArgs).toHaveLength(1)
    expect(domArgs).toHaveLength(1)
    expect((svcArgs[0] as { where: { domain: { in: string[] } } }).where.domain.in.sort()).toEqual([
      'both.test',
      'orphan.test',
      'site.test',
    ])
  })
})

// ─── POST actions ──────────────────────────────────────────────────────────

describe('POST /api/admin/mail-server/actions', () => {
  it('403 for a non-admin: no Mailcow call and no audit row', async () => {
    isAdmin = false
    const res = await post({ type: 'mailbox', action: 'reset-password', address: 'a@b.test' })
    expect(res.status).toBe(403)
    expect(calls).toHaveLength(0)
    expect(auditCalls).toHaveLength(0)
  })

  it('503 when Mailcow is not configured', async () => {
    process.env.MAILCOW_API_URL = ''
    expect((await post({ type: 'queue', action: 'flush' })).status).toBe(503)
  })

  it('400 for malformed or invalid bodies, before any call', async () => {
    const bad: unknown[] = [
      'not json',
      {},
      { type: 'nuke' },
      { type: 'queue', action: 'purge-everything' },
      { type: 'queue', action: 'delete', ids: ['x'.repeat(33)] },
      { type: 'quarantine', action: 'release', ids: [] },
      { type: 'quarantine', action: 'delete', ids: [-1] },
      { type: 'quarantine', action: 'delete', ids: ['5'] },
      { type: 'unban', networks: [] },
      { type: 'unban', networks: 'everyone' },
      { type: 'mailbox', action: 'reset-password', address: 'not-an-email' },
      { type: 'mailbox', action: 'delete', address: 'a@b.test' },
    ]
    for (const b of bad) {
      const res = await post(b)
      expect(res.status).toBe(400)
      expect(typeof (await res.json()).error).toBe('string')
    }
    expect(calls).toHaveLength(0)
    expect(auditCalls).toHaveLength(0)
  })

  it('400 (and a failure audit) when the lib rejects all ids', async () => {
    const res = await post({ type: 'queue', action: 'delete', ids: ['bad;id'] })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'No valid queue ids' })
    expect(calls).toHaveLength(0)
    expect(auditCalls[0]).toMatchObject({
      userId: 'admin-1',
      action: 'admin.mail.queue.delete',
      resource: 'mailServer',
      status: 'failure',
      metadata: { ids: ['bad;id'], count: 1, error: 'No valid queue ids' },
    })
  })

  it('queue flush posts the flush envelope and audits success', async () => {
    const res = await post({ type: 'queue', action: 'flush' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(calls).toEqual([{ path: '/edit/mailq', method: 'POST', body: { items: [], attr: { action: 'flush' } } }])
    expect(auditCalls[0]).toMatchObject({ action: 'admin.mail.queue.flush', status: 'success', metadata: { count: 0 } })
  })

  it('quarantine delete sends a bare array', async () => {
    const res = await post({ type: 'quarantine', action: 'delete', ids: [4, 8] })
    expect(res.status).toBe(200)
    expect(calls[0]).toEqual({ path: '/delete/qitem', method: 'POST', body: ['4', '8'] })
    expect(auditCalls[0]).toMatchObject({ action: 'admin.mail.quarantine.delete', metadata: { ids: [4, 8], count: 2 } })
  })

  it("unban 'all' sends unban-all", async () => {
    const res = await post({ type: 'unban', networks: 'all' })
    expect(res.status).toBe(200)
    expect(calls[0].body).toEqual({ items: [], attr: { action: 'unban-all' } })
    expect(auditCalls[0]).toMatchObject({ action: 'admin.mail.unban', metadata: { networks: 'all' } })
  })

  it('suspend sets active 0 with the address as resourceId', async () => {
    const res = await post({ type: 'mailbox', action: 'suspend', address: 'User@Example.test' })
    expect(res.status).toBe(200)
    expect(calls[0].body).toEqual({ items: ['user@example.test'], attr: { active: '0' } })
    expect(auditCalls[0]).toMatchObject({
      action: 'admin.mail.mailbox.suspend',
      resourceId: 'user@example.test',
      status: 'success',
    })
  })

  it('reset-password is super-admin only and needs a reason', async () => {
    const res = await post({ type: 'mailbox', action: 'reset-password', address: 'user@example.test', reason: 'Owner locked out' })
    expect(res.status).toBe(403)
    asSuper = true
    const noReason = await post({ type: 'mailbox', action: 'reset-password', address: 'user@example.test' })
    expect(noReason.status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it('reset-password returns the temporary password once, no-store, never in the audit log', async () => {
    asSuper = true
    const res = await post({ type: 'mailbox', action: 'reset-password', address: 'user@example.test', reason: 'Owner locked out' })
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const json = await res.json()
    expect(json.success).toBe(true)
    expect(json.temporaryPassword).toMatch(/^[A-Za-z2-9]{18}$/)

    // Mailcow got the same password with force_pw_update.
    expect(calls[0].body).toEqual({
      items: ['user@example.test'],
      attr: { password: json.temporaryPassword, password2: json.temporaryPassword, force_pw_update: '1' },
    })

    expect(auditCalls).toHaveLength(1)
    const entry = auditCalls[0]
    expect(entry).toMatchObject({ action: 'admin.mail.mailbox.reset-password', status: 'success', resourceId: 'user@example.test' })
    expect(JSON.stringify(entry.metadata)).not.toContain(json.temporaryPassword)
    expect(Object.keys(entry.metadata as object).sort()).toEqual(['address', 'error', 'reason'])
  })

  it('reset-password failure: 400, no password in the body, failure audit', async () => {
    mailcowReplies['/edit/mailbox'] = [{ type: 'danger', msg: 'mailbox_invalid' }]
    asSuper = true
    const res = await post({ type: 'mailbox', action: 'reset-password', address: 'user@example.test', reason: 'Owner locked out' })
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json).toEqual({ error: 'mailbox_invalid' })
    expect(auditCalls[0]).toMatchObject({ status: 'failure', metadata: { address: 'user@example.test', error: 'mailbox_invalid', reason: 'Owner locked out' } })
    // The password Mailcow was sent must not leak into the audit.
    const sent = (calls[0].body as { attr: { password: string } }).attr.password
    expect(JSON.stringify(auditCalls[0])).not.toContain(sent)
  })

  it('mail server outage: 502 with a generic error and a failure audit', async () => {
    mailcowReplies['/edit/mailq'] = new Response('bad gateway', { status: 502 })
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await post({ type: 'queue', action: 'flush' })
      expect(res.status).toBe(502)
      expect((await res.json()).error).toMatch(/Could not reach the mail server/)
      expect(auditCalls[0]).toMatchObject({ action: 'admin.mail.queue', status: 'failure' })
    } finally {
      errSpy.mockRestore()
    }
  })
})
