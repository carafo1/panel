/**
 * Bunny Edge Storage client for off-site backup copies.
 *
 * Env (names only; values live in .env on the server):
 *   BUNNY_STORAGE_ZONE     storage zone name, e.g. "apsamo1"
 *   BUNNY_STORAGE_KEY      the zone's password (FTP & API access), NOT the account API key
 *   BUNNY_STORAGE_HOST     default storage.bunnycdn.com (Falkenstein). Other regions use
 *                          <region>.storage.bunnycdn.com — it must match the zone's primary
 *                          region. A full URL (http://127.0.0.1:port) is accepted for tests.
 *   BUNNY_BACKUP_PREFIX    folder inside the zone, default "Apsamo Backup"
 *   BUNNY_RETRY_BASE_MS    optional: first retry delay (default 1000; tests use a few ms)
 *
 * Bunny Storage HTTP API (bunny.net/docs/reference/storage-api):
 *   PUT    /<zone>/<path>   body = raw bytes, header AccessKey; optional header
 *                           Checksum = SHA-256 of the body, UPPERCASE hex — the server
 *                           rejects the upload (400) on mismatch. 201 on success.
 *   GET    /<zone>/<path>   200 file bytes, 404 when missing
 *   GET    /<zone>/<dir>/   (trailing slash) JSON array: ObjectName, Length,
 *                           LastChanged, IsDirectory, Path, …
 *   DELETE /<zone>/<path>   200; a directory is deleted recursively
 *
 * Not configured (zone or key empty) → offsiteConfig() is null and every call
 * throws OffsiteNotConfiguredError; callers check isOffsiteConfigured() first
 * and report "off-site not configured" instead of failing.
 *
 * The AccessKey is only ever placed in the request header. It is never logged,
 * never part of an error message, and never returned by any function here.
 */
import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'
import type { Readable } from 'node:stream'

export const DEFAULT_BUNNY_HOST = 'storage.bunnycdn.com'
export const DEFAULT_BACKUP_PREFIX = 'Apsamo Backup'

export interface OffsiteConfig {
  zone: string
  /** Base URL without a trailing slash, e.g. https://storage.bunnycdn.com */
  baseUrl: string
  /** Display host, for status pages (no secret). */
  host: string
  prefix: string
  retries: number
  retryBaseMs: number
  /** Per-request inactivity timeout. */
  timeoutMs: number
  /** Never serialised: kept off the enumerable surface. */
  readonly accessKey: string
}

export class OffsiteNotConfiguredError extends Error {
  constructor() {
    super('Off-site storage is not configured (BUNNY_STORAGE_ZONE / BUNNY_STORAGE_KEY).')
    this.name = 'OffsiteNotConfiguredError'
  }
}

export class OffsiteHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'OffsiteHttpError'
  }
}

export class OffsiteNotFoundError extends OffsiteHttpError {
  constructor(key: string) {
    super(`Off-site object not found: ${key}`, 404, false)
    this.name = 'OffsiteNotFoundError'
  }
}

const env = (k: string) => (process.env[k] || '').trim()

/** Current configuration, or null when off-site storage is not set up. Read on every call. */
export function offsiteConfig(): OffsiteConfig | null {
  const zone = env('BUNNY_STORAGE_ZONE')
  const accessKey = env('BUNNY_STORAGE_KEY')
  if (!zone || !accessKey) return null
  const rawHost = env('BUNNY_STORAGE_HOST') || DEFAULT_BUNNY_HOST
  const baseUrl = (rawHost.includes('://') ? rawHost : `https://${rawHost}`).replace(/\/+$/, '')
  const prefix = (env('BUNNY_BACKUP_PREFIX') || DEFAULT_BACKUP_PREFIX).replace(/^\/+|\/+$/g, '')
  const base = Number(env('BUNNY_RETRY_BASE_MS'))
  const cfg = {
    zone,
    baseUrl,
    host: new URL(baseUrl).host,
    prefix,
    retries: 4,
    retryBaseMs: Number.isFinite(base) && base >= 0 && env('BUNNY_RETRY_BASE_MS') !== '' ? base : 1000,
    timeoutMs: 120_000,
  } as OffsiteConfig
  Object.defineProperty(cfg, 'accessKey', { value: accessKey, enumerable: false })
  return cfg
}

/** A copy of the config with some fields changed; the key stays non-enumerable. */
export function withOverrides(cfg: OffsiteConfig, o: Partial<Omit<OffsiteConfig, 'accessKey'>>): OffsiteConfig {
  const c = { ...cfg, ...o } as OffsiteConfig
  Object.defineProperty(c, 'accessKey', { value: cfg.accessKey, enumerable: false })
  return c
}

export function isOffsiteConfigured(): boolean {
  return offsiteConfig() !== null
}

function requireConfig(cfg?: OffsiteConfig | null): OffsiteConfig {
  const c = cfg ?? offsiteConfig()
  if (!c) throw new OffsiteNotConfiguredError()
  return c
}

/** Join path parts under the configured prefix: offsiteKey('websites', id, 'x.enc'). */
export function offsiteKey(...parts: string[]): string {
  const prefix = offsiteConfig()?.prefix ?? DEFAULT_BACKUP_PREFIX
  return [prefix, ...parts]
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .join('/')
}

/** URL for an object key; every segment percent-encoded ("Apsamo Backup" → Apsamo%20Backup). */
function objectUrl(cfg: OffsiteConfig, key: string, dir = false): URL {
  const segs = key.split('/').filter(Boolean)
  for (const s of segs) {
    if (s === '.' || s === '..') throw new Error('Invalid off-site object key')
  }
  const path = [cfg.zone, ...segs].map(encodeURIComponent).join('/')
  return new URL(`${cfg.baseUrl}/${path}${dir ? '/' : ''}`)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function backoffMs(cfg: OffsiteConfig, attempt: number): number {
  const base = cfg.retryBaseMs * 2 ** (attempt - 1)
  return Math.round(base + Math.random() * base * 0.25)
}

interface RawResponse {
  status: number
  body: Readable
}

/** One HTTP request. `body` is a factory so a retry gets a fresh stream. */
function request(
  cfg: OffsiteConfig,
  method: string,
  url: URL,
  opts: { headers?: Record<string, string>; body?: Readable } = {}
): Promise<RawResponse> {
  const lib = url.protocol === 'http:' ? http : https
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method,
        headers: { AccessKey: cfg.accessKey, ...opts.headers },
        timeout: cfg.timeoutMs,
      },
      (res) => resolve({ status: res.statusCode || 0, body: res })
    )
    req.on('timeout', () => req.destroy(new Error(`Off-site storage request timed out (${method})`)))
    req.on('error', (err) => {
      opts.body?.destroy()
      reject(err)
    })
    if (opts.body) {
      opts.body.on('error', (err) => req.destroy(err))
      opts.body.pipe(req)
    } else {
      req.end()
    }
  })
}

async function drain(body: Readable, limit = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of body) {
    const b = typeof c === 'string' ? Buffer.from(c) : (c as Buffer)
    if (n < limit) chunks.push(b.subarray(0, limit - n))
    n += b.length
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Status → error. The response text is trimmed and never contains our key. */
function httpError(op: string, status: number, text: string): OffsiteHttpError {
  const detail = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  const retryable = status === 0 || status === 408 || status === 429 || status >= 500 || (op === 'upload' && status === 400)
  const hint =
    status === 401 || status === 403
      ? ' — check BUNNY_STORAGE_KEY (the storage zone password) and BUNNY_STORAGE_HOST (the zone region)'
      : ''
  return new OffsiteHttpError(`Off-site ${op} failed: HTTP ${status}${detail ? ` (${detail})` : ''}${hint}`, status, retryable)
}

function isRetryable(err: unknown): boolean {
  if (err instanceof OffsiteHttpError) return err.retryable
  return true // network errors, resets, timeouts
}

/** Run `fn` with bounded retries and exponential backoff. */
async function withRetries<T>(cfg: OffsiteConfig, fn: (attempt: number) => Promise<T>): Promise<T> {
  let last: unknown
  for (let attempt = 1; attempt <= cfg.retries; attempt++) {
    try {
      return await fn(attempt)
    } catch (err) {
      last = err
      if (attempt >= cfg.retries || !isRetryable(err)) break
      await sleep(backoffMs(cfg, attempt))
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

export interface UploadInput {
  key: string
  /** Called once per attempt; must return a fresh stream of the same bytes. */
  body: () => Readable
  /** Exact byte length of the body. */
  size: number
  /** SHA-256 of the body (hex, any case). Sent as Bunny's Checksum header. */
  sha256?: string
}

/** Upload with checksum and retries. Resolves when Bunny answered 201. */
export async function uploadObject(input: UploadInput, cfgIn?: OffsiteConfig | null): Promise<{ key: string; bytes: number }> {
  const cfg = requireConfig(cfgIn)
  const url = objectUrl(cfg, input.key)
  await withRetries(cfg, async () => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(input.size),
    }
    if (input.sha256) headers.Checksum = input.sha256.toUpperCase()
    const res = await request(cfg, 'PUT', url, { headers, body: input.body() })
    const text = await drain(res.body)
    if (res.status !== 201 && res.status !== 200) throw httpError('upload', res.status, text)
  })
  return { key: input.key, bytes: input.size }
}

/** Stream an object. 404 → OffsiteNotFoundError (not retried). */
export async function downloadObject(key: string, cfgIn?: OffsiteConfig | null): Promise<{ stream: Readable; size: number | null }> {
  const cfg = requireConfig(cfgIn)
  const url = objectUrl(cfg, key)
  return withRetries(cfg, async () => {
    const res = await request(cfg, 'GET', url)
    if (res.status === 404) {
      await drain(res.body)
      throw new OffsiteNotFoundError(key)
    }
    if (res.status !== 200) throw httpError('download', res.status, await drain(res.body))
    const len = Number((res.body as unknown as http.IncomingMessage).headers?.['content-length'])
    return { stream: res.body, size: Number.isFinite(len) ? len : null }
  })
}

/** Delete an object (or, for a directory key, everything under it). Missing is not an error. */
export async function deleteObject(key: string, cfgIn?: OffsiteConfig | null): Promise<void> {
  const cfg = requireConfig(cfgIn)
  if (!key.split('/').filter(Boolean).length) throw new Error('Refusing to delete the storage zone root')
  const url = objectUrl(cfg, key)
  await withRetries(cfg, async () => {
    const res = await request(cfg, 'DELETE', url)
    const text = await drain(res.body)
    if (res.status === 404) return
    if (res.status !== 200 && res.status !== 204) throw httpError('delete', res.status, text)
  })
}

export interface OffsiteEntry {
  /** Full key (prefix included). */
  key: string
  name: string
  bytes: number
  lastChanged: string | null
  isDirectory: boolean
}

/** List a folder (non-recursive). A folder that does not exist lists as empty. */
export async function listObjects(dirKey: string, cfgIn?: OffsiteConfig | null): Promise<OffsiteEntry[]> {
  const cfg = requireConfig(cfgIn)
  const dir = dirKey.split('/').filter(Boolean).join('/')
  const url = objectUrl(cfg, dir, true)
  return withRetries(cfg, async () => {
    const res = await request(cfg, 'GET', url, { headers: { Accept: 'application/json' } })
    const text = await drain(res.body, 16 * 1024 * 1024)
    if (res.status === 404) return []
    if (res.status !== 200) throw httpError('list', res.status, text)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new OffsiteHttpError('Off-site list returned something that is not JSON', res.status, true)
    }
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && typeof (o as { ObjectName?: unknown }).ObjectName === 'string')
      .map((o) => ({
        key: dir ? `${dir}/${o.ObjectName as string}` : (o.ObjectName as string),
        name: o.ObjectName as string,
        bytes: Number(o.Length) || 0,
        lastChanged: typeof o.LastChanged === 'string' ? o.LastChanged : null,
        isDirectory: o.IsDirectory === true,
      }))
  })
}

/** The object's entry when it exists, else null. */
export async function statObject(key: string, cfgIn?: OffsiteConfig | null): Promise<OffsiteEntry | null> {
  const parts = key.split('/').filter(Boolean)
  const name = parts.pop()
  if (!name) return null
  const entries = await listObjects(parts.join('/'), cfgIn)
  return entries.find((e) => e.name === name && !e.isDirectory) ?? null
}

export async function objectExists(key: string, cfgIn?: OffsiteConfig | null): Promise<boolean> {
  return (await statObject(key, cfgIn)) !== null
}

/** SHA-256 (uppercase hex) and length of a stream. */
export async function hashStream(stream: Readable): Promise<{ sha256: string; size: number }> {
  const h = createHash('sha256')
  let size = 0
  for await (const c of stream) {
    const b = typeof c === 'string' ? Buffer.from(c) : (c as Buffer)
    h.update(b)
    size += b.length
  }
  return { sha256: h.digest('hex').toUpperCase(), size }
}

/**
 * Cheap health probe for status pages: list the prefix folder. Never throws;
 * the message is safe to show an operator.
 */
export async function probeOffsite(cfgIn?: OffsiteConfig | null): Promise<{ ok: boolean; detail: string }> {
  const cfg = cfgIn ?? offsiteConfig()
  if (!cfg) return { ok: false, detail: 'Not configured.' }
  try {
    await listObjects(cfg.prefix, withOverrides(cfg, { retries: 1, timeoutMs: 10_000 }))
    return { ok: true, detail: `Zone ${cfg.zone} reachable at ${cfg.host}.` }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'Unreachable' }
  }
}
