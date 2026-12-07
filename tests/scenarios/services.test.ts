/**
 * The pipeline runner's command building, and the two background services
 * run as real processes against a stub panel:
 *   - worker: waits for the panel, never overlaps a task, retries failures soon
 *   - realtime: no login → refused; rooms only for users the panel allows
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { join } from 'node:path'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { io as ioClient, type Socket } from 'socket.io-client'
import { resolveStage, buildStageCommand } from '@/lib/pipeline-runner'

const root = process.cwd()
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const children: Array<{ kill: () => void }> = []
afterAll(() => children.forEach((c) => c.kill()))

describe('pipeline runner', () => {
  it('reads both stored stage shapes', () => {
    expect(resolveStage({ name: 'b', type: 'build', order: 0, config: { command: 'npm run build' } }).command).toBe('npm run build')
    const s = resolveStage({ name: 't', type: 'test', order: 0, command: 'npm test', workingDir: '/', env: { NODE_ENV: 'test' }, timeout: 120, continueOnError: true })
    expect(s).toMatchObject({ command: 'npm test', workingDir: null, timeoutMs: 120_000, continueOnError: true, problem: null })
  })

  it('rejects path escapes and bad env names, clamps the timeout', () => {
    expect(resolveStage({ name: 'x', type: 'c', order: 0, command: 'ls', workingDir: '../etc' }).problem).toBeTruthy()
    expect(resolveStage({ name: 'x', type: 'c', order: 0, command: 'ls', env: { 'A;rm -rf /': '1' } }).problem).toBeTruthy()
    expect(resolveStage({ name: 'x', type: 'c', order: 0, command: 'ls', timeout: 999_999 }).timeoutMs).toBe(3_600_000)
  })

  const bash = Bun.which('bash')
  it.skipIf(!bash)('an env value cannot inject a shell command', () => {
    const evil = resolveStage({
      name: 'x', type: 'c', order: 0, command: 'echo "$GREETING"', workingDir: 'app',
      env: { GREETING: "hi'; touch PWNED; '" },
    })
    const dir = mkdtempSync(join(tmpdir(), 'pipeline-'))
    // Stand-in for `docker exec`: print each argument the shell passes it.
    const line = buildStageCommand(evil, { containerName: 'deployhub-shop' })
      .replace('docker exec ', `printf '[%s]\\n' `)
    const out = Bun.spawnSync([bash!, '-c', line], { cwd: dir })
    const args = out.stdout.toString().trim().split('\n')
    expect(args).toContain("[GREETING=hi'; touch PWNED; ']")
    expect(existsSync(join(dir, 'PWNED'))).toBe(false)
  })
})

describe('worker service', () => {
  it('waits for the panel, never overlaps a task, and retries failures soon', async () => {
    const hits: Record<string, number> = {}
    const inFlight: Record<string, number> = {}
    const maxInFlight: Record<string, number> = {}
    const panelPort = 39_000 + Math.floor(Math.random() * 500)
    const workerPort = panelPort + 600
    const worker = Bun.spawn(['bun', join(root, 'mini-services/worker-service/index.ts')], {
      env: { ...process.env, NEXT_API_BASE: `http://127.0.0.1:${panelPort}`, CRON_API_KEY: 'k', WORKER_PORT: String(workerPort) },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    children.push(worker)

    await wait(4000) // the panel is "starting": the worker must wait, not give up
    const panel = Bun.serve({
      port: panelPort,
      async fetch(req) {
        const p = new URL(req.url).pathname
        hits[p] = (hits[p] || 0) + 1
        inFlight[p] = (inFlight[p] || 0) + 1
        maxInFlight[p] = Math.max(maxInFlight[p] || 0, inFlight[p])
        try {
          if (p === '/api/admin/jobs/process') {
            await wait(14_000) // slower than its 10s interval
            return Response.json({ processed: 0 })
          }
          if (p === '/api/billing/sweep') return new Response('boom', { status: 500 })
          return Response.json({})
        } finally {
          inFlight[p]--
        }
      },
    })
    children.push({ kill: () => panel.stop(true) })

    // Billing starts ~12s after the panel answers; its first retry is 30s later.
    await wait(55_000)
    const health = await (await fetch(`http://127.0.0.1:${workerPort}/health`)).json()
    expect(maxInFlight['/api/admin/jobs/process']).toBe(1)
    expect(hits['/api/health/check']).toBeGreaterThanOrEqual(1)
    expect(hits['/api/cron/auto-deploy']).toBeGreaterThanOrEqual(1)
    expect(hits['/api/billing/sweep']).toBeGreaterThanOrEqual(2) // retried within seconds, not an hour
    expect(health.tasks.billing.consecutiveFailures).toBeGreaterThanOrEqual(2)
    worker.kill()
  }, 90_000)
})

describe('realtime service', () => {
  // Every wait below is on an observable condition (log line, socket event,
  // ack, HTTP response). Deadlines only bound a failure, they never stand in
  // for "it has probably happened by now": the old fixed 2.5s start-up sleep
  // failed whenever the machine was busy, and the fixed ports 3003/3004 made
  // two concurrent runs talk to each other's service.
  const within = <T>(what: string, ms: number, p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms)),
    ])

  /** Start the service on free ports; resolve once BOTH servers are listening. */
  async function startRealtime(panelBase: string) {
    const svc = Bun.spawn(['bun', join(root, 'mini-services/realtime-service/index.ts')], {
      env: {
        ...process.env,
        NEXT_API_BASE: panelBase,
        REALTIME_HOST: '127.0.0.1',
        REALTIME_PORT: '0',
        REALTIME_INTERNAL_PORT: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    children.push(svc)
    const stderr = new Response(svc.stderr).text()
    let out = ''
    const ports = (async () => {
      const decoder = new TextDecoder()
      const reader = svc.stdout.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        out += decoder.decode(value, { stream: true })
        const socketPort = out.match(/Socket\.IO server running on [\d.]+:(\d+)/)?.[1]
        const internalPort = out.match(/Internal broadcast API on [\d.]+:(\d+)/)?.[1]
        if (socketPort && internalPort) {
          // Keep draining stdout so a full pipe can never block the service.
          void (async () => { while (!(await reader.read()).done) { /* discard */ } })().catch(() => {})
          return { socketPort: Number(socketPort), internalPort: Number(internalPort) }
        }
      }
      throw new Error(`realtime service exited (code ${await svc.exited}) before listening:\n${out}\n${await stderr}`)
    })()
    return { svc, ...(await within('the realtime service to listen', 20_000, ports)) }
  }

  it('requires a login and only joins rooms the panel allows', async () => {
    const panel = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const token = (req.headers.get('authorization') || '').replace('Bearer ', '')
        const { room } = (await req.json()) as { room: string }
        if (token === 'expired') return Response.json({ ok: false }, { status: 401 })
        if (token === 'good' && room === 'deployment:A') return Response.json({ ok: true, userId: 'u1' })
        return Response.json({ ok: false }, { status: 403 })
      },
    })
    children.push({ kill: () => panel.stop(true) })
    const { svc, socketPort, internalPort } = await startRealtime(`http://127.0.0.1:${panel.port}`)
    const sockets: Socket[] = []
    try {
      const connect = (token?: string) => {
        const s = ioClient(`http://127.0.0.1:${socketPort}`, { transports: ['websocket'], reconnection: false, ...(token ? { auth: { token } } : {}) })
        sockets.push(s)
        return s
      }
      /** 'connected', or the connect_error message. */
      const outcome = (s: Socket) =>
        within('the socket handshake', 10_000, new Promise<string>((r) => {
          s.once('connect', () => r('connected'))
          s.once('connect_error', (e) => r(e.message))
        }))
      const broadcast = async (room: string, event: string) => {
        const res = await fetch(`http://127.0.0.1:${internalPort}/api/broadcast`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ room, event, data: { room } }),
        })
        expect(res.status).toBe(200)
      }

      const anon = connect()
      expect(await outcome(anon)).toBe('unauthorized')
      anon.close()

      const good = connect('good')
      expect(await outcome(good)).toBe('connected')
      const got: string[] = []
      const denied: string[] = []
      good.on('deployment:log', (d: { room: string }) => got.push(d.room))
      good.on('room-denied', (d: { room: string }) => denied.push(d.room))
      // The ack arrives once the panel has answered and the join is applied.
      const [joinA, joinB] = await within('both join decisions', 10_000, Promise.all([
        good.emitWithAck('join-room', 'deployment:A'),
        good.emitWithAck('join-room', 'deployment:B'),
      ]))
      expect(joinA).toEqual({ ok: true, status: 200 })
      expect(joinB).toEqual({ ok: false, status: 403 })
      await broadcast('deployment:A', 'deployment:log')
      await broadcast('deployment:B', 'deployment:log')
      // Barrier: events to one socket arrive in emit order, so once this one
      // is here, anything wrongly delivered from room B would already be too.
      const barrier = new Promise<void>((r) => good.once('test:barrier', () => r()))
      await broadcast('deployment:A', 'test:barrier')
      await within('the barrier event', 10_000, barrier)
      good.close()
      expect(got).toEqual(['deployment:A'])
      expect(denied).toEqual(['deployment:B'])

      const stale = connect('expired')
      expect(await outcome(stale)).toBe('connected')
      const reason = within('the server to drop the expired login', 10_000, new Promise<string>((r) => {
        stale.once('disconnect', (why) => r(why))
      }))
      stale.emit('join-room', 'deployment:A')
      expect(await reason).toBe('io server disconnect')
    } finally {
      sockets.forEach((s) => s.close())
      svc.kill()
      await svc.exited
      panel.stop(true)
    }
  }, 60_000)
})
