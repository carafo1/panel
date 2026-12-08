/**
 * Developer tools, against a real database: GitHub tokens stay encrypted and
 * never leave the server, webhook secrets are shown once and can be rotated,
 * assistant conversations belong to their owner, and a customer's "Run checks"
 * touches only their own monitors.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import { sealGithubToken, isSealedGithubToken, openGithubToken, readIntegrationToken } from '@/lib/github-token'
import * as ghMe from '@/app/api/github/me/route'
import * as ghItem from '@/app/api/github/[id]/route'
import * as ghDisconnect from '@/app/api/github/disconnect/route'
import * as webhooks from '@/app/api/webhooks/route'
import * as webhookItem from '@/app/api/webhooks/[id]/route'
import * as rotate from '@/app/api/webhooks/[id]/rotate-secret/route'
import * as chat from '@/app/api/assistant/chat/route'
import * as monitorsRun from '@/app/api/monitors/run/route'
import * as monitors from '@/app/api/monitors/route'
import { makeUser, makeProject, authed, params } from './helpers'
import { NextRequest } from 'next/server'

type U = Awaited<ReturnType<typeof makeUser>>
let alice: U
let bob: U

const nreq = (token: string | null, url: string, init: RequestInit = {}) =>
  new NextRequest(authed(token, url, init))

beforeAll(async () => {
  alice = await makeUser('dt-alice')
  bob = await makeUser('dt-bob')
})

describe('GitHub tokens', () => {
  it('seals a legacy plaintext row on read and never returns the token', async () => {
    await db.githubIntegration.create({
      data: { userId: alice.id, githubId: '42', accessToken: 'ghp_legacyplaintexttoken000000', username: 'alice' },
    })
    const res = await ghMe.GET(nreq(alice.token, '/api/github/me'))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.integration.hasToken).toBe(true)
    expect(JSON.stringify(body)).not.toContain('ghp_legacyplaintexttoken')

    const row = await db.githubIntegration.findFirst({ where: { userId: alice.id, projectId: null } })
    expect(await readIntegrationToken(row!)).toBe('ghp_legacyplaintexttoken000000')
    const after = await db.githubIntegration.findUnique({ where: { id: row!.id } })
    expect(isSealedGithubToken(after!.accessToken)).toBe(true)
    expect(openGithubToken(after!.accessToken)).toBe('ghp_legacyplaintexttoken000000')
  })

  it('PATCH saves auto-deploy and branch onto a linked git website; others get 404', async () => {
    const project = await makeProject(alice.id, {
      deploymentSource: 'git',
      repoUrl: 'https://github.com/alice/site.git',
      sourceBranch: 'main',
      autoDeploy: true,
    })
    const integ = await db.githubIntegration.create({
      data: {
        userId: alice.id, projectId: project.id, githubId: '42', username: 'alice',
        accessToken: sealGithubToken('ghp_demo_x'), repoFullName: 'alice/site', branch: 'main',
      },
    })

    const denied = await ghItem.PATCH(
      nreq(bob.token, `/api/github/${integ.id}`, { method: 'PATCH', body: JSON.stringify({ autoDeploy: false }) }),
      params({ id: integ.id })
    )
    expect(denied.status).toBe(404)

    const bad = await ghItem.PATCH(
      nreq(alice.token, `/api/github/${integ.id}`, { method: 'PATCH', body: JSON.stringify({ branch: '--upload-pack=x' }) }),
      params({ id: integ.id })
    )
    expect(bad.status).toBe(400)

    const ok = await ghItem.PATCH(
      nreq(alice.token, `/api/github/${integ.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ autoDeploy: false, branch: 'release' }),
      }),
      params({ id: integ.id })
    )
    const body = await ok.json()
    expect(ok.status).toBe(200)
    expect(body.websiteUpdated).toBe(true)
    expect(JSON.stringify(body)).not.toContain('ghp_demo_x')
    const p = await db.project.findUnique({ where: { id: project.id } })
    expect(p!.autoDeploy).toBe(false)
    expect(p!.sourceBranch).toBe('release')

    // Disconnect stops auto-deploy on the website.
    await db.project.update({ where: { id: project.id }, data: { autoDeploy: true } })
    const disc = await ghDisconnect.POST(
      nreq(alice.token, '/api/github/disconnect', { method: 'POST', body: JSON.stringify({ projectId: project.id }) })
    )
    expect(disc.status).toBe(200)
    expect((await db.project.findUnique({ where: { id: project.id } }))!.autoDeploy).toBe(false)
  })
})

describe('webhook secrets', () => {
  it('shows the secret once, masks it after, rotates it, and validates events', async () => {
    const badEvents = await webhooks.POST(
      authed(alice.token, '/api/webhooks', {
        method: 'POST',
        body: JSON.stringify({ name: 'x', url: 'https://example.com/hook', events: ['repo.pushed'] }),
      })
    )
    expect(badEvents.status).toBe(400)

    const created = await webhooks.POST(
      authed(alice.token, '/api/webhooks', {
        method: 'POST',
        body: JSON.stringify({ name: 'ci', url: 'https://example.com/hook', events: ['deployment.success'] }),
      })
    )
    expect(created.status).toBe(201)
    const { webhook } = await created.json()
    expect(webhook.secret).toMatch(/^whsec_[0-9a-f]{64}$/)

    const list = await (await webhooks.GET(authed(alice.token, '/api/webhooks'))).json()
    const listed = list.webhooks.find((w: { id: string }) => w.id === webhook.id)
    expect(listed.secret).not.toBe(webhook.secret)

    const detail = await (await webhookItem.GET(authed(alice.token, `/api/webhooks/${webhook.id}`), params({ id: webhook.id }))).json()
    expect(detail.webhook.secret).not.toBe(webhook.secret)

    const otherRotate = await rotate.POST(
      authed(bob.token, `/api/webhooks/${webhook.id}/rotate-secret`, { method: 'POST' }),
      params({ id: webhook.id })
    )
    expect(otherRotate.status).toBe(404)

    const rotated = await rotate.POST(
      authed(alice.token, `/api/webhooks/${webhook.id}/rotate-secret`, { method: 'POST' }),
      params({ id: webhook.id })
    )
    expect(rotated.status).toBe(200)
    const r = await rotated.json()
    expect(r.secret).toMatch(/^whsec_/)
    expect(r.secret).not.toBe(webhook.secret)
    expect((await db.webhook.findUnique({ where: { id: webhook.id } }))!.secret).toBe(r.secret)

    const patchBad = await webhookItem.PATCH(
      authed(alice.token, `/api/webhooks/${webhook.id}`, { method: 'PATCH', body: JSON.stringify({ events: ['nope'] }) }),
      params({ id: webhook.id })
    )
    expect(patchBad.status).toBe(400)
  })
})

describe('assistant sessions', () => {
  it("refuses another user's session id and caps message length", async () => {
    const first = await chat.POST(
      authed(alice.token, '/api/assistant/chat', { method: 'POST', body: JSON.stringify({ message: 'hello' }) })
    )
    expect(first.status).toBe(200)
    const { sessionId, aiAvailable, response } = await first.json()
    expect(sessionId.startsWith(`${alice.id}:`)).toBe(true)
    expect(aiAvailable).toBe(false)
    expect(response).toContain('limited offline helper')

    const hijack = await chat.POST(
      authed(bob.token, '/api/assistant/chat', { method: 'POST', body: JSON.stringify({ message: 'hi', sessionId }) })
    )
    expect(hijack.status).toBe(404)

    const del = await chat.DELETE(
      authed(bob.token, `/api/assistant/chat?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    )
    expect(del.status).toBe(404)

    const long = await chat.POST(
      authed(alice.token, '/api/assistant/chat', { method: 'POST', body: JSON.stringify({ message: 'x'.repeat(4001) }) })
    )
    expect(long.status).toBe(400)

    const own = await chat.DELETE(
      authed(alice.token, `/api/assistant/chat?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    )
    expect(own.status).toBe(200)
  })
})

describe('monitor runs', () => {
  it('a customer run checks only their own monitors; intervals under 30s are refused', async () => {
    const aliceSite = await makeProject(alice.id, { customDomain: 'alice-mon.example.test' })
    const bobSite = await makeProject(bob.id, { customDomain: 'bob-mon.example.test' })

    const tooFast = await monitors.POST(
      authed(alice.token, '/api/monitors', {
        method: 'POST',
        body: JSON.stringify({ projectId: aliceSite.id, url: 'https://alice-mon.example.test/', intervalSec: 10 }),
      })
    )
    expect(tooFast.status).toBe(400)

    // Disabled monitors: nothing is probed over the network, but scope is observable.
    await db.uptimeMonitor.create({ data: { projectId: aliceSite.id, url: 'https://alice-mon.example.test/', enabled: false } })
    const bobMon = await db.uptimeMonitor.create({
      data: { projectId: bobSite.id, url: 'https://bob-mon.example.test/', enabled: false },
    })

    const res = await monitorsRun.POST(authed(alice.token, '/api/monitors/run', { method: 'POST' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scope).toBe('own')
    expect(body.checked).toBe(0)
    const untouched = await db.uptimeMonitor.findUnique({ where: { id: bobMon.id } })
    expect(untouched!.lastCheckedAt).toBeNull()

    const unauth = await monitorsRun.POST(authed(null, '/api/monitors/run', { method: 'POST' }))
    expect(unauth.status).toBe(401)
  })
})
