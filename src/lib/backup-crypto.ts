/**
 * Streaming encryption for backups stored off-site.
 *
 * Every archive leaves this server encrypted with AES-256-GCM under
 * BACKUP_ENCRYPTION_KEY (32 bytes: 64 hex characters, or base64). The key is
 * independent of ENCRYPTION_KEY, so it can be kept offline as well: WITHOUT IT
 * THE OFF-SITE COPIES CANNOT BE READ. Store it in the password manager, not
 * only in /opt/apsamo/.env (which is itself inside the system backups).
 *
 * Format "APSENC1" — chunked AEAD in the STREAM construction (Hoang, Reyhanitabar,
 * Rogaway, Vizár 2015), as used by age / Tink streaming AEAD:
 *
 *   header (22 bytes)
 *     0..5    magic "APSENC"
 *     6       version 0x01
 *     7..10   chunk size, uint32 big-endian (plaintext bytes per chunk)
 *     11..14  key id: first 4 bytes of SHA-256(key) — tells "wrong key" from "corrupt"
 *     15..21  nonce prefix, 7 random bytes (new for every file)
 *   then chunks, each = AES-256-GCM(plaintext chunk) || 16-byte tag
 *     nonce = prefix(7) || chunk index uint32 BE (4) || last flag (1: 0x01 on the final chunk)
 *     AAD   = the 22-byte header
 *   Every chunk but the last holds exactly `chunk size` plaintext bytes; the
 *   last holds 1..chunk size bytes and is always present (an empty file is
 *   one empty last chunk).
 *
 * Guarantees: each chunk is authenticated before any of its plaintext is
 * released; reordering, dropping, duplicating or altering chunks, swapping in
 * a chunk from another file, editing the header, and truncation (the last
 * flag) all fail decryption. Encrypted size = 22 + n + 16 × max(1, ⌈n / chunk⌉).
 *
 * Decrypt from the command line (operator recovery without the panel):
 *   bun scripts/offsite-upload.ts --decrypt <file.enc> <out>
 *
 * Opt-out: BACKUP_ENCRYPTION=off (owner's choice) uploads plain files with
 * their natural names. Readers never assume either form: they detect each
 * object (APSENC magic, or a stored name ending in ".enc") with
 * createAutoDecryptStream, so a history of mixed .enc and plain objects reads.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'

export const MAGIC = Buffer.from('APSENC', 'ascii')
export const VERSION = 1
export const HEADER_LEN = 22
export const TAG_LEN = 16
export const DEFAULT_CHUNK = 1024 * 1024
/** Refuse headers that ask for absurd chunk sizes (memory). */
const MAX_CHUNK = 16 * 1024 * 1024

export class BackupKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupKeyError'
  }
}

export class BackupDecryptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupDecryptError'
  }
}

/** Parse a 32-byte key from hex (64 chars) or base64 (44 chars). */
export function parseBackupKey(raw: string): Buffer {
  const v = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex')
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(v)) {
    const b = Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    if (b.length === 32) return b
  }
  throw new BackupKeyError('BACKUP_ENCRYPTION_KEY must be 32 bytes: 64 hex characters or base64.')
}

/**
 * The backup key from the environment, or null when unset. An invalid value
 * throws (a typo must not silently disable off-site copies).
 */
export function backupEncryptionKey(): Buffer | null {
  const raw = (process.env.BACKUP_ENCRYPTION_KEY || '').trim()
  if (!raw) return null
  return parseBackupKey(raw)
}

/** Is a usable key configured? Never throws. */
export function backupKeyState(): 'ok' | 'missing' | 'invalid' {
  try {
    return backupEncryptionKey() ? 'ok' : 'missing'
  } catch {
    return 'invalid'
  }
}

export function keyId(key: Buffer): Buffer {
  return createHash('sha256').update(key).digest().subarray(0, 4)
}

/** Encrypted size for n plaintext bytes. */
export function encryptedSize(plainBytes: number, chunk = DEFAULT_CHUNK): number {
  return HEADER_LEN + plainBytes + TAG_LEN * Math.max(1, Math.ceil(plainBytes / chunk))
}

function nonceFor(prefix: Buffer, index: number, last: boolean): Buffer {
  const n = Buffer.alloc(12)
  prefix.copy(n, 0, 0, 7)
  n.writeUInt32BE(index, 7)
  n[11] = last ? 1 : 0
  return n
}

function checkKey(key: Buffer) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new BackupKeyError('Backup encryption key must be 32 bytes.')
}

export interface EncryptOptions {
  chunkSize?: number
  /**
   * Fixed nonce prefix. Only for re-encrypting the SAME plaintext twice (once
   * to compute the upload checksum, once to upload); never reuse across files.
   */
  noncePrefix?: Buffer
}

/** Transform: plaintext in, APSENC1 out. */
export function createEncryptStream(key: Buffer, opts: EncryptOptions = {}): Transform {
  checkKey(key)
  const chunk = opts.chunkSize ?? DEFAULT_CHUNK
  if (!Number.isInteger(chunk) || chunk < 1 || chunk > MAX_CHUNK) throw new Error('Invalid chunk size')
  const prefix = opts.noncePrefix ?? randomBytes(7)
  if (prefix.length !== 7) throw new Error('Nonce prefix must be 7 bytes')
  const header = Buffer.alloc(HEADER_LEN)
  MAGIC.copy(header, 0)
  header[6] = VERSION
  header.writeUInt32BE(chunk, 7)
  keyId(key).copy(header, 11)
  prefix.copy(header, 15)

  let index = 0
  let pending: Buffer[] = []
  let pendingLen = 0
  let headerSent = false

  const seal = (plain: Buffer, last: boolean): Buffer => {
    if (index > 0xffffffff) throw new Error('File too large for this format')
    const c = createCipheriv('aes-256-gcm', key, nonceFor(prefix, index++, last))
    c.setAAD(header)
    const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
    return out
  }

  return new Transform({
    transform(data: Buffer, _enc, cb: TransformCallback) {
      try {
        if (!headerSent) {
          this.push(header)
          headerSent = true
        }
        pending.push(data)
        pendingLen += data.length
        // Emit full chunks only while MORE data than one chunk is buffered:
        // the final chunk must be held back so it can carry the last flag.
        if (pendingLen > chunk) {
          let buf = Buffer.concat(pending)
          while (buf.length > chunk) {
            this.push(seal(buf.subarray(0, chunk), false))
            buf = buf.subarray(chunk)
          }
          pending = [buf]
          pendingLen = buf.length
        }
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
    flush(cb: TransformCallback) {
      try {
        if (!headerSent) this.push(header)
        this.push(seal(Buffer.concat(pending), true))
        pending = []
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
  })
}

/**
 * The APSENC1 reader as a synchronous state machine: update() takes any
 * slice of the sealed bytes and emits each plaintext chunk as soon as it is
 * authenticated; final() checks and returns the last chunk. Throws BackupDecryptError on
 * any tampering. Shared by the plain and the auto-detecting decrypt streams.
 */
function decryptor(key: Buffer) {
  checkKey(key)
  let header: Buffer | null = null
  let prefix: Buffer
  let frame = 0
  let buf: Buffer = Buffer.alloc(0)
  let index = 0

  const open = (sealed: Buffer, last: boolean): Buffer => {
    const d = createDecipheriv('aes-256-gcm', key, nonceFor(prefix, index++, last))
    d.setAAD(header!)
    d.setAuthTag(sealed.subarray(sealed.length - TAG_LEN))
    try {
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG_LEN)), d.final()])
    } catch {
      throw new BackupDecryptError(
        last
          ? 'Backup failed authentication (altered, or truncated) — it cannot be trusted.'
          : 'Backup failed authentication (altered or corrupted data).'
      )
    }
  }

  const readHeader = (h: Buffer) => {
    if (!h.subarray(0, 6).equals(MAGIC)) throw new BackupDecryptError('Not an encrypted Apsamo backup (bad magic).')
    if (h[6] !== VERSION) throw new BackupDecryptError(`Unsupported backup format version ${h[6]}.`)
    const chunk = h.readUInt32BE(7)
    if (chunk < 1 || chunk > MAX_CHUNK) throw new BackupDecryptError('Invalid chunk size in backup header.')
    if (!h.subarray(11, 15).equals(keyId(key))) {
      throw new BackupDecryptError('This backup was encrypted with a different BACKUP_ENCRYPTION_KEY.')
    }
    header = Buffer.from(h)
    prefix = h.subarray(15, 22)
    frame = chunk + TAG_LEN
  }

  return {
    update(data: Buffer, emit: (plain: Buffer) => void): void {
      buf = buf.length ? Buffer.concat([buf, data]) : data
      if (!header) {
        if (buf.length < HEADER_LEN) return
        readHeader(buf.subarray(0, HEADER_LEN))
        buf = buf.subarray(HEADER_LEN)
      }
      // Strictly more than one frame buffered → the first one is not the last.
      while (buf.length > frame) {
        emit(open(buf.subarray(0, frame), false))
        buf = buf.subarray(frame)
      }
    },
    final(): Buffer {
      if (!header) throw new BackupDecryptError('Encrypted backup is truncated (no header).')
      if (buf.length < TAG_LEN) throw new BackupDecryptError('Encrypted backup is truncated.')
      const last = open(buf, true)
      buf = Buffer.alloc(0)
      return last
    },
  }
}

/** Transform: APSENC1 in, plaintext out. Errors (BackupDecryptError) on any tampering. */
export function createDecryptStream(key: Buffer): Transform {
  const d = decryptor(key)
  return new Transform({
    transform(data: Buffer, _enc, cb: TransformCallback) {
      try {
        d.update(data, (c) => this.push(c))
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
    flush(cb: TransformCallback) {
      try {
        this.push(d.final())
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
  })
}

// ── Encryption on / off (BACKUP_ENCRYPTION) ─────────────────────────────

export type BackupEncryptionMode = 'on' | 'off'

/**
 * BACKUP_ENCRYPTION: "off" stores off-site copies as plain files (the owner's
 * explicit choice: anyone with the storage zone password can read them).
 * Anything else, empty included, is "on" — a typo never turns encryption off.
 */
export function backupEncryptionMode(): BackupEncryptionMode {
  return (process.env.BACKUP_ENCRYPTION || '').trim().toLowerCase() === 'off' ? 'off' : 'on'
}

/** Do these leading bytes start an APSENC backup? */
export function isEncryptedHeader(head: Buffer): boolean {
  return head.length >= MAGIC.length && head.subarray(0, MAGIC.length).equals(MAGIC)
}

export const MISSING_KEY_FOR_ENCRYPTED =
  'This backup is encrypted, but BACKUP_ENCRYPTION_KEY is not set: put the key that encrypted it in .env to read it.'

export interface AutoDecryptOptions {
  /**
   * Treat the object as encrypted whatever its first bytes (its stored name
   * ends in ".enc"): a damaged .enc object then fails loudly instead of being
   * passed through as if it were a plain file.
   */
  encrypted?: boolean
}

/**
 * Transform that decrypts APSENC1 input and passes anything else through
 * untouched, deciding from the first bytes (or opts.encrypted). The key is
 * resolved only when an encrypted object is met; without one the stream fails
 * with a BackupKeyError that names BACKUP_ENCRYPTION_KEY.
 */
export function createAutoDecryptStream(key: Buffer | null | (() => Buffer | null), opts: AutoDecryptOptions = {}): Transform {
  let mode: 'pending' | 'plain' | 'encrypted' = 'pending'
  let head: Buffer[] = []
  let headLen = 0
  let d: ReturnType<typeof decryptor> | null = null

  const decide = (first: Buffer): 'plain' | 'encrypted' => {
    if (!opts.encrypted && !isEncryptedHeader(first)) return 'plain'
    const k = typeof key === 'function' ? key() : key
    if (!k) throw new BackupKeyError(MISSING_KEY_FOR_ENCRYPTED)
    d = decryptor(k)
    return 'encrypted'
  }

  return new Transform({
    transform(data: Buffer, _enc, cb: TransformCallback) {
      try {
        if (mode === 'plain') return cb(null, data)
        if (mode === 'pending') {
          head.push(data)
          headLen += data.length
          if (headLen < MAGIC.length) return cb()
          data = Buffer.concat(head)
          head = []
          mode = decide(data)
          if (mode === 'plain') return cb(null, data)
        }
        d!.update(data, (c) => this.push(c))
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
    flush(cb: TransformCallback) {
      try {
        if (mode === 'pending') {
          // Shorter than the magic: plain unless the name says otherwise.
          const all = Buffer.concat(head)
          mode = decide(all)
          if (mode === 'plain') {
            if (all.length) this.push(all)
            return cb()
          }
          d!.update(all, (c) => this.push(c))
        }
        if (mode === 'encrypted') this.push(d!.final())
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
  })
}

/** Decrypts when encrypted, else returns the bytes as they are (tests, small files). */
export async function maybeDecryptBuffer(key: Buffer | null, data: Buffer, opts: AutoDecryptOptions = {}): Promise<Buffer> {
  return collect(createAutoDecryptStream(key, opts), data)
}

/** Whole-buffer helpers (tests, small files). */
export async function encryptBuffer(key: Buffer, plain: Buffer, opts: EncryptOptions = {}): Promise<Buffer> {
  return collect(createEncryptStream(key, opts), plain)
}

export async function decryptBuffer(key: Buffer, sealed: Buffer): Promise<Buffer> {
  return collect(createDecryptStream(key), sealed)
}

function collect(t: Transform, input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = []
    t.on('data', (c: Buffer) => out.push(c))
    t.on('end', () => resolve(Buffer.concat(out)))
    t.on('error', reject)
    t.end(input)
  })
}
