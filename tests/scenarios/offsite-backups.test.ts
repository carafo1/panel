/**
 * Off-site copies in Bunny Storage, against a local mock of the Bunny
 * Storage HTTP API (PUT with Checksum, GET file, GET folder/ listing, DELETE):
 *
 *   - the client: checksum header, retries with backoff, list, delete,
 *     download, 404, "not configured", the key never in an error
 *   - website backups: upload (encrypted, verified) → stored → local
 *     retention keeps the newest N and never an unconfirmed one
 *   - download and restore read the off-site copy when the local file is gone
 *   - a failed upload is retried by the sweep after its backoff
 *   - deleting a backup (and retention) deletes the remote objects; a failed
 *     remote delete is queued and retried
 *   - system / mail uploads through the CLI: idempotent, backfill, retention
 *   - BACKUP_ENCRYPTION=off: plain objects (natural names, identical bytes, no
 *     key), download / restore of plain and mixed .enc + plain history, CLI
 *     exit codes, dashboard / status / console show it as information only
 *   - console endpoints: Bunny overview (403 for customers / API keys),
 *     super-admin-only restore, bulk actions, customer sort, background backups
 */
import { setDefaultTimeout, describe, it, expect, beforeAll, afterAll, beforeEach, spyOn } from 'bun:test'
setDefaultTimeout(30_000)
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { db } from '@/lib/db'
import { hashApiKey } from '@/lib/auth'
import { decryptBuffer, encryptBuffer, parseBackupKey } from '@/lib/backup-crypto'
import {
  deleteObject,
  downloadObject,
  listObjects,
  offsiteConfig,
  OffsiteNotConfiguredError,
  OffsiteNotFoundError,
  uploadObject,
} from '@/lib/offsite-storage'
import {
  applyLocalRetention,
  materializeOffsiteBackup,
  offsiteHealth,
  offsiteOverview,
  offsiteReadiness,
  openOffsiteArchive,
  applySystemLocalRetention,
  backupSeries,
  pruneRemoteObjects,
  runOffsiteSweep,
  uploadLocalPath,
  uploadWebsiteBackup,
  websiteObjectKey,
} from '@/lib/offsite-backups'
import { deleteBackup, pruneBackups, restoreBackup } from '@/lib/vps/backups'
import * as vpsBackups from '@/lib/vps/backups'
import { restoreFilesAndDatabases } from '@/lib/vps/backup-db-restore'
import { backupJobPromise } from '@/lib/backup-jobs'
import { buildOperatorDashboard } from '@/lib/operator-dashboard'
import { integrationStatuses } from '@/lib/platform-status'
import { main as offsiteCli } from '../../scripts/offsite-upload'
import * as customerBackups from '@/app/api/hosting/[id]/backups/route'
import * as customerBackup from '@/app/api/hosting/[id]/backups/[backupId]/route'
import * as bunnyRoute from '@/app/api/admin/backups/bunny/route'
import * as restoreRoute from '@/app/api/admin/websites/[id]/backups/[backupId]/route'
import * as bulkRoute from '@/app/api/admin/websites/bulk/route'
import * as customersRoute from '@/app/api/admin/customers/route'
import { authed, makePlan, makeProject, makeUser, params, uid, DAY } from './helpers'

// ── Mock Bunny Storage ────────────────────────────────────────────────────

const ZONE = 'testzone'
const ACCESS_KEY = `bunny-secret-${randomBytes(6).toString('hex')}`
const ENC_KEY_HEX = randomBytes(32).toString('hex')

const store = new Map<string, Buffer>() // "<path inside zone>" → bytes
const log: Array<{ method: string; path: string; checksum?: string; accessKey?: string }> = []
const faults = { put500: 0, putBadChecksum: 0, delete500: 0, alwaysFailPut: false }
let server: http.Server

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || '/', 'http://x')
  const raw = url.pathname
  const parts = raw.split('/').slice(1).map(decodeURIComponent)
  const zone = parts.shift()
  const isDir = raw.endsWith('/')
  const path = parts.filter(Boolean).join('/')
  log.push({ method: req.method!, path, checksum: req.headers.checksum as string | undefined, accessKey: req.headers.accesskey as string | undefined })
  if (req.headers.accesskey !== ACCESS_KEY || zone !== ZONE) {
    res.writeHead(401).end('{"HttpCode":401,"Message":"Unauthorized"}')
    return
  }
  if (req.method === 'PUT') {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      if (faults.alwaysFailPut || faults.put500 > 0) {
        if (faults.put500 > 0) faults.put500--
        res.writeHead(500).end('boom')
        return
      }
      const sum = createHash('sha256').update(body).digest('hex').toUpperCase()
      let expected = req.headers.checksum as string | undefined
      if (faults.putBadChecksum > 0) {
        faults.putBadChecksum--
        expected = 'X'
      }
      if (expected && expected !== sum) {
        res.writeHead(400).end('{"HttpCode":400,"Message":"Checksum mismatch"}')
        return
      }
      store.set(path, body)
      res.writeHead(201).end('{"HttpCode":201,"Message":"File uploaded."}')
    })
    return
  }
  if (req.method === 'GET' && isDir) {
    const prefix = path ? `${path}/` : ''
    const seen = new Map<string, { ObjectName: string; Length: number; IsDirectory: boolean; LastChanged: string }>()
    for (const [k, v] of store) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const [first, ...more] = rest.split('/')
      seen.set(first, { ObjectName: first, Length: more.length ? 0 : v.length, IsDirectory: more.length > 0, LastChanged: new Date().toISOString() })
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([...seen.values()]))
    return
  }
  if (req.method === 'GET') {
    const v = store.get(path)
    if (!v) {
      res.writeHead(404).end('{"HttpCode":404,"Message":"Object Not Found"}')
      return
    }
    res.writeHead(200, { 'Content-Length': String(v.length) }).end(v)
    return
  }
  if (req.method === 'DELETE') {
    if (faults.delete500 > 0) {
      faults.delete500--
      res.writeHead(500).end('nope')
      return
    }
    let n = 0
    for (const k of [...store.keys()]) {
      if (k === path || k.startsWith(`${path}/`)) {
        store.delete(k)
        n++
      }
    }
    res.writeHead(n ? 200 : 404).end()
    return
  }
  res.writeHead(405).end()
}

// ── Environment ───────────────────────────────────────────────────────────

const saved: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'BUNNY_STORAGE_ZONE', 'BUNNY_STORAGE_KEY', 'BUNNY_STORAGE_HOST', 'BUNNY_BACKUP_PREFIX', 'BUNNY_RETRY_BASE_MS',
  'BACKUP_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION', 'STORAGE_ROOT', 'BACKUP_DIR', 'MAILCOW_BACKUP_DIR', 'BACKUP_LOCAL_KEEP', 'OFFSITE_KEEP_DAYS',
]
let root: string
let serverId: string
let remoteServerId: string
const key = parseBackupKey(ENC_KEY_HEX)

function useBunny() {
  process.env.BUNNY_STORAGE_ZONE = ZONE
  process.env.BUNNY_STORAGE_KEY = ACCESS_KEY
  process.env.BACKUP_ENCRYPTION_KEY = ENC_KEY_HEX
  process.env.BACKUP_ENCRYPTION = ''
}

/** The owner's opt-out: plain objects, no key at all. */
function plainMode() {
  process.env.BACKUP_ENCRYPTION = 'off'
  process.env.BACKUP_ENCRYPTION_KEY = ''
}

async function readAll(r: Readable): Promise<Buffer> {
  const out: Buffer[] = []
  for await (const c of r) out.push(c as Buffer)
  return Buffer.concat(out)
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex').toUpperCase()

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  server = http.createServer(handle)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  root = mkdtempSync(join(tmpdir(), 'apsamo-offsite-'))
  for (const d of ['storage', 'backups', 'mail']) mkdirSync(join(root, d), { recursive: true })
  useBunny()
  process.env.BUNNY_STORAGE_HOST = `http://127.0.0.1:${port}`
  process.env.BUNNY_BACKUP_PREFIX = 'Apsamo Backup'
  process.env.BUNNY_RETRY_BASE_MS = '5'
  process.env.STORAGE_ROOT = join(root, 'storage')
  process.env.BACKUP_DIR = join(root, 'backups')
  process.env.MAILCOW_BACKUP_DIR = join(root, 'mail')
  process.env.BACKUP_LOCAL_KEEP = '2'
  delete process.env.OFFSITE_KEEP_DAYS
  serverId = (
    await db.server.create({ data: { name: uid('off'), ip: '127.0.0.1', sshHost: 'localhost', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 } })
  ).id
  remoteServerId = (
    await db.server.create({ data: { name: uid('offr'), ip: '10.0.0.9', sshHost: '10.0.0.9', cpuCores: 1, ramGB: 1, storageGB: 10, bandwidthGB: 100 } })
  ).id
})

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  await new Promise<void>((r) => server.close(() => r()))
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* Windows may hold a handle */
  }
})

beforeEach(() => {
  faults.put500 = 0
  faults.putBadChecksum = 0
  faults.delete500 = 0
  faults.alwaysFailPut = false
  useBunny()
})

const z = (k: string) => k // keys in the store are the zone-relative paths

/** A website backup on disk: archive + one SQLite dump, and its row. */
async function makeBackup(projectId: string, opts: { minutesAgo?: number; status?: string; size?: number } = {}) {
  const filename = `${new Date(Date.now() - (opts.minutesAgo ?? 0) * 60_000).toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.tar.gz`
  const dir = join(process.env.STORAGE_ROOT!, 'backups', projectId)
  mkdirSync(dir, { recursive: true })
  const archive = randomBytes(opts.size ?? 3000)
  const dump = randomBytes(700)
  writeFileSync(join(dir, filename), archive)
  writeFileSync(join(dir, `${filename}.db-main.sqlite`), dump)
  const row = await db.websiteBackup.create({
    data: {
      projectId,
      filename,
      sizeBytes: archive.length,
      status: opts.status ?? 'completed',
      createdAt: new Date(Date.now() - (opts.minutesAgo ?? 0) * 60_000),
    },
  })
  return { row, archive, dump, dir }
}

async function site(extra: Record<string, unknown> = {}) {
  const u = await makeUser('off-owner')
  const p = await makeProject(u.id, { serverId, deployPath: join(root, 'live', uid('p')), ...extra })
  return { user: u, project: p }
}

// ── The client ────────────────────────────────────────────────────────────

describe('Bunny Storage client', () => {
  it('uploads with an uppercase SHA-256 Checksum header, lists, downloads and deletes', async () => {
    const body = Buffer.from('hello bunny')
    const sum = createHash('sha256').update(body).digest('hex')
    await uploadObject({ key: 'Apsamo Backup/t/a.bin', body: () => Readable.from([body]), size: body.length, sha256: sum })
    const put = log.filter((l) => l.method === 'PUT' && l.path === 'Apsamo Backup/t/a.bin').pop()
    expect(put?.checksum).toBe(sum.toUpperCase())
    expect(put?.accessKey).toBe(ACCESS_KEY)

    const listed = await listObjects('Apsamo Backup/t')
    expect(listed.find((e) => e.name === 'a.bin')).toMatchObject({ bytes: body.length, isDirectory: false, key: 'Apsamo Backup/t/a.bin' })

    const { stream } = await downloadObject('Apsamo Backup/t/a.bin')
    const chunks: Buffer[] = []
    for await (const c of stream) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('hello bunny')

    await deleteObject('Apsamo Backup/t/a.bin')
    expect(store.has('Apsamo Backup/t/a.bin')).toBe(false)
    await deleteObject('Apsamo Backup/t/a.bin') // missing is not an error
  })

  it('retries 5xx and a checksum rejection, then succeeds', async () => {
    faults.put500 = 2
    faults.putBadChecksum = 1
    const before = log.length
    const body = Buffer.from('retry me')
    await uploadObject({ key: 'Apsamo Backup/t/r.bin', body: () => Readable.from([body]), size: body.length })
    expect(log.slice(before).filter((l) => l.method === 'PUT').length).toBe(4) // 2 × 500, 1 checksum reject, then 201
    expect(store.get(z('Apsamo Backup/t/r.bin'))?.toString()).toBe('retry me')
  })

  it('gives up after the retry budget and never puts the key in the error', async () => {
    faults.alwaysFailPut = true
    let err: Error | null = null
    try {
      await uploadObject({ key: 'Apsamo Backup/t/x.bin', body: () => Readable.from([Buffer.from('x')]), size: 1 })
    } catch (e) {
      err = e as Error
    }
    expect(err?.message).toContain('HTTP 500')
    expect(err?.message).not.toContain(ACCESS_KEY)
  })

  it('does not retry 401 and explains it', async () => {
    process.env.BUNNY_STORAGE_KEY = 'wrong'
    const before = log.length
    let err: Error | null = null
    try {
      await listObjects('Apsamo Backup')
    } catch (e) {
      err = e as Error
    }
    expect(log.length - before).toBe(1)
    expect(err?.message).toContain('BUNNY_STORAGE_KEY')
    expect(err?.message).not.toContain('wrong')
  })

  it('404 on download is OffsiteNotFoundError; an unknown folder lists empty', async () => {
    await expect(downloadObject('Apsamo Backup/none.bin')).rejects.toBeInstanceOf(OffsiteNotFoundError)
    expect(await listObjects('Apsamo Backup/no-such-folder')).toEqual([])
  })

  it('not configured → a clean error and a null config, no crash', async () => {
    process.env.BUNNY_STORAGE_ZONE = ''
    expect(offsiteConfig()).toBeNull()
    await expect(listObjects('x')).rejects.toBeInstanceOf(OffsiteNotConfiguredError)
    const h = await offsiteHealth()
    expect(h.configured).toBe(false)
    expect(JSON.stringify(h)).not.toContain(ACCESS_KEY)
  })
})

// ── Website backups ───────────────────────────────────────────────────────

describe('website backups off-site', () => {
  it('uploads archive + dumps encrypted, verifies, and marks the row stored', async () => {
    const { project } = await site()
    const { row, archive, dump } = await makeBackup(project.id)
    const r = await uploadWebsiteBackup(row.id)
    expect(r).toMatchObject({ ok: true, status: 'stored' })

    const mainKey = websiteObjectKey(project.id, row.filename)
    expect(mainKey).toBe(`Apsamo Backup/websites/${project.id}/${row.filename}.enc`)
    const sealed = store.get(mainKey)!
    expect(sealed.includes(archive.subarray(0, 64))).toBe(false) // encrypted at rest
    expect((await decryptBuffer(key, sealed)).equals(archive)).toBe(true)
    const dumpSealed = store.get(`Apsamo Backup/websites/${project.id}/${row.filename}.db-main.sqlite.enc`)!
    expect((await decryptBuffer(key, dumpSealed)).equals(dump)).toBe(true)

    const after = await db.websiteBackup.findUnique({ where: { id: row.id } })
    expect(after).toMatchObject({ offsiteStatus: 'stored', offsiteKey: mainKey, offsiteError: null, localPresent: true })
    expect(Number(after!.offsiteBytes)).toBe(sealed.length + dumpSealed.length)
    expect(after!.offsiteAt).toBeInstanceOf(Date)
  })

  it('refuses to upload without BACKUP_ENCRYPTION_KEY (never in the clear) and says why', async () => {
    const { project } = await site()
    const { row } = await makeBackup(project.id)
    process.env.BACKUP_ENCRYPTION_KEY = ''
    const puts = log.filter((l) => l.method === 'PUT').length
    const r = await uploadWebsiteBackup(row.id)
    expect(r.status).toBe('skipped')
    expect(r.message).toContain('BACKUP_ENCRYPTION_KEY')
    expect(log.filter((l) => l.method === 'PUT').length).toBe(puts)
    const h = await offsiteHealth()
    expect(h.keyProblem).toContain('BACKUP_ENCRYPTION_KEY')
  })

  it('local retention keeps the newest 2 on disk and never removes an unconfirmed copy', async () => {
    const { project } = await site()
    const oldest = await makeBackup(project.id, { minutesAgo: 40 })
    const unconfirmed = await makeBackup(project.id, { minutesAgo: 30 })
    const older = await makeBackup(project.id, { minutesAgo: 20 })
    const newer = await makeBackup(project.id, { minutesAgo: 10 })
    const newest = await makeBackup(project.id, { minutesAgo: 1 })
    for (const b of [oldest, older, newer, newest]) expect((await uploadWebsiteBackup(b.row.id)).ok).toBe(true)

    await applyLocalRetention(project.id)
    const rows = await db.websiteBackup.findMany({ where: { projectId: project.id } })
    const by = new Map(rows.map((r) => [r.id, r]))
    // Newest two stay local.
    expect(by.get(newest.row.id)!.localPresent).toBe(true)
    expect(by.get(newer.row.id)!.localPresent).toBe(true)
    expect(existsSync(join(newest.dir, newest.row.filename))).toBe(true)
    // Older, confirmed off-site: removed locally (dumps too).
    expect(by.get(older.row.id)!.localPresent).toBe(false)
    expect(existsSync(join(older.dir, older.row.filename))).toBe(false)
    expect(existsSync(join(older.dir, `${older.row.filename}.db-main.sqlite`))).toBe(false)
    expect(by.get(oldest.row.id)!.localPresent).toBe(false)
    // Never uploaded: kept, whatever its age.
    expect(by.get(unconfirmed.row.id)!.localPresent).toBe(true)
    expect(existsSync(join(unconfirmed.dir, unconfirmed.row.filename))).toBe(true)
  })

  it('download streams the off-site copy (decrypted) when the local archive is gone', async () => {
    const { user, project } = await site()
    const { row, archive, dir } = await makeBackup(project.id, { size: 300_000 })
    await uploadWebsiteBackup(row.id)
    rmSync(join(dir, row.filename))
    await db.websiteBackup.update({ where: { id: row.id }, data: { localPresent: false } })

    const res = await customerBackup.GET(authed(user.token, `/api/hosting/${project.id}/backups/${row.id}`), params({ id: project.id, backupId: row.id }))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(archive.length))
    const got = Buffer.from(await res.arrayBuffer())
    expect(got.equals(archive)).toBe(true)
  })

  it('restore fetches archive + dumps from Bunny into a private temp folder and cleans it up', async () => {
    const { project } = await site()
    const { row, archive, dump, dir } = await makeBackup(project.id)
    await uploadWebsiteBackup(row.id)
    rmSync(join(dir, row.filename))
    rmSync(join(dir, `${row.filename}.db-main.sqlite`))

    const fetched = await materializeOffsiteBackup({ projectId: project.id, filename: row.filename, offsiteKey: row.offsiteKey })
    expect(fetched.dir.startsWith(join(process.env.STORAGE_ROOT!, 'offsite-restore'))).toBe(true)
    expect(readFileSync(fetched.archivePath).equals(archive)).toBe(true)
    expect(readFileSync(join(fetched.dir, `${row.filename}.db-main.sqlite`)).equals(dump)).toBe(true)
    await fetched.cleanup()
    expect(existsSync(fetched.dir)).toBe(false)
  })

  it('restore imports the database dumps that came back from Bunny (not only the files)', async () => {
    const { project } = await site()
    const { row, dir } = await makeBackup(project.id)
    const sql = gzipSync('-- Current Database: `wp_shop_1a2b`\nCREATE TABLE t (id int);\n')
    writeFileSync(join(dir, `${row.filename}.db-wp_shop_1a2b.sql.gz`), sql)
    await uploadWebsiteBackup(row.id)
    expect(store.has(websiteObjectKey(project.id, `${row.filename}.db-wp_shop_1a2b.sql.gz`))).toBe(true)
    // Only the off-site copy is left.
    for (const f of [row.filename, `${row.filename}.db-main.sqlite`, `${row.filename}.db-wp_shop_1a2b.sql.gz`]) rmSync(join(dir, f))

    const fetched = await materializeOffsiteBackup({ projectId: project.id, filename: row.filename, offsiteKey: (await db.websiteBackup.findUnique({ where: { id: row.id } }))!.offsiteKey })
    const downloaded = join(fetched.dir, `${row.filename}.db-wp_shop_1a2b.sql.gz`)
    expect(readFileSync(downloaded).equals(sql)).toBe(true)

    const commands: string[] = []
    const r = await restoreFilesAndDatabases({
      run: async (cmd) => {
        commands.push(cmd)
        return { exitCode: 0, stdout: cmd.includes(' END { print') ? 'multi 1 2\n' : '', stderr: '' }
      },
      log: () => {},
      archivePath: fetched.archivePath,
      projectRoot: join(root, 'live', 'restore-target'),
      appContainer: 'deployhub-x',
      databases: [{ name: 'wp_shop_1a2b', type: 'mariadb', externalRef: 'deployhub-db-shop-1a2b' }],
      safetyDir: join(dir, '_pre-restore'),
    })
    await fetched.cleanup()
    expect(r).toMatchObject({ ok: true, databases: ['wp_shop_1a2b'] })
    const imp = commands.find((c) => c.includes('docker exec -i'))!
    expect(imp).toContain(`gzip -dc '${downloaded}'`)
    expect(imp.startsWith('set -o pipefail;')).toBe(true)
    expect(commands.find((c) => c.startsWith('tar -xzf'))).toContain(fetched.archivePath)
    await db.websiteBackup.delete({ where: { id: row.id } })
  })

  it('restore of a backup that is neither on disk nor stored off-site fails clearly', async () => {
    const { project } = await site()
    const { row, dir } = await makeBackup(project.id)
    rmSync(join(dir, row.filename))
    const r = await restoreBackup(project.id, row.id)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('no longer on disk')
    await db.websiteBackup.delete({ where: { id: row.id } })
  })

  it('a failed upload is marked failed with backoff and the sweep retries it once due', async () => {
    const { project } = await site()
    const { row } = await makeBackup(project.id)
    await db.websiteBackup.update({ where: { id: row.id }, data: { offsiteStatus: 'pending' } })
    faults.alwaysFailPut = true
    const r = await uploadWebsiteBackup(row.id)
    expect(r.status).toBe('failed')
    let after = await db.websiteBackup.findUnique({ where: { id: row.id } })
    expect(after).toMatchObject({ offsiteStatus: 'failed', offsiteAttempts: 1 })
    expect(after!.offsiteError).toContain('HTTP 500')
    expect(after!.offsiteNextAt!.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000)

    // The dashboard and the platform status see it.
    const h = await offsiteHealth()
    expect(h.failedUploads).toBeGreaterThan(0)
    const dash = await buildOperatorDashboard({ backupDir: process.env.BACKUP_DIR! })
    expect(dash.alerts.find((a) => a.key === 'offsite_uploads')).toBeTruthy()

    faults.alwaysFailPut = false
    // Not yet due: untouched.
    await runOffsiteSweep({ maxUploads: 50 })
    expect((await db.websiteBackup.findUnique({ where: { id: row.id } }))!.offsiteStatus).toBe('failed')
    // Due: stored.
    const s = await runOffsiteSweep({ now: new Date(Date.now() + 6 * 60_000), maxUploads: 50 })
    expect(s.ready).toBe(true)
    after = await db.websiteBackup.findUnique({ where: { id: row.id } })
    expect(after!.offsiteStatus).toBe('stored')
  })

  it('backups on a remote server are not claimed (only panel-host archives are readable)', async () => {
    const u = await makeUser('off-remote')
    const p = await makeProject(u.id, { serverId: remoteServerId, deployPath: '/opt/x' })
    const row = await db.websiteBackup.create({ data: { projectId: p.id, filename: `${uid('r')}.tar.gz`, sizeBytes: 5000, status: 'completed' } })
    const r = await uploadWebsiteBackup(row.id)
    expect(r.status).toBe('skipped')
    expect((await db.websiteBackup.findUnique({ where: { id: row.id } }))!.offsiteStatus).toBeNull()
  })

  it('deleting a backup deletes its remote objects; a failed remote delete is queued and retried', async () => {
    const { project } = await site()
    const a = await makeBackup(project.id)
    await uploadWebsiteBackup(a.row.id)
    const prefix = `Apsamo Backup/websites/${project.id}/${a.row.filename}`
    expect([...store.keys()].filter((k) => k.startsWith(prefix)).length).toBe(2)
    expect((await deleteBackup(project.id, a.row.id)).ok).toBe(true)
    expect([...store.keys()].filter((k) => k.startsWith(prefix)).length).toBe(0)

    const b = await makeBackup(project.id)
    await uploadWebsiteBackup(b.row.id)
    faults.delete500 = 100
    expect((await deleteBackup(project.id, b.row.id)).ok).toBe(true) // the customer's delete still works
    const queued = await db.offsiteObject.findMany({ where: { status: 'delete_pending', key: { startsWith: `Apsamo Backup/websites/${project.id}/${b.row.filename}` } } })
    expect(queued.length).toBeGreaterThan(0)
    faults.delete500 = 0
    await runOffsiteSweep({ maxUploads: 0 })
    expect([...store.keys()].filter((k) => k.includes(b.row.filename)).length).toBe(0)
    expect(await db.offsiteObject.count({ where: { status: 'delete_pending', key: { contains: b.row.filename } } })).toBe(0)
  })

  it('plan retention pruning deletes the pruned backups from Bunny too', async () => {
    const u = await makeUser('off-ret')
    const plan = await makePlan({ maxBackups: 1 })
    await db.subscription.create({
      data: { userId: u.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY) },
    })
    const p = await makeProject(u.id, { serverId, deployPath: join(root, 'live', uid('p')) })
    const old = await makeBackup(p.id, { minutesAgo: 30 })
    const fresh = await makeBackup(p.id, { minutesAgo: 1 })
    await uploadWebsiteBackup(old.row.id)
    await uploadWebsiteBackup(fresh.row.id)
    await pruneBackups(p.id)
    expect(await db.websiteBackup.findUnique({ where: { id: old.row.id } })).toBeNull()
    expect([...store.keys()].some((k) => k.includes(old.row.filename))).toBe(false)
    expect([...store.keys()].some((k) => k.includes(fresh.row.filename))).toBe(true)
  })
})

// ── System and mail backups (CLI) ─────────────────────────────────────────

describe('system and mail uploads (scripts/offsite-upload.ts)', () => {
  it('uploads a system archive, is idempotent, and re-uploads when the remote copy vanished', async () => {
    const file = join(process.env.BACKUP_DIR!, `apsamo-backup-20261201-030000.tar.gz`)
    const content = randomBytes(5000)
    writeFileSync(file, content)
    expect(await offsiteCli(['--kind', 'system', file])).toBe(0)
    const remote = 'Apsamo Backup/system/apsamo-backup-20261201-030000.tar.gz.enc'
    expect((await decryptBuffer(key, store.get(remote)!)).equals(content)).toBe(true)
    const row = await db.offsiteObject.findUnique({ where: { key: remote } })
    expect(row).toMatchObject({ kind: 'system', status: 'stored' })

    const puts = log.filter((l) => l.method === 'PUT').length
    const again = await uploadLocalPath('system', file)
    expect(again).toMatchObject({ ok: true, skipped: true })
    expect(log.filter((l) => l.method === 'PUT').length).toBe(puts)

    store.delete(remote)
    const healed = await uploadLocalPath('system', file)
    expect(healed.ok && !healed.skipped).toBe(true)
    expect(store.has(remote)).toBe(true)
  })

  it('tars and uploads a mailcow backup folder', async () => {
    const dir = join(process.env.MAILCOW_BACKUP_DIR!, 'mailcow-2026-12-01-03-30-00')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'backup_vmail.tar.zst'), randomBytes(2000))
    expect(await offsiteCli(['--kind', 'mail', dir])).toBe(0)
    const remote = 'Apsamo Backup/mail/mailcow-2026-12-01-03-30-00.tar.gz.enc'
    const plain = await decryptBuffer(key, store.get(remote)!)
    expect(plain.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true) // a gzip stream
    // The temporary tarball is gone.
    expect(readdirSync(process.env.MAILCOW_BACKUP_DIR!).some((n) => n.startsWith('.offsite-'))).toBe(false)
  })

  it('exits 3 (and records the failure) when the key is missing', async () => {
    const file = join(process.env.BACKUP_DIR!, `apsamo-backup-20261202-030000.tar.gz`)
    writeFileSync(file, randomBytes(100))
    process.env.BACKUP_ENCRYPTION_KEY = ''
    expect(await offsiteCli(['--kind', 'system', file])).toBe(3)
    const row = await db.offsiteObject.findUnique({ where: { key: 'Apsamo Backup/system/apsamo-backup-20261202-030000.tar.gz.enc' } })
    expect(row?.status).toBe('failed')
  })

  it('--backfill uploads every local archive not yet stored (system, mail, websites, orphans) and is re-runnable', async () => {
    writeFileSync(join(process.env.BACKUP_DIR!, 'pre-update-20261203-101010.tar.gz'), randomBytes(400))
    const { project } = await site()
    const w = await makeBackup(project.id)
    const orphanDir = join(process.env.STORAGE_ROOT!, 'backups', project.id)
    writeFileSync(join(orphanDir, '2025-01-01T00-00-00-000Z-dead.tar.gz'), randomBytes(300))

    expect(await offsiteCli(['--backfill'])).toBe(0)
    expect(store.has('Apsamo Backup/system/pre-update-20261203-101010.tar.gz.enc')).toBe(true)
    expect(store.has('Apsamo Backup/system/apsamo-backup-20261202-030000.tar.gz.enc')).toBe(true) // the earlier failure
    expect((await db.websiteBackup.findUnique({ where: { id: w.row.id } }))!.offsiteStatus).toBe('stored')
    expect(store.has(`Apsamo Backup/websites/${project.id}/2025-01-01T00-00-00-000Z-dead.tar.gz.enc`)).toBe(true)

    const puts = log.filter((l) => l.method === 'PUT').length
    expect(await offsiteCli(['--backfill'])).toBe(0)
    expect(log.filter((l) => l.method === 'PUT').length).toBe(puts) // nothing uploaded twice
  })

  it('backup series come from the file name without its timestamp', () => {
    expect(backupSeries('system', '/opt/apsamo/backups/apsamo-backup-20261215-030001.tar.gz')).toBe('system:apsamo-backup')
    expect(backupSeries('system', 'Apsamo Backup/system/pre-update-20261215-040958.tar.gz')).toBe('system:pre-update')
    expect(backupSeries('mail', '/var/backups/mailcow/data/mailcow-2026-12-15-03-30-08')).toBe('mail:mailcow')
    expect(backupSeries('mail', 'Apsamo Backup/mail/mailcow-2026-12-15-03-30-08.tar.gz.enc')).toBe('mail:mailcow')
    // Legacy website archives are named by date: one series for the kind.
    expect(backupSeries('website-legacy', 'Apsamo Backup/websites/x/2026-01-01T00-00-00-000Z-a.tar.gz')).toBe('website-legacy')
  })

  it('Bunny keeps the newest 3 of each series (nightly and pre-update separately); the server keeps the newest confirmed one', async () => {
    const dir = process.env.BACKUP_DIR!
    mkdirSync(dir, { recursive: true })
    const nightly = ['20270101', '20270102', '20270103', '20270104', '20270105'].map((d) => join(dir, `apsamo-backup-${d}-030000.tar.gz`))
    const pre = ['20270101-120000', '20270102-120000'].map((t) => join(dir, `pre-update-${t}.tar.gz`))
    for (const p of [...nightly, ...pre]) {
      writeFileSync(p, randomBytes(200))
      expect(await offsiteCli(['--kind', 'system', p])).toBe(0)
    }
    // Uploaded in reverse order: the timestamp in the name decides, not upload time.
    await pruneRemoteObjects()
    const stored = (await db.offsiteObject.findMany({ where: { kind: 'system', status: 'stored' } })).map((o) => o.key.split('/').pop()!)
    const storedNightly = stored.filter((k) => k.startsWith('apsamo-backup-')).sort()
    expect(storedNightly.map((k) => k.slice(14, 22))).toEqual(['20270103', '20270104', '20270105'])
    expect(stored.filter((k) => k.startsWith('pre-update-')).length).toBeGreaterThanOrEqual(2) // pre-update is its own series
    for (const k of storedNightly) expect([...store.keys()].some((x) => x.endsWith('/' + k))).toBe(true)
    expect([...store.keys()].some((x) => x.includes('apsamo-backup-20270101'))).toBe(false)
    // The only mail copy stays.
    expect(await db.offsiteObject.count({ where: { kind: 'mail', status: 'stored' } })).toBeGreaterThanOrEqual(1)

    // Server: newest 1 per series, only copies confirmed in Bunny.
    const unconfirmed = join(dir, 'apsamo-backup-20261130-030000.tar.gz')
    writeFileSync(unconfirmed, randomBytes(50))
    await db.offsiteObject.create({ data: { kind: 'system', localPath: unconfirmed, key: 'Apsamo Backup/system/apsamo-backup-20261130-030000.tar.gz', status: 'failed' } })
    process.env.BACKUP_LOCAL_KEEP = '1'
    try {
      const removed = await applySystemLocalRetention()
      expect(removed).toBeGreaterThanOrEqual(5)
    } finally {
      process.env.BACKUP_LOCAL_KEEP = '2'
    }
    expect(existsSync(nightly[4])).toBe(true)
    for (const p of nightly.slice(0, 4)) expect(existsSync(p)).toBe(false)
    expect(existsSync(pre[1])).toBe(true)
    expect(existsSync(pre[0])).toBe(false)
    expect(existsSync(unconfirmed)).toBe(true) // not in Bunny: never removed
  })
})

// ── BACKUP_ENCRYPTION=off (the owner's choice) ────────────────────────────

describe("BACKUP_ENCRYPTION=off: plain files in Bunny (owner's choice)", () => {
  beforeEach(plainMode)

  /** The website rows' local files are gone: only Bunny has them. */
  async function onlyOffsite(b: Awaited<ReturnType<typeof makeBackup>>) {
    for (const f of readdirSync(b.dir).filter((n) => n.startsWith(b.row.filename))) rmSync(join(b.dir, f))
    await db.websiteBackup.update({ where: { id: b.row.id }, data: { localPresent: false } })
    return (await db.websiteBackup.findUnique({ where: { id: b.row.id } }))!
  }

  async function rejection(p: Promise<unknown>): Promise<string> {
    try {
      await p
    } catch (e) {
      return (e as Error).message
    }
    throw new Error('expected a rejection')
  }

  it('readiness: ready with Bunny alone (no key, even an invalid one); Bunny missing is still not ready', () => {
    expect(offsiteReadiness()).toMatchObject({ ok: true, encrypted: false, key: null })
    process.env.BACKUP_ENCRYPTION_KEY = 'not-a-key'
    expect(offsiteReadiness()).toMatchObject({ ok: true, encrypted: false })
    process.env.BUNNY_STORAGE_ZONE = ''
    expect(offsiteReadiness()).toMatchObject({ ok: false, reason: 'not_configured' })
  })

  it('uploads archive + dumps as plain objects under their natural names; bytes and checksums identical to the source', async () => {
    const { project } = await site()
    const { row, archive, dump } = await makeBackup(project.id)
    const from = log.length
    const r = await uploadWebsiteBackup(row.id)
    expect(r).toMatchObject({ ok: true, status: 'stored' })

    const mainKey = `Apsamo Backup/websites/${project.id}/${row.filename}`
    const dumpKey = `${mainKey}.db-main.sqlite`
    expect(websiteObjectKey(project.id, row.filename)).toBe(mainKey)
    expect(store.get(mainKey)!.equals(archive)).toBe(true)
    expect(store.get(dumpKey)!.equals(dump)).toBe(true)
    expect([...store.keys()].some((k) => k.includes(row.filename) && k.endsWith('.enc'))).toBe(false)
    // Bunny was sent the SHA-256 of the source bytes themselves.
    const puts = log.slice(from).filter((l) => l.method === 'PUT')
    expect(puts.map((p) => p.checksum).sort()).toEqual([sha(archive), sha(dump)].sort())

    const after = await db.websiteBackup.findUnique({ where: { id: row.id } })
    expect(after).toMatchObject({ offsiteStatus: 'stored', offsiteKey: mainKey, offsiteError: null })
    expect(Number(after!.offsiteBytes)).toBe(archive.length + dump.length)
  })

  it('a size mismatch after upload is still caught (verification applies to plain objects)', async () => {
    const { project } = await site()
    const { row } = await makeBackup(project.id)
    const realSet = store.set.bind(store)
    // Bunny "accepts" the upload but stores a truncated object.
    store.set = (k: string, v: Buffer) => realSet(k, k.endsWith(row.filename) ? v.subarray(1) : v)
    try {
      const r = await uploadWebsiteBackup(row.id)
      expect(r.status).toBe('failed')
      expect(r.message).toContain('could not be verified')
    } finally {
      store.set = realSet
    }
    await db.websiteBackup.delete({ where: { id: row.id } })
  })

  it('download and restore read plain objects as they are, with no key', async () => {
    const { user, project } = await site()
    const b = await makeBackup(project.id, { size: 200_000 })
    await uploadWebsiteBackup(b.row.id)
    const row = await onlyOffsite(b)

    const res = await customerBackup.GET(authed(user.token, `/api/hosting/${project.id}/backups/${row.id}`), params({ id: project.id, backupId: row.id }))
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer()).equals(b.archive)).toBe(true)

    const fetched = await materializeOffsiteBackup(row)
    expect(readFileSync(fetched.archivePath).equals(b.archive)).toBe(true)
    expect(readFileSync(join(fetched.dir, `${row.filename}.db-main.sqlite`)).equals(b.dump)).toBe(true)
    await fetched.cleanup()
    expect(existsSync(fetched.dir)).toBe(false)
  })

  it('mixed history (.enc and plain backups of one site): each is read by its recorded key; an encrypted one without the key names BACKUP_ENCRYPTION_KEY', async () => {
    const { user, project } = await site()
    useBunny() // encryption on
    const enc = await makeBackup(project.id, { minutesAgo: 10 })
    expect((await uploadWebsiteBackup(enc.row.id)).ok).toBe(true)
    plainMode() // the owner turns encryption off
    const plain = await makeBackup(project.id, { minutesAgo: 1 })
    expect((await uploadWebsiteBackup(plain.row.id)).ok).toBe(true)
    const encRow = await onlyOffsite(enc)
    const plainRow = await onlyOffsite(plain)
    expect(encRow.offsiteKey!.endsWith(`${enc.row.filename}.enc`)).toBe(true)
    expect(plainRow.offsiteKey!.endsWith(plain.row.filename)).toBe(true)

    // No key: the plain one reads; the encrypted one fails clearly.
    expect((await readAll(await openOffsiteArchive(plainRow))).equals(plain.archive)).toBe(true)
    expect(await rejection(openOffsiteArchive(encRow).then(readAll))).toContain('BACKUP_ENCRYPTION_KEY')
    expect(await rejection(materializeOffsiteBackup(encRow))).toContain('BACKUP_ENCRYPTION_KEY')
    expect(readdirSync(join(process.env.STORAGE_ROOT!, 'offsite-restore')).filter((d) => d.startsWith(project.id))).toEqual([]) // cleaned up

    // Key present (encryption still off for new uploads): both read.
    process.env.BACKUP_ENCRYPTION_KEY = ENC_KEY_HEX
    expect((await readAll(await openOffsiteArchive(encRow))).equals(enc.archive)).toBe(true)
    const res = await customerBackup.GET(authed(user.token, `/api/hosting/${project.id}/backups/${encRow.id}`), params({ id: project.id, backupId: encRow.id }))
    expect(Buffer.from(await res.arrayBuffer()).equals(enc.archive)).toBe(true)
    for (const [row, src] of [[encRow, enc], [plainRow, plain]] as const) {
      const f = await materializeOffsiteBackup(row)
      expect(readFileSync(f.archivePath).equals(src.archive)).toBe(true)
      expect(readFileSync(join(f.dir, `${row.filename}.db-main.sqlite`)).equals(src.dump)).toBe(true)
      await f.cleanup()
    }
  })

  it('both forms of one backup (mode changed mid-way): restore uses the recorded form, never overwrites the archive, and delete removes both', async () => {
    const { project } = await site()
    useBunny()
    const b = await makeBackup(project.id)
    await uploadWebsiteBackup(b.row.id)
    const row = await onlyOffsite(b)
    const base = `Apsamo Backup/websites/${project.id}/${b.row.filename}`
    // Leftovers of the other (plain) form.
    store.set(base, randomBytes(50))
    store.set(`${base}.db-main.sqlite`, randomBytes(40))

    const f = await materializeOffsiteBackup(row)
    expect(readFileSync(f.archivePath).equals(b.archive)).toBe(true)
    expect(readFileSync(join(f.dir, `${b.row.filename}.db-main.sqlite`)).equals(b.dump)).toBe(true)
    await f.cleanup()

    plainMode()
    expect((await deleteBackup(project.id, row.id)).ok).toBe(true)
    expect([...store.keys()].filter((k) => k.startsWith(base))).toEqual([])
  })

  it('encryption on without a key still refuses to upload, but plain objects already stored stay readable', async () => {
    const { project } = await site()
    const stored = await makeBackup(project.id, { minutesAgo: 5 })
    await uploadWebsiteBackup(stored.row.id)
    const row = await onlyOffsite(stored)

    useBunny()
    process.env.BACKUP_ENCRYPTION_KEY = ''
    const fresh = await makeBackup(project.id)
    const puts = log.filter((l) => l.method === 'PUT').length
    const r = await uploadWebsiteBackup(fresh.row.id)
    expect(r.status).toBe('skipped')
    expect(r.message).toContain('BACKUP_ENCRYPTION_KEY')
    expect(log.filter((l) => l.method === 'PUT').length).toBe(puts)
    expect((await readAll(await openOffsiteArchive(row))).equals(stored.archive)).toBe(true)
  })

  it('CLI: system and mail upload as plain files without a key; idempotent across a mode change; a failed .enc attempt is superseded', async () => {
    const sysDir = mkdtempSync(join(tmpdir(), 'apsamo-off-sys-'))
    const mailDir = mkdtempSync(join(tmpdir(), 'apsamo-off-mail-'))
    const saved = [process.env.BACKUP_DIR, process.env.MAILCOW_BACKUP_DIR]
    process.env.BACKUP_DIR = sysDir
    process.env.MAILCOW_BACKUP_DIR = mailDir
    try {
      const file = join(sysDir, 'apsamo-backup-20261210-030000.tar.gz')
      const content = randomBytes(4000)
      writeFileSync(file, content)
      expect(await offsiteCli(['--kind', 'system', file])).toBe(0)
      const remote = 'Apsamo Backup/system/apsamo-backup-20261210-030000.tar.gz'
      expect(store.get(remote)!.equals(content)).toBe(true)
      expect(store.has(`${remote}.enc`)).toBe(false)
      const row = await db.offsiteObject.findUnique({ where: { key: remote } })
      expect(row).toMatchObject({ kind: 'system', status: 'stored' })
      expect(Number(row!.bytes)).toBe(content.length)
      expect(Number(row!.sourceBytes)).toBe(content.length)

      const folder = join(mailDir, 'mailcow-2026-12-10-03-30-00')
      mkdirSync(folder)
      writeFileSync(join(folder, 'backup_vmail.tar.zst'), randomBytes(1500))
      expect(await offsiteCli(['--kind', 'mail', folder])).toBe(0)
      const mail = store.get('Apsamo Backup/mail/mailcow-2026-12-10-03-30-00.tar.gz')!
      expect(mail.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true) // a plain gzip, openable as is

      // Stored encrypted before the switch: not uploaded again in plain form.
      const old = join(sysDir, 'apsamo-backup-20261209-030000.tar.gz')
      writeFileSync(old, randomBytes(900))
      useBunny()
      expect((await uploadLocalPath('system', old)).ok).toBe(true)
      plainMode()
      const puts = log.filter((l) => l.method === 'PUT').length
      const again = await uploadLocalPath('system', old)
      expect(again).toMatchObject({ ok: true, skipped: true, key: 'Apsamo Backup/system/apsamo-backup-20261209-030000.tar.gz.enc' })
      expect(log.filter((l) => l.method === 'PUT').length).toBe(puts)

      // Failed while encryption was on with no key → after the switch, stored plain; the .enc row is no longer retried.
      const late = join(sysDir, 'apsamo-backup-20261211-030000.tar.gz')
      writeFileSync(late, randomBytes(700))
      useBunny()
      process.env.BACKUP_ENCRYPTION_KEY = ''
      expect(await offsiteCli(['--kind', 'system', late])).toBe(3)
      const failedKey = 'Apsamo Backup/system/apsamo-backup-20261211-030000.tar.gz.enc'
      expect((await db.offsiteObject.findUnique({ where: { key: failedKey } }))!.status).toBe('failed')
      plainMode()
      expect(await offsiteCli(['--kind', 'system', late])).toBe(0)
      expect((await db.offsiteObject.findUnique({ where: { key: failedKey } }))!.status).toBe('delete_pending')
      expect((await db.offsiteObject.findUnique({ where: { key: failedKey.slice(0, -4) } }))!.status).toBe('stored')
    } finally {
      process.env.BACKUP_DIR = saved[0]
      process.env.MAILCOW_BACKUP_DIR = saved[1]
    }
  })

  it('CLI exit 3 only when Bunny is not configured, or encryption is on without a key', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'apsamo-off-x-')), 'apsamo-backup-20261212-030000.tar.gz')
    writeFileSync(file, randomBytes(100))
    // Off and Bunny configured, no key: not 3.
    expect(await offsiteCli(['--sweep'])).not.toBe(3)
    // Off, Bunny missing: 3.
    process.env.BUNNY_STORAGE_ZONE = ''
    expect(await offsiteCli(['--kind', 'system', file])).toBe(3)
    // On without a key: 3.
    useBunny()
    process.env.BACKUP_ENCRYPTION_KEY = ''
    expect(await offsiteCli(['--kind', 'system', file])).toBe(3)
    expect(await offsiteCli(['--backfill'])).toBe(3)
  })

  it('--decrypt copies a plain file as-is and decrypts an encrypted one (exit 3 without its key)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsamo-off-dec-'))
    const plain = randomBytes(3000)
    writeFileSync(join(dir, 'a.tar.gz'), plain)
    expect(await offsiteCli(['--decrypt', join(dir, 'a.tar.gz'), join(dir, 'a.out')])).toBe(0)
    expect(readFileSync(join(dir, 'a.out')).equals(plain)).toBe(true)

    writeFileSync(join(dir, 'b.tar.gz.enc'), await encryptBuffer(key, plain))
    expect(await offsiteCli(['--decrypt', join(dir, 'b.tar.gz.enc'), join(dir, 'b.out')])).toBe(3)
    process.env.BACKUP_ENCRYPTION_KEY = ENC_KEY_HEX
    expect(await offsiteCli(['--decrypt', join(dir, 'b.tar.gz.enc'), join(dir, 'b.out')])).toBe(0)
    expect(readFileSync(join(dir, 'b.out')).equals(plain)).toBe(true)
  })

  it('dashboard, platform status and the console: "not encrypted" is information, never a key alert; on without a key still alerts', async () => {
    // Earlier tests leave failures behind on purpose; this test is about the key.
    await db.websiteBackup.updateMany({ where: { offsiteStatus: 'failed' }, data: { offsiteStatus: null } })
    await db.offsiteObject.updateMany({ where: { status: 'failed' }, data: { status: 'deleted' } })

    const h = await offsiteHealth()
    expect(h).toMatchObject({ configured: true, ready: true, encryption: 'off', keyProblem: null, problem: null })
    const dash = await buildOperatorDashboard({ backupDir: process.env.BACKUP_DIR! })
    expect(dash.alerts.find((a) => a.key === 'offsite_uploads')).toBeUndefined()
    const status = (await integrationStatuses()).find((s) => s.key === 'bunny_storage')!
    expect(status.state).toBe('configured')
    expect(status.detail).toContain("Not encrypted (owner's choice)")
    const o = await offsiteOverview()
    expect(o).toMatchObject({ ready: true, encryption: 'off', problem: null })
    expect(o.alerts.keyProblem).toBeNull()

    // Encryption on, key missing: today's alert.
    useBunny()
    process.env.BACKUP_ENCRYPTION_KEY = ''
    const h2 = await offsiteHealth()
    expect(h2.encryption).toBe('on')
    expect(h2.keyProblem).toContain('BACKUP_ENCRYPTION_KEY')
    const alert = (await buildOperatorDashboard({ backupDir: process.env.BACKUP_DIR! })).alerts.find((a) => a.key === 'offsite_uploads')!
    expect(alert.severity).toBe('critical')
    expect(alert.items.some((i) => i.id === 'bunny-key')).toBe(true)
    expect((await integrationStatuses()).find((s) => s.key === 'bunny_storage')!.state).toBe('unhealthy')
  })
})

// ── Console endpoints ─────────────────────────────────────────────────────

describe('console: Bunny overview, restore, bulk, sort, background backups', () => {
  let superAdmin: Awaited<ReturnType<typeof makeUser>>
  let admin: Awaited<ReturnType<typeof makeUser>>
  let customer: Awaited<ReturnType<typeof makeUser>>
  let apiKey: string

  beforeAll(async () => {
    superAdmin = await makeUser('off-sa', 'super_admin')
    admin = await makeUser('off-admin', 'admin')
    customer = await makeUser('off-cust')
    apiKey = `dh_${uid('offkey').replace(/-/g, '')}${'d'.repeat(20)}`
    await db.apiKey.create({ data: { userId: superAdmin.id, name: 'ci', key: hashApiKey(apiKey), prefix: apiKey.slice(0, 8) } })
  })

  it('GET /api/admin/backups/bunny: 403 for customers and API keys; admins see totals and no secret', async () => {
    const call = (token: string | null, headers: Record<string, string> = {}) => bunnyRoute.GET(authed(token, '/api/admin/backups/bunny', { headers }))
    expect((await call(customer.token)).status).toBe(403)
    expect((await call(null, { 'x-api-key': apiKey })).status).toBe(403)
    expect((await call(apiKey)).status).toBe(403)
    const res = await call(admin.token)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(ACCESS_KEY)
    expect(text).not.toContain(ENC_KEY_HEX)
    const d = JSON.parse(text)
    expect(d.configured).toBe(true)
    expect(d.zone).toBe(ZONE)
    expect(d.totals.system.stored).toBeGreaterThan(0)
    expect(d.system.some((s: { status: string }) => s.status === 'stored')).toBe(true)
  })

  it('POST retry: customers 403; an admin retries a failed website upload', async () => {
    const { project } = await site()
    const { row } = await makeBackup(project.id)
    faults.alwaysFailPut = true
    await uploadWebsiteBackup(row.id)
    faults.alwaysFailPut = false
    const post = (token: string | null, body: unknown) => bunnyRoute.POST(authed(token, '/api/admin/backups/bunny', { method: 'POST', body: JSON.stringify(body) }))
    expect((await post(customer.token, { kind: 'website', id: row.id })).status).toBe(403)
    expect((await post(admin.token, { kind: 'nope', id: row.id })).status).toBe(400)
    const res = await post(admin.token, { kind: 'website', id: row.id })
    expect(res.status).toBe(200)
    expect((await db.websiteBackup.findUnique({ where: { id: row.id } }))!.offsiteStatus).toBe('stored')
    expect(await db.auditLog.findFirst({ where: { action: 'admin.backup.offsite_retry', resourceId: row.id } })).toBeTruthy()
  })

  it('restore from the console: super admin only, reason and typed name required, audited, owner notified', async () => {
    const owner = await makeUser('off-rest')
    // No server: the demo restore path (nothing touches the disk).
    const p = await makeProject(owner.id, { deployPath: '/opt/deployhub/projects/demo-restore' })
    const b = await db.websiteBackup.create({ data: { projectId: p.id, filename: `${uid('d')}.tar.gz`, sizeBytes: 5000, status: 'completed' } })
    const call = (token: string | null, body: unknown) =>
      restoreRoute.POST(authed(token, `/api/admin/websites/${p.id}/backups/${b.id}`, { method: 'POST', body: JSON.stringify(body) }), params({ id: p.id, backupId: b.id }))

    expect((await call(customer.token, { action: 'restore', reason: 'x'.repeat(5), confirm: p.name })).status).toBe(403)
    expect((await call(admin.token, { action: 'restore', reason: 'Ticket 9', confirm: p.name })).status).toBe(403)
    expect((await call(null, { action: 'restore' })).status).toBe(403)
    const noReason = await call(superAdmin.token, { action: 'restore', reason: '', confirm: p.name })
    expect(noReason.status).toBe(400)
    const wrongName = await call(superAdmin.token, { action: 'restore', reason: 'Ticket 9', confirm: 'something else' })
    expect(wrongName.status).toBe(400)
    expect((await wrongName.json()).code).toBe('confirmation_required')

    const ok = await call(superAdmin.token, { action: 'restore', reason: 'Ticket 9: customer broke the site', confirm: p.name })
    expect(ok.status).toBe(200)
    const audit = await db.auditLog.findFirst({ where: { action: 'admin.website.restore', resourceId: p.id } })
    expect(audit?.userId).toBe(superAdmin.id)
    expect(JSON.parse(audit!.metadata!)).toMatchObject({ reason: 'Ticket 9: customer broke the site', backupId: b.id, owner: owner.id })
    const note = await db.notification.findFirst({ where: { userId: owner.id, title: { contains: 'restored' } } })
    expect(note?.message).toContain('Ticket 9')
  })

  it('bulk actions: auth, validation, per-site results and per-site audit, rate limit', async () => {
    const o1 = await makeUser('off-b1')
    const o2 = await makeUser('off-b2')
    const s1 = await makeProject(o1.id)
    const s2 = await makeProject(o2.id)
    const call = (token: string | null, body: unknown, headers: Record<string, string> = {}) =>
      bulkRoute.POST(authed(token, '/api/admin/websites/bulk', { method: 'POST', body: JSON.stringify(body), headers }))

    expect((await call(customer.token, { ids: [s1.id], action: 'backup', reason: 'Monthly' })).status).toBe(403)
    expect((await call(null, { ids: [s1.id], action: 'backup', reason: 'Monthly' }, { 'x-api-key': apiKey })).status).toBe(403)
    expect((await call(admin.token, { ids: [s1.id], action: 'delete', reason: 'Monthly' })).status).toBe(400)
    expect((await call(admin.token, { ids: [s1.id], action: 'backup', reason: '' })).status).toBe(400)
    expect((await call(admin.token, { ids: Array.from({ length: 51 }, (_, i) => `x${i}`), action: 'backup', reason: 'Monthly' })).status).toBe(400)

    const res = await call(admin.token, { ids: [s1.id, s2.id, 'does-not-exist'], action: 'backup', reason: 'Before maintenance window' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.summary).toEqual({ ok: 2, failed: 1 })
    expect(body.results.find((r: { id: string }) => r.id === 'does-not-exist')).toMatchObject({ success: false, status: 404 })
    for (const s of [s1, s2]) {
      const a = await db.auditLog.findFirst({ where: { action: 'admin.website.backup', resourceId: s.id } })
      expect(JSON.parse(a!.metadata!).reason).toBe('Before maintenance window')
      expect(await db.websiteBackup.count({ where: { projectId: s.id } })).toBe(1)
    }
    expect(await db.auditLog.findFirst({ where: { action: 'admin.website.bulk.backup', userId: admin.id } })).toBeTruthy()
    // Let the background backups settle (they fail: nothing deployed).
    const rows = await db.websiteBackup.findMany({ where: { projectId: { in: [s1.id, s2.id] } } })
    await Promise.all(rows.map((r) => backupJobPromise(r.id)))

    // Rate limit: 5 bulk requests per 10 minutes per operator (one used above).
    let last = 200
    for (let i = 0; i < 5; i++) last = (await call(admin.token, { ids: [s1.id], action: 'restart', reason: 'loop test' })).status
    expect(last).toBe(429)
  })

  it('customer list sorts by MRR and by last sign-in on the server', async () => {
    const tag = uid('sortq')
    const mk = async (name: string, price: number | null, signedInDaysAgo: number | null) => {
      const u = await db.user.create({ data: { email: `${tag}-${name}@example.test`, name, password: 'x' } })
      if (price !== null) {
        const plan = await makePlan({ price, currency: 'USD', billingCycle: 'monthly' })
        await db.subscription.create({ data: { userId: u.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY) } })
      }
      if (signedInDaysAgo !== null) {
        await db.session.create({ data: { userId: u.id, createdAt: new Date(Date.now() - signedInDaysAgo * DAY), expiresAt: new Date(Date.now() + DAY) } })
      }
      return u
    }
    await mk('low', 5, 1)
    await mk('high', 50, 30)
    await mk('none', null, null)
    await mk('mid', 20, 5)

    const list = async (sort: string) => {
      const res = await customersRoute.GET(authed(admin.token, `/api/admin/customers?q=${tag}&sort=${sort}&pageSize=10`))
      expect(res.status).toBe(200)
      return (await res.json()).customers.map((c: { name: string }) => c.name)
    }
    expect(await list('mrr_desc')).toEqual(['high', 'mid', 'low', 'none'])
    expect(await list('mrr_asc')).toEqual(['none', 'low', 'mid', 'high'])
    expect(await list('signin_desc')).toEqual(['low', 'mid', 'high', 'none'])
    expect(await list('signin_asc')).toEqual(['high', 'mid', 'low', 'none']) // never signed in: last either way

    // Paging applies after the server-side ranking.
    const page2 = await (await customersRoute.GET(authed(admin.token, `/api/admin/customers?q=${tag}&sort=mrr_desc&pageSize=2&page=2`))).json()
    expect(page2.customers.map((c: { name: string }) => c.name)).toEqual(['low', 'none'])
    expect(page2.total).toBe(4)
  })

  it('a customer backup runs in the background: 202 with a running row, then its result', async () => {
    const owner = await makeUser('off-bg')
    const p = await makeProject(owner.id) // not deployed: the background run fails cleanly
    // Hold the background run until the "still running" checks are done:
    // an undeployed site fails almost at once, and on a slow CI runner the
    // job finished before the test could see it running (flaky).
    const realCreate = vpsBackups.createBackup
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const held = spyOn(vpsBackups, 'createBackup').mockImplementation(
      (async (...args: Parameters<typeof realCreate>) => { await gate; return realCreate(...args) }) as typeof realCreate
    )
    const res = await customerBackups.POST(authed(owner.token, `/api/hosting/${p.id}/backups`, { method: 'POST', body: '{}' }), params({ id: p.id }))
    expect(res.status).toBe(202)
    const { backup } = await res.json()
    expect(backup.status).toBe('running')
    const running = await (await customerBackups.GET(authed(owner.token, `/api/hosting/${p.id}/backups`), params({ id: p.id }))).json()
    expect(running.backups.find((b: { id: string }) => b.id === backup.id)?.status).toBe('running')
    expect(running.running).toBe(true)
    // A second start while one runs: 409.
    expect((await customerBackups.POST(authed(owner.token, `/api/hosting/${p.id}/backups`, { method: 'POST', body: '{}' }), params({ id: p.id }))).status).toBe(409)

    release()
    try {
      await backupJobPromise(backup.id)
    } finally {
      held.mockRestore()
    }
    const done = await db.websiteBackup.findUnique({ where: { id: backup.id } })
    expect(done!.status).toBe('failed')
    expect(done!.note).toContain('not been deployed')
    // Another customer cannot start one on this site.
    const other = await makeUser('off-bg2')
    expect([403, 404]).toContain((await customerBackups.POST(authed(other.token, `/api/hosting/${p.id}/backups`, { method: 'POST', body: '{}' }), params({ id: p.id }))).status)
  })
})
