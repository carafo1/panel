/**
 * Off-site copies of every backup, in Bunny Storage, encrypted unless the
 * owner turned encryption off (BACKUP_ENCRYPTION=off).
 *
 *   <prefix>/websites/<projectId>/<archive>.tar.gz.enc         customer website backups
 *   <prefix>/websites/<projectId>/<archive>.tar.gz.db-x.*.enc  their database dumps
 *   <prefix>/websites/_deleted/<projectId>-<archive>.enc       last backup of a deleted site
 *   <prefix>/system/apsamo-backup-<ts>.tar.gz.enc               panel system backups (deploy/scripts/backup.sh)
 *   <prefix>/system/pre-update-<ts>.tar.gz.enc                  pre-update snapshots (update.sh)
 *   <prefix>/mail/mailcow-<date>.tar.gz.enc                     mailcow backups (tarred directory)
 *
 * BACKUP_ENCRYPTION=on (default): every object is APSENC1 (lib/backup-crypto)
 * under BACKUP_ENCRYPTION_KEY, named <file>.enc; without a valid key nothing
 * is uploaded (never in the clear), nothing local is pruned, and the console
 * says why (offsiteReadiness()).
 * BACKUP_ENCRYPTION=off (the owner's explicit choice): objects are the plain
 * bytes under their natural name (no .enc) — readable by anyone with the
 * storage zone password; no key is needed. SHA-256 and size are verified
 * either way.
 * Readers never assume the current mode: the key recorded in the DB is used
 * for download / delete, and each object is decrypted only when it is
 * encrypted (magic header or .enc name), so mixed history works.
 *
 * Website backups (WebsiteBackup.offsite*):
 *   null → pending (queued after the backup completed) → uploading → stored | failed
 *   An upload is "stored" only after Bunny accepted it with a matching SHA-256
 *   checksum AND the object is listed with the expected size. Failed uploads are
 *   retried by runOffsiteSweep() with exponential backoff (5 min … 6 h).
 *   Local retention: once stored, only the newest BACKUP_LOCAL_KEEP (default 2)
 *   archives of a site stay on disk; older ones are removed locally
 *   (localPresent=false) and download / restore fetch them from Bunny. A local
 *   archive whose off-site copy is not confirmed is never removed.
 *   Deleting a backup (customer, retention, site deletion) deletes its objects;
 *   a remote delete that fails is recorded and retried by the sweep.
 *
 * System, mail and legacy objects (OffsiteObject): uploaded by
 * scripts/offsite-upload.ts (backup.sh hook, the mailcow script hook, --backfill),
 * retried by the sweep while the local file exists. Retention:
 *   - system and mail: Bunny keeps the newest OFFSITE_KEEP_COUNT (default 3)
 *     of each series (nightly panel backups, pre-update snapshots, mail), and
 *     the server keeps only the newest BACKUP_LOCAL_KEEP of each series whose
 *     Bunny copy is confirmed; an unconfirmed local copy is never removed.
 *   - website-legacy: deleted from Bunny after OFFSITE_KEEP_DAYS (default 30).
 *   The newest stored object of each series is never deleted.
 *
 * Only servers whose backups live on the panel host (sshHost localhost) are
 * copied; backups on a remote VPS stay offsiteStatus null (see final report).
 */
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { db } from '@/lib/db'
import {
  offsiteConfig,
  offsiteKey,
  uploadObject,
  downloadObject,
  deleteObject,
  listObjects,
  statObject,
  hashStream,
  type OffsiteConfig,
} from '@/lib/offsite-storage'
import { backupEncryptionKey, backupEncryptionMode, createAutoDecryptStream, createEncryptStream, encryptedSize } from '@/lib/backup-crypto'
import { isLocalHost } from '@/lib/vps/local-exec'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export const OFFSITE_STATUSES = ['pending', 'uploading', 'stored', 'failed'] as const
export type OffsiteState = (typeof OFFSITE_STATUSES)[number]

/** An upload still 'uploading' after this long was interrupted (restart). */
export const STALE_UPLOAD_MS = 2 * HOUR
/** A website backup still 'running' after this long was interrupted. */
export const STALE_BACKUP_RUN_MS = 3 * HOUR
const MAX_BACKOFF_MS = 6 * HOUR

const envInt = (k: string, def: number, min: number, max: number) => {
  const n = Number(process.env[k])
  return Number.isFinite(n) && process.env[k] !== '' && n >= min && n <= max ? Math.floor(n) : def
}
export const localKeep = () => envInt('BACKUP_LOCAL_KEEP', 2, 1, 1000)
export const offsiteKeepDays = () => envInt('OFFSITE_KEEP_DAYS', 30, 1, 3650)
/** How many system / mail backups of each series Bunny keeps. */
export const offsiteKeepCount = () => envInt('OFFSITE_KEEP_COUNT', 3, 1, 1000)

/**
 * The series a system / mail backup belongs to, from its file name without the
 * timestamp: "apsamo-backup-20261215-030001.tar.gz" → "apsamo-backup",
 * "pre-update-…" → "pre-update", "mailcow-2026-12-15-03-30-08" → "mailcow".
 */
export function backupSeries(kind: string, nameOrKey: string): string {
  // Legacy website archives are named by date: one series per kind.
  if (kind !== 'system' && kind !== 'mail') return kind
  const base = path.posix.basename(nameOrKey.replace(/\\/g, '/'))
  const stem = base.replace(/[-_.]?\d.*$/, '') || base
  return `${kind}:${stem}`
}
/** Newest first by the timestamp in the name (zero-padded, so a string sort works), then by upload time. */
function newestFirst<T extends { key: string; createdAt: Date }>(a: T, b: T): number {
  const an = path.posix.basename(a.key), bn = path.posix.basename(b.key)
  if (an !== bn) return an < bn ? 1 : -1
  return b.createdAt.getTime() - a.createdAt.getTime()
}
export const systemBackupDir = () => process.env.BACKUP_DIR || '/opt/apsamo/backups'
export const mailBackupDir = () => process.env.MAILCOW_BACKUP_DIR || '/var/backups/mailcow/data'
const storageRoot = () => process.env.STORAGE_ROOT || path.join(process.cwd(), 'storage')
const websiteBackupDir = (projectId: string) => path.join(storageRoot(), 'backups', projectId)

/** Retry delay after `attempts` failures: 5 min, 10, 20, … capped at 6 h. */
export function offsiteBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 5 * MINUTE * 2 ** Math.max(0, attempts - 1))
}

// ── Readiness ──────────────────────────────────────────────────────────

/** How uploads are written: encrypted (key set) or plain (BACKUP_ENCRYPTION=off). */
export type UploadMode = { cfg: OffsiteConfig; encrypted: true; key: Buffer } | { cfg: OffsiteConfig; encrypted: false; key: null }

export type Readiness =
  | ({ ok: true } & UploadMode)
  | { ok: false; reason: 'not_configured' | 'key_missing' | 'key_invalid'; message: string }

export const NOT_ENCRYPTED_LABEL = "Not encrypted (owner's choice)"

/**
 * Can we upload right now? Never throws; never includes a secret.
 * BACKUP_ENCRYPTION=off → ready as soon as Bunny is configured (no key check).
 */
export function offsiteReadiness(): Readiness {
  const cfg = offsiteConfig()
  if (!cfg) {
    return { ok: false, reason: 'not_configured', message: 'Off-site storage is not configured (BUNNY_STORAGE_ZONE and BUNNY_STORAGE_KEY).' }
  }
  if (backupEncryptionMode() === 'off') return { ok: true, cfg, encrypted: false, key: null }
  let key: Buffer | null
  try {
    key = backupEncryptionKey()
  } catch {
    return { ok: false, reason: 'key_invalid', message: 'BACKUP_ENCRYPTION_KEY is invalid (needs 32 bytes: 64 hex characters or base64). Nothing is uploaded.' }
  }
  if (!key) {
    return { ok: false, reason: 'key_missing', message: 'BACKUP_ENCRYPTION_KEY is not set: backups are not uploaded off-site (they are never uploaded unencrypted).' }
  }
  return { ok: true, cfg, encrypted: true, key }
}

function short(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.replace(/\s+/g, ' ').slice(0, 500)
}

/** Object name for a local file: `<file>.enc` when encrypted, else the file's own name. */
export const objectName = (file: string, encrypted: boolean) => (encrypted ? `${file}.enc` : file)
/** The local file name an object stands for (the ".enc" suffix dropped). */
export const plainNameOf = (name: string) => (name.endsWith('.enc') ? name.slice(0, -4) : name)
/** Is the object at this key stored encrypted (by its recorded name)? */
export const isEncryptedKey = (key: string) => key.endsWith('.enc')
/** The same object in the other form (`x` ↔ `x.enc`): history from before a mode change. */
const otherForm = (key: string) => (isEncryptedKey(key) ? key.slice(0, -4) : `${key}.enc`)

// ── Upload one file (encrypted or plain) ───────────────────────────────

/**
 * Upload `localPath` to `key`, encrypted when the mode says so. Two passes
 * over the file — the first computes the SHA-256 Bunny checks, the second
 * streams the upload (encrypted with the same nonce prefix) — so nothing is
 * staged on disk. Verified by listing the object afterwards.
 */
export async function uploadBackupFile(localPath: string, key: string, mode: UploadMode): Promise<{ bytes: number; sourceBytes: number }> {
  const st = await fs.stat(localPath)
  if (!st.isFile()) throw new Error(`Not a regular file: ${path.basename(localPath)}`)
  let body: () => Readable
  let expected: number
  if (mode.encrypted) {
    const prefix = randomBytes(7)
    body = () => createReadStream(localPath).pipe(createEncryptStream(mode.key, { noncePrefix: prefix }))
    expected = encryptedSize(st.size)
  } else {
    body = () => createReadStream(localPath)
    expected = st.size
  }
  const { sha256, size } = await hashStream(body())
  if (size !== expected) {
    throw new Error(`${path.basename(localPath)} changed while it was being read; will retry.`)
  }
  await uploadObject({ key, body, size, sha256 }, mode.cfg)
  const listed = await statObject(key, mode.cfg)
  if (!listed || listed.bytes !== size) {
    throw new Error(`Upload of ${path.basename(localPath)} could not be verified (listed ${listed ? listed.bytes : 'nothing'}, expected ${size} bytes).`)
  }
  return { bytes: size, sourceBytes: st.size }
}

/**
 * The key used to read encrypted objects, resolved only when one is met.
 * Missing → null (the reader then fails naming BACKUP_ENCRYPTION_KEY);
 * invalid → throws a BackupKeyError naming it.
 */
const readerKey = () => backupEncryptionKey()

/** A download stream of `key`, decrypted when the object is encrypted, passed through when plain. */
export async function openOffsiteObject(key: string, cfg: OffsiteConfig): Promise<Readable> {
  const { stream } = await downloadObject(key, cfg)
  const dec = createAutoDecryptStream(readerKey, { encrypted: isEncryptedKey(key) })
  stream.on('error', (e) => dec.destroy(e))
  dec.on('error', () => stream.destroy())
  return stream.pipe(dec)
}

/** Download `key` to `dest` (created 0600), decrypting only if it is encrypted. */
export async function downloadDecryptedFile(key: string, dest: string, cfg: OffsiteConfig): Promise<number> {
  const { stream } = await downloadObject(key, cfg)
  await pipeline(stream, createAutoDecryptStream(readerKey, { encrypted: isEncryptedKey(key) }), createWriteStream(dest, { mode: 0o600 }))
  return (await fs.stat(dest)).size
}

/** Bunny settings for reading (download / restore): no key needed up front. */
function readConfig(): OffsiteConfig {
  const cfg = offsiteConfig()
  if (!cfg) throw new Error('Off-site storage is not configured (BUNNY_STORAGE_ZONE and BUNNY_STORAGE_KEY).')
  return cfg
}

// ── Website backups ────────────────────────────────────────────────────

const websiteFolder = (projectId: string) => offsiteKey('websites', projectId)
/** Where a NEW upload of this file goes (current mode unless given). Readers use the recorded key. */
export const websiteObjectKey = (projectId: string, file: string, encrypted = backupEncryptionMode() === 'on') =>
  offsiteKey('websites', projectId, objectName(file, encrypted))

/** The archive plus its sibling database dumps (`<archive>.db-<name>.*`) on disk. */
export async function localBackupFiles(projectId: string, filename: string): Promise<string[]> {
  const dir = websiteBackupDir(projectId)
  let names: string[] = []
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  return names.filter((n) => n === filename || n.startsWith(`${filename}.`)).sort((a, b) => (a === filename ? -1 : b === filename ? 1 : a.localeCompare(b)))
}

const UPLOADABLE = { status: { in: ['completed', 'partial'] }, sizeBytes: { gt: 0 }, localPresent: true }
const UNSTORED_OR = [{ offsiteStatus: null }, { offsiteStatus: { in: ['pending', 'failed'] } }]

/**
 * Called by createBackup once a backup row is final. Queues the off-site copy
 * and (outside tests) starts it in the background. Never throws.
 */
export async function queueWebsiteOffsite(backupId: string): Promise<void> {
  try {
    if (!offsiteConfig()) return // not set up: stays null, the console says so
    await db.websiteBackup.updateMany({
      where: { id: backupId, ...UPLOADABLE, OR: UNSTORED_OR },
      data: { offsiteStatus: 'pending', offsiteNextAt: null },
    })
    if (process.env.NODE_ENV === 'test') return // tests drive uploads explicitly
    void uploadWebsiteBackup(backupId).catch((err) => console.error(`[offsite] background upload of ${backupId} failed:`, short(err)))
  } catch (err) {
    console.error('[offsite] could not queue backup', backupId, short(err))
  }
}

export interface WebsiteUploadResult {
  ok: boolean
  status: OffsiteState | 'skipped'
  message: string
  bytes?: number
}

/**
 * Upload one website backup (archive + dumps). Claims the row atomically, so
 * a sweep and a background kick-off never upload the same backup twice.
 */
export async function uploadWebsiteBackup(backupId: string, opts: { force?: boolean } = {}): Promise<WebsiteUploadResult> {
  const ready = offsiteReadiness()
  if (!ready.ok) return { ok: false, status: 'skipped', message: ready.message }

  const now = new Date()
  const claimed = await db.websiteBackup.updateMany({
    where: {
      id: backupId,
      ...UPLOADABLE,
      OR: UNSTORED_OR,
      ...(opts.force ? {} : { AND: [{ OR: [{ offsiteNextAt: null }, { offsiteNextAt: { lte: now } }] }] }),
    },
    data: { offsiteStatus: 'uploading', offsiteAttemptAt: now },
  })
  if (claimed.count !== 1) return { ok: false, status: 'skipped', message: 'Not eligible (already stored, running, or waiting for its retry time).' }

  const row = await db.websiteBackup.findUnique({
    where: { id: backupId },
    select: { id: true, projectId: true, filename: true, offsiteAttempts: true, project: { select: { server: { select: { sshHost: true } } } } },
  })
  if (!row) return { ok: false, status: 'skipped', message: 'Backup not found' }

  try {
    if (!isLocalHost(row.project.server?.sshHost)) {
      // Not on the panel host: nothing we can read. Back to "not queued".
      await db.websiteBackup.update({ where: { id: row.id }, data: { offsiteStatus: null, offsiteAttemptAt: null } })
      return { ok: false, status: 'skipped', message: 'This backup is on a remote server; only panel-host backups are copied off-site.' }
    }
    const files = await localBackupFiles(row.projectId, row.filename)
    if (!files.includes(row.filename)) {
      // Lost before it was copied: record it once and stop retrying (localPresent=false).
      await db.websiteBackup.update({
        where: { id: row.id },
        data: { offsiteStatus: 'failed', offsiteError: 'The local archive is missing, so it cannot be copied off-site.', localPresent: false, offsiteNextAt: null },
      })
      return { ok: false, status: 'failed', message: 'The local archive is missing, so it cannot be copied off-site.' }
    }

    let bytes = 0
    for (const f of files) {
      const r = await uploadBackupFile(path.join(websiteBackupDir(row.projectId), f), websiteObjectKey(row.projectId, f, ready.encrypted), ready)
      bytes += r.bytes
    }
    await db.websiteBackup.update({
      where: { id: row.id },
      data: {
        offsiteStatus: 'stored',
        offsiteKey: websiteObjectKey(row.projectId, row.filename, ready.encrypted),
        offsiteAt: new Date(),
        offsiteBytes: BigInt(bytes),
        offsiteError: null,
        offsiteNextAt: null,
      },
    })
    await applyLocalRetention(row.projectId).catch((err) => console.error('[offsite] local retention failed:', short(err)))
    return { ok: true, status: 'stored', message: 'Stored off-site.', bytes }
  } catch (err) {
    const attempts = row.offsiteAttempts + 1
    const message = short(err)
    console.error(`[offsite] upload of backup ${row.id} (project ${row.projectId}) failed (attempt ${attempts}): ${message}`)
    await db.websiteBackup.update({
      where: { id: row.id },
      data: {
        offsiteStatus: 'failed',
        offsiteError: message,
        offsiteAttempts: attempts,
        offsiteNextAt: new Date(Date.now() + offsiteBackoffMs(attempts)),
      },
    })
    return { ok: false, status: 'failed', message }
  }
}

/**
 * Keep only the newest BACKUP_LOCAL_KEEP usable archives of a site on disk.
 * Older ones are removed locally ONLY when their off-site copy is confirmed.
 */
export async function applyLocalRetention(projectId: string): Promise<{ removed: number }> {
  const keep = localKeep()
  const rows = await db.websiteBackup.findMany({
    where: { projectId, status: { in: ['completed', 'partial'] }, localPresent: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, filename: true, offsiteStatus: true },
  })
  let removed = 0
  for (const r of rows.slice(keep)) {
    if (r.offsiteStatus !== 'stored') continue // never delete what is not confirmed off-site
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r.filename) || r.filename.includes('..')) continue
    const dir = websiteBackupDir(projectId)
    for (const f of await localBackupFiles(projectId, r.filename)) {
      await fs.rm(path.join(dir, f), { force: true })
    }
    await db.websiteBackup.update({ where: { id: r.id }, data: { localPresent: false } })
    removed++
  }
  if (removed) console.log(`[offsite] local retention: removed ${removed} archive(s) of project ${projectId} kept off-site`)
  return { removed }
}

/** Both possible names of a website file's object (encrypted first). */
const bothWebsiteKeys = (projectId: string, file: string) => [websiteObjectKey(projectId, file, true), websiteObjectKey(projectId, file, false)]

/** Is this listed object part of the backup `filename` (the archive in either form, or one of its dumps)? */
const belongsTo = (name: string, filename: string) => name === filename || name.startsWith(`${filename}.`)

/**
 * Remove a website backup's off-site objects (archive + dumps). Called before
 * the row is deleted. A failure is recorded for the sweep to retry, so the
 * customer's delete still succeeds and nothing is left behind for good.
 * Uses the recorded key; the listing adds the dumps and any object of the
 * other form (encrypted or plain) left from before a mode change.
 */
export async function deleteWebsiteOffsite(row: { projectId: string; filename: string; offsiteStatus: string | null; offsiteKey: string | null }): Promise<void> {
  if (!row.offsiteStatus && !row.offsiteKey) return
  const cfg = offsiteConfig()
  const keys = row.offsiteKey ? [row.offsiteKey] : bothWebsiteKeys(row.projectId, row.filename)
  try {
    if (!cfg) throw new Error('Off-site storage is not configured')
    const entries = await listObjects(websiteFolder(row.projectId), cfg)
    for (const e of entries) {
      if (!e.isDirectory && belongsTo(e.name, row.filename) && !keys.includes(e.key)) keys.push(e.key)
    }
    for (const k of keys) await deleteObject(k, cfg)
  } catch (err) {
    console.error(`[offsite] could not delete off-site copy of ${row.filename}; queued for retry: ${short(err)}`)
    for (const k of keys) {
      await db.offsiteObject
        .upsert({
          where: { key: k },
          create: { kind: 'website-legacy', localPath: '', key: k, status: 'delete_pending', error: short(err) },
          update: { status: 'delete_pending', error: short(err) },
        })
        .catch(() => {})
    }
  }
}

/**
 * The object holding a backup's archive: the recorded key, or — for a row
 * stored before keys were recorded — whichever form is listed.
 */
async function mainObjectKey(row: { projectId: string; filename: string; offsiteKey: string | null }, cfg: OffsiteConfig): Promise<string> {
  if (row.offsiteKey) return row.offsiteKey
  const names = new Set((await listObjects(websiteFolder(row.projectId), cfg)).filter((e) => !e.isDirectory).map((e) => e.key))
  return bothWebsiteKeys(row.projectId, row.filename).find((k) => names.has(k)) ?? websiteObjectKey(row.projectId, row.filename)
}

/** The plain archive of a stored backup (decrypted on the fly when it is encrypted). */
export async function openOffsiteArchive(row: { projectId: string; filename: string; offsiteKey: string | null }): Promise<Readable> {
  const cfg = readConfig()
  return openOffsiteObject(await mainObjectKey(row, cfg), cfg)
}

/**
 * Fetch a stored backup (archive + dumps) from Bunny into a private temp
 * folder under STORAGE_ROOT, decrypted where encrypted, for a restore. The
 * caller MUST call cleanup() (in a finally).
 */
export async function materializeOffsiteBackup(row: {
  projectId: string
  filename: string
  offsiteKey: string | null
}): Promise<{ dir: string; archivePath: string; cleanup: () => Promise<void> }> {
  const cfg = readConfig()
  const dir = path.join(storageRoot(), 'offsite-restore', `${row.projectId}-${randomBytes(6).toString('hex')}`)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const cleanup = () => fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  try {
    const mainKey = await mainObjectKey(row, cfg)
    const archivePath = path.join(dir, row.filename)
    await downloadDecryptedFile(mainKey, archivePath, cfg)
    // Dumps: `<archive>.<suffix>` plain or `<archive>.<suffix>.enc`. One file
    // per local name; when both forms exist, the one matching the archive wins.
    const preferEncrypted = isEncryptedKey(mainKey)
    const dumps = new Map<string, string>() // local name → key
    for (const e of await listObjects(websiteFolder(row.projectId), cfg)) {
      if (e.isDirectory || e.key === mainKey || !e.name.startsWith(`${row.filename}.`)) continue
      const plainName = plainNameOf(e.name)
      if (plainName === row.filename || path.basename(plainName) !== plainName) continue
      const have = dumps.get(plainName)
      if (!have || isEncryptedKey(e.key) === preferEncrypted) dumps.set(plainName, e.key)
    }
    for (const [plainName, key] of dumps) await downloadDecryptedFile(key, path.join(dir, plainName), cfg)
    return { dir, archivePath, cleanup }
  } catch (err) {
    await cleanup()
    throw err
  }
}

// ── System, mail and legacy archives (OffsiteObject) ───────────────────

export type ObjectKind = 'system' | 'mail' | 'website-legacy'

function runTar(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('tar', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => (err += String(d)).length > 4000 && (err = err.slice(-4000)))
    p.on('error', reject)
    // tar exit 1 = "file changed as we read it": usable.
    p.on('close', (code) => (code === 0 || code === 1 ? resolve() : reject(new Error(`tar failed (${code}): ${err.trim().slice(0, 300)}`))))
  })
}

/**
 * Where a local archive or directory goes in the zone: `<name>.enc` when
 * encrypted (default: the current BACKUP_ENCRYPTION mode), else `<name>`.
 * A directory (mail) is tarred first, so its object is `<folder>.tar.gz`.
 */
export function remoteKeyFor(kind: ObjectKind, localPath: string, isDir: boolean, encrypted = backupEncryptionMode() === 'on'): string {
  const base = path.basename(localPath.replace(/[\\/]+$/, ''))
  if (!base || base === '.' || base === '..') throw new Error('Invalid path')
  if (kind === 'system') return offsiteKey('system', objectName(base, encrypted))
  if (kind === 'mail') return offsiteKey('mail', objectName(isDir || !/\.tar(\.gz)?$/.test(base) ? `${base}.tar.gz` : base, encrypted))
  // website-legacy: <projectId>/<file> under backups/, or _deleted/<file>
  const parent = path.basename(path.dirname(localPath))
  return offsiteKey('websites', parent, objectName(base, encrypted))
}

/** The OffsiteObject row recording this local path in either form (current mode first). */
async function findObjectRow(kind: ObjectKind, localPath: string, isDir: boolean) {
  const key = remoteKeyFor(kind, localPath, isDir)
  for (const k of [key, otherForm(key)]) {
    const row = await db.offsiteObject.findUnique({ where: { key: k } })
    if (row) return row
  }
  return null
}

export interface ObjectUploadResult {
  ok: boolean
  skipped?: boolean
  key: string
  bytes?: number
  message: string
}

/**
 * Upload a file or directory (tarred first), encrypted unless
 * BACKUP_ENCRYPTION=off. Idempotent: an object already recorded as stored
 * AND still listed in Bunny with the same size — in either form, so a mode
 * change does not upload every archive again — is not uploaded again
 * (unless force).
 */
export async function uploadLocalPath(kind: ObjectKind, localPath: string, opts: { force?: boolean } = {}): Promise<ObjectUploadResult> {
  const abs = path.resolve(localPath)
  let st: Awaited<ReturnType<typeof fs.stat>>
  try {
    st = await fs.stat(abs)
  } catch {
    // A failed row whose file was pruned locally cannot be retried: stop the sweep trying.
    await db.offsiteObject
      .updateMany({ where: { localPath: abs, status: 'failed' }, data: { localPath: '', error: 'The local archive no longer exists; it was never stored off-site.', nextAttemptAt: null } })
      .catch(() => {})
    return { ok: false, key: '', message: `Not found: ${abs}` }
  }
  const isDir = st.isDirectory()
  const key = remoteKeyFor(kind, abs, isDir)
  const ready = offsiteReadiness()
  if (!ready.ok) {
    await db.offsiteObject
      .upsert({
        where: { key },
        create: { kind, localPath: abs, key, status: 'failed', error: ready.message },
        update: { status: 'failed', error: ready.message, localPath: abs },
      })
      .catch(() => {})
    return { ok: false, key, message: ready.message }
  }

  const altKey = otherForm(key)
  if (!opts.force) {
    for (const k of [key, altKey]) {
      const existing = await db.offsiteObject.findUnique({ where: { key: k } })
      if (existing?.status !== 'stored') continue
      const listed = await statObject(k, ready.cfg).catch(() => null)
      if (listed && listed.bytes === Number(existing.bytes)) {
        return { ok: true, skipped: true, key: k, bytes: listed.bytes, message: 'Already stored off-site.' }
      }
    }
  }

  await db.offsiteObject.upsert({
    where: { key },
    create: { kind, localPath: abs, key, status: 'uploading', attempts: 1, attemptAt: new Date() },
    update: { kind, localPath: abs, status: 'uploading', attempts: { increment: 1 }, attemptAt: new Date(), deletedAt: null },
  })

  let tmp: string | null = null
  try {
    let file = abs
    if (isDir) {
      tmp = path.join(path.dirname(abs), `.offsite-${path.basename(abs)}-${randomBytes(4).toString('hex')}.tar.gz`)
      // Relative names from the parent folder: no absolute path for tar to misread.
      await runTar(['-czf', path.basename(tmp), path.basename(abs)], path.dirname(abs))
      file = tmp
    }
    const r = await uploadBackupFile(file, key, ready)
    await db.offsiteObject.update({
      where: { key },
      data: { status: 'stored', bytes: BigInt(r.bytes), sourceBytes: BigInt(r.sourceBytes), error: null, uploadedAt: new Date(), nextAttemptAt: null },
    })
    // A failed / interrupted attempt in the other form (before a mode change)
    // is now moot: stop the sweep retrying it and remove any remnant.
    await db.offsiteObject
      .updateMany({ where: { key: altKey, status: { in: ['failed', 'uploading'] } }, data: { status: 'delete_pending', localPath: '', error: null, nextAttemptAt: null } })
      .catch(() => {})
    return { ok: true, key, bytes: r.bytes, message: 'Stored off-site.' }
  } catch (err) {
    const message = short(err)
    const row = await db.offsiteObject.findUnique({ where: { key }, select: { attempts: true } }).catch(() => null)
    await db.offsiteObject
      .update({ where: { key }, data: { status: 'failed', error: message, nextAttemptAt: new Date(Date.now() + offsiteBackoffMs(row?.attempts ?? 1)) } })
      .catch(() => {})
    return { ok: false, key, message }
  } finally {
    if (tmp) await fs.rm(tmp, { force: true }).catch(() => {})
  }
}

/** Local system archives: apsamo-backup-*.tar.gz and pre-update-*.tar.gz. */
export const SYSTEM_ARCHIVE = /^(apsamo-backup|pre-update)-[A-Za-z0-9._-]+\.tar\.gz$/
/** Mailcow backup folders (or archives): mailcow-<date…>. */
export const MAIL_BACKUP = /^mailcow-[A-Za-z0-9._-]+$/

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir)
  } catch {
    return []
  }
}

export interface BackfillSummary {
  system: { uploaded: number; skipped: number; failed: string[] }
  mail: { uploaded: number; skipped: number; failed: string[] }
  websites: { uploaded: number; skipped: number; failed: string[] }
  legacy: { uploaded: number; skipped: number; failed: string[] }
}

/** Upload every local archive not yet stored. Sequential (bounded I/O). */
export async function backfillOffsite(log: (m: string) => void = () => {}): Promise<BackfillSummary> {
  const out: BackfillSummary = {
    system: { uploaded: 0, skipped: 0, failed: [] },
    mail: { uploaded: 0, skipped: 0, failed: [] },
    websites: { uploaded: 0, skipped: 0, failed: [] },
    legacy: { uploaded: 0, skipped: 0, failed: [] },
  }
  const tally = (bucket: BackfillSummary['system'], name: string, r: ObjectUploadResult) => {
    if (r.skipped) bucket.skipped++
    else if (r.ok) bucket.uploaded++
    else bucket.failed.push(`${name}: ${r.message}`)
    log(`${r.ok ? (r.skipped ? 'skip' : 'ok  ') : 'FAIL'} ${name}${r.ok ? '' : ` — ${r.message}`}`)
  }

  for (const n of (await listDir(systemBackupDir())).filter((n) => SYSTEM_ARCHIVE.test(n)).sort()) {
    tally(out.system, n, await uploadLocalPath('system', path.join(systemBackupDir(), n)))
  }
  for (const n of (await listDir(mailBackupDir())).filter((n) => MAIL_BACKUP.test(n)).sort()) {
    tally(out.mail, n, await uploadLocalPath('mail', path.join(mailBackupDir(), n)))
  }

  // Website backups with a row: through the normal path (force: ignore backoff).
  const rows = await db.websiteBackup.findMany({
    where: { ...UPLOADABLE, OR: UNSTORED_OR },
    select: { id: true, filename: true, project: { select: { server: { select: { sshHost: true } } } } },
    orderBy: { createdAt: 'asc' },
  })
  for (const r of rows) {
    if (!isLocalHost(r.project.server?.sshHost)) continue
    const res = await uploadWebsiteBackup(r.id, { force: true })
    if (res.ok) out.websites.uploaded++
    else if (res.status === 'skipped') out.websites.skipped++
    else out.websites.failed.push(`${r.filename}: ${res.message}`)
    log(`${res.ok ? 'ok  ' : res.status === 'skipped' ? 'skip' : 'FAIL'} website ${r.filename}${res.ok ? '' : ` — ${res.message}`}`)
  }

  // Archives on disk with no row (and kept backups of deleted sites).
  for (const f of await legacyWebsiteArchives()) {
    tally(out.legacy, path.relative(path.join(storageRoot(), 'backups'), f), await uploadLocalPath('website-legacy', f))
  }
  return out
}

/** `*.tar.gz` under STORAGE_ROOT/backups/<dir>/ that no WebsiteBackup row owns. */
export async function legacyWebsiteArchives(): Promise<string[]> {
  const root = path.join(storageRoot(), 'backups')
  const out: string[] = []
  for (const dir of await listDir(root)) {
    const full = path.join(root, dir)
    const names = (await listDir(full)).filter((n) => /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/.test(n))
    if (!names.length) continue
    const owned =
      dir === '_deleted'
        ? new Set<string>()
        : new Set((await db.websiteBackup.findMany({ where: { projectId: dir, filename: { in: names } }, select: { filename: true } })).map((r) => r.filename))
    for (const n of names) if (!owned.has(n)) out.push(path.join(full, n))
  }
  return out
}

// ── The sweep ──────────────────────────────────────────────────────────

export interface OffsiteSweepSummary {
  ready: boolean
  reason?: string
  staleUploads: number
  staleBackups: number
  websites: { attempted: number; stored: number; failed: number }
  objects: { retried: number; stored: number }
  retention: { localRemoved: number; remoteDeleted: number }
  deletesRetried: number
}

/**
 * Periodic pass (worker tick, every OFFSITE_SWEEP_INTERVAL): recover
 * interrupted work, retry failed / pending uploads with backoff, apply local
 * retention, delete expired system/mail objects, retry failed remote deletes.
 */
export async function runOffsiteSweep(opts: { now?: Date; maxUploads?: number } = {}): Promise<OffsiteSweepSummary> {
  const now = opts.now ?? new Date()
  const max = opts.maxUploads ?? 5
  const summary: OffsiteSweepSummary = {
    ready: false,
    staleUploads: 0,
    staleBackups: 0,
    websites: { attempted: 0, stored: 0, failed: 0 },
    objects: { retried: 0, stored: 0 },
    retention: { localRemoved: 0, remoteDeleted: 0 },
    deletesRetried: 0,
  }

  // Website backups left 'running' by a restart (background backups, item 7).
  const { isBackupRunning } = await import('@/lib/vps/backups')
  const running = await db.websiteBackup.findMany({
    where: { status: 'running', createdAt: { lt: new Date(now.getTime() - STALE_BACKUP_RUN_MS) } },
    select: { id: true, projectId: true },
  })
  for (const r of running) {
    if (await isBackupRunning(r.projectId)) continue
    await db.websiteBackup.update({ where: { id: r.id }, data: { status: 'failed', note: 'Interrupted: the panel restarted while this backup was running.' } })
    summary.staleBackups++
  }

  // Uploads interrupted mid-way.
  const stale = await db.websiteBackup.updateMany({
    where: { offsiteStatus: 'uploading', offsiteAttemptAt: { lt: new Date(now.getTime() - STALE_UPLOAD_MS) } },
    data: { offsiteStatus: 'failed', offsiteError: 'Upload interrupted (restart); will retry.', offsiteNextAt: now },
  })
  const staleObj = await db.offsiteObject.updateMany({
    where: { status: 'uploading', attemptAt: { lt: new Date(now.getTime() - STALE_UPLOAD_MS) } },
    data: { status: 'failed', error: 'Upload interrupted (restart); will retry.', nextAttemptAt: now },
  })
  summary.staleUploads = stale.count + staleObj.count

  const ready = offsiteReadiness()
  if (!ready.ok) {
    summary.reason = ready.message
    return summary
  }
  summary.ready = true

  // Retry / start website uploads that are due.
  const due = await db.websiteBackup.findMany({
    where: {
      ...UPLOADABLE,
      OR: UNSTORED_OR,
      AND: [{ OR: [{ offsiteNextAt: null }, { offsiteNextAt: { lte: now } }] }],
      project: { server: { sshHost: { in: ['localhost', '127.0.0.1', '::1', '0.0.0.0'] } } },
    },
    orderBy: { createdAt: 'asc' },
    take: max,
    select: { id: true },
  })
  for (const r of due) {
    summary.websites.attempted++
    // Due by this sweep's clock (selected above), so the claim skips the backoff check.
    const res = await uploadWebsiteBackup(r.id, { force: true })
    if (res.ok) summary.websites.stored++
    else if (res.status === 'failed') summary.websites.failed++
  }

  // Local retention for every site with archives confirmed off-site.
  const sites = await db.websiteBackup.groupBy({ by: ['projectId'], where: { offsiteStatus: 'stored', localPresent: true }, _count: { _all: true } })
  for (const s of sites) {
    if (s._count._all === 0) continue
    summary.retention.localRemoved += (await applyLocalRetention(s.projectId).catch(() => ({ removed: 0 }))).removed
  }

  // System / mail / legacy objects that failed while the file still exists (bounded backoff by attempts).
  const failedObjects = await db.offsiteObject.findMany({
    where: {
      status: 'failed',
      kind: { in: ['system', 'mail', 'website-legacy'] },
      localPath: { not: '' },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    orderBy: { createdAt: 'asc' },
    take: max,
  })
  for (const o of failedObjects) {
    summary.objects.retried++
    const r = await uploadLocalPath(o.kind as ObjectKind, o.localPath)
    if (r.ok) summary.objects.stored++
  }

  // New legacy archives (kept backups of deleted sites appear here).
  for (const f of (await legacyWebsiteArchives()).slice(0, max)) {
    if (await findObjectRow('website-legacy', f, false)) continue
    await uploadLocalPath('website-legacy', f)
  }

  summary.retention.remoteDeleted = await pruneRemoteObjects(now, ready.cfg)
  summary.retention.localRemoved += await applySystemLocalRetention().catch((err) => {
    console.error('[offsite] system/mail local retention failed:', short(err))
    return 0
  })
  summary.deletesRetried = await retryPendingDeletes(ready.cfg)

  if (summary.websites.attempted || summary.retention.localRemoved || summary.retention.remoteDeleted || summary.staleUploads || summary.objects.retried) {
    console.log(
      `[offsite] sweep: websites attempted=${summary.websites.attempted} stored=${summary.websites.stored} failed=${summary.websites.failed} ` +
        `objects retried=${summary.objects.retried} local_removed=${summary.retention.localRemoved} remote_deleted=${summary.retention.remoteDeleted} ` +
        `stale=${summary.staleUploads}`
    )
  }
  return summary
}

/** Days an object of this kind/key is kept off-site. */
function keepDaysFor(kind: string, key: string): number {
  if (kind === 'website-legacy' && key.includes('/_deleted/')) {
    const raw = Number(process.env.DELETED_SITE_BACKUP_RETENTION_DAYS)
    return Number.isFinite(raw) && raw >= 0 && raw <= 90 ? Math.floor(raw) : 7
  }
  return offsiteKeepDays()
}

/**
 * Remote retention. System and mail: keep the newest OFFSITE_KEEP_COUNT of each
 * series. Legacy website archives: delete after their retention in days. The
 * newest stored object of each series always stays.
 */
export async function pruneRemoteObjects(now = new Date(), cfg = offsiteConfig()): Promise<number> {
  if (!cfg) return 0
  const stored = await db.offsiteObject.findMany({
    where: { status: 'stored' },
    select: { id: true, kind: true, key: true, createdAt: true, uploadedAt: true },
  })
  const bySeries = new Map<string, typeof stored>()
  for (const o of stored) {
    const k = backupSeries(o.kind, o.key)
    bySeries.set(k, [...(bySeries.get(k) ?? []), o])
  }
  const keepCount = offsiteKeepCount()
  const doomed: typeof stored = []
  for (const list of bySeries.values()) {
    list.sort(newestFirst)
    list.forEach((o, i) => {
      if (i === 0) return
      if (o.kind === 'system' || o.kind === 'mail') {
        if (i >= keepCount) doomed.push(o)
        return
      }
      const at = (o.uploadedAt ?? o.createdAt).getTime()
      if (now.getTime() - at >= keepDaysFor(o.kind, o.key) * DAY) doomed.push(o)
    })
  }
  let deleted = 0
  for (const o of doomed) {
    try {
      await deleteObject(o.key, cfg)
      await db.offsiteObject.update({ where: { id: o.id }, data: { status: 'deleted', deletedAt: now } })
      deleted++
    } catch (err) {
      console.error(`[offsite] retention could not delete ${o.key}: ${short(err)}`)
    }
  }
  return deleted
}

/**
 * Local retention for system and mail backups: keep the newest BACKUP_LOCAL_KEEP
 * of each series on disk. Only copies that were confirmed in Bunny are removed
 * (including ones Bunny has since pruned as older than its newest kept);
 * anything never confirmed (or not tracked) stays.
 */
export async function applySystemLocalRetention(): Promise<number> {
  const keep = localKeep()
  const rows = await db.offsiteObject.findMany({
    where: { kind: { in: ['system', 'mail'] }, status: { in: ['stored', 'deleted', 'pending', 'uploading', 'failed'] }, localPath: { not: '' } },
    select: { id: true, kind: true, key: true, localPath: true, status: true, createdAt: true },
  })
  const bySeries = new Map<string, typeof rows>()
  for (const r of rows) {
    if (!(await fs.stat(r.localPath).then(() => true, () => false))) continue
    const k = backupSeries(r.kind, r.localPath)
    bySeries.set(k, [...(bySeries.get(k) ?? []), r])
  }
  let removed = 0
  for (const list of bySeries.values()) {
    list.sort((a, b) => newestFirst({ key: a.localPath, createdAt: a.createdAt }, { key: b.localPath, createdAt: b.createdAt }))
    for (const r of list.slice(keep)) {
      // Confirmed in Bunny (or confirmed and since pruned there as older than the newest kept).
      if (r.status !== 'stored' && r.status !== 'deleted') continue
      try {
        await fs.rm(r.localPath, { recursive: true, force: true })
        removed++
      } catch (err) {
        console.error(`[offsite] local retention could not remove ${r.localPath}: ${short(err)}`)
      }
    }
  }
  if (removed) console.log(`[offsite] local retention: removed ${removed} system/mail backup(s) kept in Bunny`)
  return removed
}

async function retryPendingDeletes(cfg: OffsiteConfig): Promise<number> {
  const rows = await db.offsiteObject.findMany({ where: { status: 'delete_pending' }, take: 50 })
  let n = 0
  for (const r of rows) {
    try {
      await deleteObject(r.key, cfg)
      await db.offsiteObject.update({ where: { id: r.id }, data: { status: 'deleted', deletedAt: new Date(), error: null } })
      n++
    } catch (err) {
      await db.offsiteObject.update({ where: { id: r.id }, data: { error: short(err), attempts: { increment: 1 } } }).catch(() => {})
    }
  }
  return n
}

// ── Console view ───────────────────────────────────────────────────────

export interface OffsiteArchiveView {
  kind: 'system' | 'mail' | 'website' | 'website-legacy'
  id: string
  name: string
  localPath: string | null
  localBytes: number | null
  localAt: string | null
  localPresent: boolean
  status: string
  remoteKey: string | null
  remoteBytes: number | null
  storedAt: string | null
  error: string | null
  projectId?: string
  projectName?: string
}

/** Everything Admin → Backups shows about Bunny, plus the alert inputs. No secrets. */
export async function offsiteOverview(now = new Date()) {
  const readiness = offsiteReadiness()
  const cfg = offsiteConfig()

  // System archives on disk, joined with what was uploaded.
  const objects = await db.offsiteObject.findMany({ where: { status: { not: 'deleted' } }, orderBy: { createdAt: 'desc' }, take: 500 })
  const byPath = new Map(objects.filter((o) => o.localPath).map((o) => [o.localPath, o]))
  const byKey = new Map(objects.map((o) => [o.key, o]))

  const localEntry = async (dir: string, re: RegExp, kind: 'system' | 'mail') => {
    const out: OffsiteArchiveView[] = []
    for (const n of (await listDir(dir)).filter((n) => re.test(n))) {
      const full = path.resolve(dir, n)
      let st: Awaited<ReturnType<typeof fs.stat>> | null = null
      try {
        st = await fs.stat(full)
      } catch {
        /* vanished */
      }
      let o = byPath.get(full)
      if (!o) {
        try {
          const k = remoteKeyFor(kind, full, !!st?.isDirectory())
          o = byKey.get(k) ?? byKey.get(otherForm(k))
        } catch {
          /* ignore */
        }
      }
      out.push({
        kind,
        id: o?.id ?? `local:${n}`,
        name: n,
        localPath: full,
        localBytes: st && st.isFile() ? st.size : o ? Number(o.sourceBytes) || null : null,
        localAt: st ? st.mtime.toISOString() : null,
        localPresent: true,
        status: o?.status ?? 'not_uploaded',
        remoteKey: o?.key ?? null,
        remoteBytes: o && o.status === 'stored' ? Number(o.bytes) : null,
        storedAt: o?.uploadedAt?.toISOString() ?? null,
        error: o?.error ?? null,
      })
      if (o) byKey.delete(o.key)
    }
    return out
  }
  const system = await localEntry(systemBackupDir(), SYSTEM_ARCHIVE, 'system')
  const mail = await localEntry(mailBackupDir(), MAIL_BACKUP, 'mail')
  // Objects whose local file is gone (pruned locally, still in Bunny).
  for (const o of byKey.values()) {
    if (o.status === 'delete_pending') continue
    const view: OffsiteArchiveView = {
      kind: o.kind as OffsiteArchiveView['kind'],
      id: o.id,
      name: o.key.split('/').pop() || o.key,
      localPath: o.localPath || null,
      localBytes: Number(o.sourceBytes) || null,
      localAt: null,
      localPresent: false,
      status: o.status,
      remoteKey: o.key,
      remoteBytes: o.status === 'stored' ? Number(o.bytes) : null,
      storedAt: o.uploadedAt?.toISOString() ?? null,
      error: o.error,
    }
    if (o.kind === 'system') system.push(view)
    else if (o.kind === 'mail') mail.push(view)
  }
  const newestFirst = (a: OffsiteArchiveView, b: OffsiteArchiveView) =>
    (b.localAt ?? b.storedAt ?? '').localeCompare(a.localAt ?? a.storedAt ?? '')
  system.sort(newestFirst)
  mail.sort(newestFirst)

  // Website backups.
  const counts = await db.websiteBackup.groupBy({
    by: ['offsiteStatus'],
    where: { status: { in: ['completed', 'partial'] }, sizeBytes: { gt: 0 } },
    _count: { _all: true },
    _sum: { offsiteBytes: true },
  })
  const websiteCounts: Record<string, number> = { stored: 0, pending: 0, uploading: 0, failed: 0, not_queued: 0 }
  let websiteBytes = 0
  for (const c of counts) {
    websiteCounts[c.offsiteStatus ?? 'not_queued'] = (websiteCounts[c.offsiteStatus ?? 'not_queued'] || 0) + c._count._all
    if (c.offsiteStatus === 'stored') websiteBytes += Number(c._sum.offsiteBytes ?? 0)
  }
  const localOnlyGone = await db.websiteBackup.count({ where: { offsiteStatus: 'stored', localPresent: false } })
  const websiteRows = await db.websiteBackup.findMany({
    where: { status: { in: ['completed', 'partial'] }, sizeBytes: { gt: 0 } },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      id: true, filename: true, sizeBytes: true, createdAt: true, localPresent: true, offsiteStatus: true, offsiteKey: true,
      offsiteBytes: true, offsiteAt: true, offsiteError: true, projectId: true, project: { select: { name: true } },
    },
  })
  const failedRows = await db.websiteBackup.findMany({
    where: { offsiteStatus: 'failed' },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      id: true, filename: true, sizeBytes: true, createdAt: true, localPresent: true, offsiteStatus: true, offsiteKey: true,
      offsiteBytes: true, offsiteAt: true, offsiteError: true, projectId: true, project: { select: { name: true } },
    },
  })
  const asView = (r: (typeof websiteRows)[number]): OffsiteArchiveView => ({
    kind: 'website',
    id: r.id,
    name: r.filename,
    localPath: null,
    localBytes: Number(r.sizeBytes),
    localAt: r.createdAt.toISOString(),
    localPresent: r.localPresent,
    status: r.offsiteStatus ?? 'not_queued',
    remoteKey: r.offsiteKey,
    remoteBytes: r.offsiteBytes == null ? null : Number(r.offsiteBytes),
    storedAt: r.offsiteAt?.toISOString() ?? null,
    error: r.offsiteError,
    projectId: r.projectId,
    projectName: r.project.name,
  })

  const legacy = objects.filter((o) => o.kind === 'website-legacy' && o.status !== 'delete_pending')
  const pendingDeletes = objects.filter((o) => o.status === 'delete_pending').length

  const failedObjects = [...system, ...mail].filter((a) => a.status === 'failed')
  const newestSystem = system.find((s) => s.localPresent) ?? null
  const newestSystemAgeMs = newestSystem?.localAt ? now.getTime() - new Date(newestSystem.localAt).getTime() : null
  const newestSystemNotOffsite = !!newestSystem && newestSystem.status !== 'stored' && newestSystemAgeMs !== null && newestSystemAgeMs > 2 * HOUR

  const sum = (xs: OffsiteArchiveView[]) => xs.reduce((s, a) => s + (a.status === 'stored' ? a.remoteBytes ?? 0 : 0), 0)
  return {
    configured: !!cfg,
    ready: readiness.ok,
    /** 'off' is the owner's choice: an informational state, never an alert. */
    encryption: backupEncryptionMode(),
    problem: readiness.ok ? null : { reason: readiness.reason, message: readiness.message },
    zone: cfg?.zone ?? null,
    host: cfg?.host ?? null,
    prefix: cfg?.prefix ?? null,
    localKeep: localKeep(),
    keepDays: offsiteKeepDays(),
    /** System and mail: Bunny keeps the newest this many of each series. */
    keepCount: offsiteKeepCount(),
    totals: {
      system: { stored: system.filter((s) => s.status === 'stored').length, bytes: sum(system) },
      mail: { stored: mail.filter((s) => s.status === 'stored').length, bytes: sum(mail) },
      websites: { ...websiteCounts, bytes: websiteBytes, offsiteOnly: localOnlyGone },
      legacy: { stored: legacy.filter((o) => o.status === 'stored').length, bytes: legacy.reduce((s, o) => s + (o.status === 'stored' ? Number(o.bytes) : 0), 0) },
    },
    system: system.slice(0, 30),
    mail: mail.slice(0, 30),
    websites: websiteRows.map(asView),
    failed: [...failedRows.map(asView), ...failedObjects],
    pendingDeletes,
    alerts: {
      failedUploads: failedRows.length + failedObjects.length,
      keyProblem: !readiness.ok && readiness.reason !== 'not_configured' ? readiness.message : null,
      notConfigured: !cfg,
      newestSystemNotOffsite: newestSystemNotOffsite ? { name: newestSystem!.name, at: newestSystem!.localAt } : null,
    },
  }
}

export type OffsiteOverview = Awaited<ReturnType<typeof offsiteOverview>>

/** Retry one failed upload now (console button). */
export async function retryOffsite(kind: 'website' | 'object', id: string): Promise<{ ok: boolean; message: string }> {
  if (kind === 'website') {
    const row = await db.websiteBackup.findUnique({ where: { id }, select: { id: true, offsiteStatus: true } })
    if (!row) return { ok: false, message: 'Backup not found' }
    if (row.offsiteStatus === 'stored') return { ok: true, message: 'Already stored off-site.' }
    if (row.offsiteStatus === 'uploading') return { ok: false, message: 'An upload of this backup is already running.' }
    const r = await uploadWebsiteBackup(id, { force: true })
    return { ok: r.ok, message: r.message }
  }
  const o = await db.offsiteObject.findUnique({ where: { id } })
  if (!o) return { ok: false, message: 'Archive not found' }
  if (o.status === 'uploading') return { ok: false, message: 'An upload of this archive is already running.' }
  if (!o.localPath) return { ok: false, message: 'The local archive is gone, so it cannot be uploaded again.' }
  const r = await uploadLocalPath(o.kind as ObjectKind, o.localPath, { force: o.status !== 'stored' })
  return { ok: r.ok, message: r.message }
}

/**
 * The few facts the operator dashboard and the platform status need, cheaply:
 * failed uploads, key / configuration problems, and whether the newest system
 * backup reached Bunny within 2 hours of being written.
 */
export async function offsiteHealth(now = new Date()) {
  const readiness = offsiteReadiness()
  const configured = !!offsiteConfig()
  const [failedWebsites, failedObjects, failedSamples] = await Promise.all([
    db.websiteBackup.count({ where: { offsiteStatus: 'failed' } }),
    db.offsiteObject.count({ where: { status: 'failed' } }),
    db.websiteBackup.findMany({
      where: { offsiteStatus: 'failed' },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { id: true, filename: true, offsiteError: true, createdAt: true, project: { select: { name: true } } },
    }),
  ])
  let newestSystem: { name: string; at: string; stored: boolean } | null = null
  const names = (await listDir(systemBackupDir())).filter((n) => SYSTEM_ARCHIVE.test(n))
  let newestMtime = 0
  let newestName = ''
  for (const n of names) {
    const st = await fs.stat(path.join(systemBackupDir(), n)).catch(() => null)
    if (st && st.mtimeMs > newestMtime) {
      newestMtime = st.mtimeMs
      newestName = n
    }
  }
  if (newestName) {
    const o = await findObjectRow('system', path.join(systemBackupDir(), newestName), false)
    newestSystem = { name: newestName, at: new Date(newestMtime).toISOString(), stored: o?.status === 'stored' }
  }
  const systemLate = !!newestSystem && configured && !newestSystem.stored && now.getTime() - newestMtime > 2 * HOUR
  return {
    configured,
    ready: readiness.ok,
    encryption: backupEncryptionMode(),
    problem: readiness.ok ? null : readiness.message,
    keyProblem: !readiness.ok && readiness.reason !== 'not_configured' ? readiness.message : null,
    failedUploads: failedWebsites + failedObjects,
    failedSamples: failedSamples.map((f) => ({
      id: f.id,
      label: `${f.project.name}: ${f.filename}`,
      detail: f.offsiteError ?? 'Upload failed',
      at: f.createdAt.toISOString(),
    })),
    newestSystem,
    systemLate,
  }
}
