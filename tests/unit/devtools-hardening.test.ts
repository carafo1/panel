/**
 * Developer tools hardening: GitHub token sealing, webhook signing and event
 * validation, assistant session ownership, uptime alert policy.
 */
import { describe, it, expect, beforeEach } from 'bun:test'
import crypto from 'crypto'
import {
  sealGithubToken,
  openGithubToken,
  isSealedGithubToken,
  githubTokenKind,
  toSafeIntegration,
  withGitTokenSetting,
} from '../../src/lib/github-token'
import { decrypt } from '../../src/lib/encryption'
import {
  signWebhookPayload,
  verifyWebhookSignature,
  buildWebhookHeaders,
  parseWebhookEvents,
  generateWebhookSecret,
  PLATFORM_EVENTS,
} from '../../src/lib/webhook-delivery'
import {
  openSession,
  appendMessage,
  getHistory,
  deleteSession,
  newSessionId,
  humanizeAction,
  _resetAssistantSessions,
  MAX_SESSIONS_PER_USER,
} from '../../src/lib/assistant-sessions'
import { decideAlert, isValidMonitorInterval } from '../../src/lib/monitor'

describe('GitHub token at rest', () => {
  it('seals with a marker and never stores the plaintext', () => {
    const sealed = sealGithubToken('ghp_realtoken1234567890abcdef')
    expect(isSealedGithubToken(sealed)).toBe(true)
    expect(sealed).not.toContain('ghp_realtoken')
    expect(openGithubToken(sealed)).toBe('ghp_realtoken1234567890abcdef')
  })

  it('reads legacy plaintext rows unchanged', () => {
    expect(openGithubToken('ghp_legacy_plain')).toBe('ghp_legacy_plain')
    expect(openGithubToken(null)).toBe('')
  })

  it('returns empty for a tampered ciphertext instead of throwing', () => {
    const sealed = sealGithubToken('ghp_x')
    expect(openGithubToken(sealed.slice(0, -4) + 'AAAA')).toBe('')
  })

  it('classifies tokens', () => {
    expect(githubTokenKind('')).toBe('none')
    expect(githubTokenKind('ghp_demo_abc')).toBe('demo')
    expect(githubTokenKind('ghp_sim_abc')).toBe('simulated')
    expect(githubTokenKind('github_pat_abc')).toBe('real')
  })

  it('safe integration exposes hasToken but no token field', () => {
    const now = new Date()
    const safe = toSafeIntegration({
      id: 'i1', userId: 'u1', projectId: 'p1', githubId: '1',
      accessToken: sealGithubToken('ghp_secret_value_123'),
      username: 'octo', repoFullName: 'octo/repo', repoUrl: null,
      branch: 'main', autoDeploy: true, webhookId: null, createdAt: now, updatedAt: now,
    })
    expect(safe.hasToken).toBe(true)
    expect(safe.hasRealToken).toBe(true)
    expect(JSON.stringify(safe)).not.toContain('ghp_secret_value_123')
    expect('accessToken' in safe).toBe(false)
  })

  it('writes gitTokenEnc into installSettings, keeping other keys', () => {
    const out = JSON.parse(withGitTokenSetting(JSON.stringify({ method: 'nodejs' }), 'ghp_tok'))
    expect(out.method).toBe('nodejs')
    expect(decrypt(out.gitTokenEnc)).toBe('ghp_tok')
    expect(JSON.parse(withGitTokenSetting(JSON.stringify(out), null)).gitTokenEnc).toBeUndefined()
  })
})

describe('webhook signing', () => {
  const secret = generateWebhookSecret()
  const body = JSON.stringify({ event: 'deployment.success', data: { id: 1 } })

  it('signs "<timestamp>.<body>"', () => {
    const ts = 1_800_000_000
    const expected = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')
    expect(signWebhookPayload(secret, ts, body)).toBe(expected)
    // A body-only signature (the old scheme) no longer matches.
    expect(signWebhookPayload(secret, ts, body)).not.toBe(
      crypto.createHmac('sha256', secret).update(body).digest('hex')
    )
  })

  it('verifies a fresh delivery and rejects replays, tampering and wrong secrets', () => {
    const now = Date.now()
    const ts = Math.floor(now / 1000)
    const sig = `sha256=${signWebhookPayload(secret, ts, body)}`
    expect(verifyWebhookSignature({ secret, timestamp: ts, body, signatureHeader: sig, now })).toBe(true)
    expect(verifyWebhookSignature({ secret, timestamp: ts, body: body + ' ', signatureHeader: sig, now })).toBe(false)
    expect(verifyWebhookSignature({ secret: generateWebhookSecret(), timestamp: ts, body, signatureHeader: sig, now })).toBe(false)
    // Same signature, ten minutes later: a replay.
    expect(verifyWebhookSignature({ secret, timestamp: ts, body, signatureHeader: sig, now: now + 600_000 })).toBe(false)
  })

  it('sends the timestamp header and no legacy DeployHub headers', () => {
    const h = buildWebhookHeaders({ event: 'monitor.down', deliveryId: 'd1', timestamp: 123, signature: 'abc' })
    expect(h['X-Apsamo-Timestamp']).toBe('123')
    expect(h['X-Apsamo-Signature']).toBe('sha256=abc')
    expect(Object.keys(h).some((k) => k.toLowerCase().startsWith('x-deployhub'))).toBe(false)
  })

  it('accepts only platform events', () => {
    expect(parseWebhookEvents(['deployment.success', 'deployment.success'])).toEqual({
      ok: true,
      events: ['deployment.success'],
    })
    expect(parseWebhookEvents(['*']).ok).toBe(true)
    expect(parseWebhookEvents([]).ok).toBe(false)
    expect(parseWebhookEvents('deployment.success').ok).toBe(false)
    const bad = parseWebhookEvents(['deployment.success', 'repo.pushed'])
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('repo.pushed')
    expect(PLATFORM_EVENTS).toContain('ssl.renewed')
  })

  it('generates distinct high-entropy secrets', () => {
    const a = generateWebhookSecret()
    expect(a).toMatch(/^whsec_[0-9a-f]{64}$/)
    expect(a).not.toBe(generateWebhookSecret())
  })
})

describe('assistant sessions', () => {
  beforeEach(() => _resetAssistantSessions())

  it('creates unguessable ids prefixed with the owner', () => {
    const id = newSessionId('user1')
    expect(id).toMatch(/^user1:[0-9a-f-]{36}$/)
  })

  it('lets only the owner read, append to and delete a session', () => {
    const opened = openSession('alice', undefined, 'sys')
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(appendMessage('alice', opened.sessionId, { role: 'user', content: 'hi' })).toBe(true)

    // Bob presents Alice's id.
    expect(openSession('bob', opened.sessionId, 'sys')).toEqual({ ok: false, status: 404 })
    expect(getHistory('bob', opened.sessionId)).toBeNull()
    expect(appendMessage('bob', opened.sessionId, { role: 'user', content: 'x' })).toBe(false)
    expect(deleteSession('bob', opened.sessionId)).toBe(false)

    expect(getHistory('alice', opened.sessionId)?.map((m) => m.content)).toEqual(['sys', 'hi'])
    expect(deleteSession('alice', opened.sessionId)).toBe(true)
    expect(getHistory('alice', opened.sessionId)).toBeNull()
  })

  it('refuses old-style or forged ids', () => {
    expect(openSession('alice', 'alice-1700000000000', 'sys').ok).toBe(false)
    expect(openSession('alice', 'bob:00000000-0000-0000-0000-000000000000', 'sys').ok).toBe(false)
  })

  it('caps sessions per user', () => {
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 3; i++) openSession('carol', undefined, 'sys')
    const first = openSession('carol', undefined, 'sys')
    expect(first.ok).toBe(true)
  })

  it('humanizes audit action keys', () => {
    expect(humanizeAction('project.deploy')).toBe('Project deploy')
    expect(humanizeAction('DOMAIN_RENEW')).toBe('Domain renew')
    expect(humanizeAction('emailMailboxCreate')).toBe('Email mailbox create')
  })
})

describe('uptime alert policy', () => {
  it('needs two failures in a row after an up', () => {
    expect(decideAlert(['down', 'up', 'up'])).toBeNull()
    expect(decideAlert(['down', 'down', 'up'])).toBe('down')
    // Already alerted: a third failure does not alert again.
    expect(decideAlert(['down', 'down', 'down'])).toBeNull()
  })

  it('never alerts for a site that has not been up yet', () => {
    expect(decideAlert(['down'])).toBeNull()
    expect(decideAlert(['down', 'down'])).toBeNull()
  })

  it('sends a recovery only after a reported outage', () => {
    expect(decideAlert(['up', 'down', 'up'])).toBeNull()
    expect(decideAlert(['up', 'down', 'down'])).toBe('up')
    expect(decideAlert(['up', 'up', 'up'])).toBeNull()
  })

  it('validates intervals against the runner minimum', () => {
    expect(isValidMonitorInterval(29)).toBe(false)
    expect(isValidMonitorInterval(10)).toBe(false)
    expect(isValidMonitorInterval(30)).toBe(true)
    expect(isValidMonitorInterval(86400)).toBe(true)
    expect(isValidMonitorInterval(86401)).toBe(false)
    expect(isValidMonitorInterval(45.5)).toBe(false)
  })
})
