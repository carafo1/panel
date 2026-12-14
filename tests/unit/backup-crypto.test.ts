/**
 * Streaming backup encryption (lib/backup-crypto, format APSENC1):
 * round trips at chunk boundaries, exact sizes, and every kind of tampering
 * — altered bytes, header edits, truncation, dropped / reordered chunks,
 * appended data, a different key — fails instead of producing plaintext.
 */
import { describe, it, expect } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  BackupDecryptError,
  createDecryptStream,
  createEncryptStream,
  decryptBuffer,
  encryptBuffer,
  encryptedSize,
  HEADER_LEN,
  parseBackupKey,
  TAG_LEN,
} from '@/lib/backup-crypto'

const key = randomBytes(32)
const CHUNK = 1024

async function streamRoundTrip(plain: Buffer, chunk = CHUNK, pieces = 7): Promise<Buffer> {
  // Feed odd-sized pieces so chunk boundaries never line up with writes.
  const parts: Buffer[] = []
  for (let i = 0; i < plain.length; i += pieces) parts.push(plain.subarray(i, i + pieces))
  const enc = Readable.from(parts).pipe(createEncryptStream(key, { chunkSize: chunk }))
  const sealed: Buffer[] = []
  for await (const c of enc) sealed.push(c as Buffer)
  const whole = Buffer.concat(sealed)
  expect(whole.length).toBe(encryptedSize(plain.length, chunk))
  const dec = Readable.from([whole.subarray(0, 5), whole.subarray(5, 900), whole.subarray(900)]).pipe(createDecryptStream(key))
  const out: Buffer[] = []
  for await (const c of dec) out.push(c as Buffer)
  return Buffer.concat(out)
}

describe('APSENC1 round trip', () => {
  for (const n of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 3 * CHUNK + 17]) {
    it(`restores ${n} bytes exactly`, async () => {
      const plain = randomBytes(n)
      expect((await streamRoundTrip(plain)).equals(plain)).toBe(true)
    })
  }

  it('uses the default 1 MiB chunk for a multi-megabyte file', async () => {
    const plain = randomBytes(2 * 1024 * 1024 + 333)
    const sealed = await encryptBuffer(key, plain)
    expect(sealed.length).toBe(encryptedSize(plain.length))
    expect((await decryptBuffer(key, sealed)).equals(plain)).toBe(true)
  })

  it('is deterministic for a fixed nonce prefix (checksum pass = upload pass) and random otherwise', async () => {
    const plain = randomBytes(5000)
    const prefix = randomBytes(7)
    const a = await encryptBuffer(key, plain, { chunkSize: CHUNK, noncePrefix: prefix })
    const b = await encryptBuffer(key, plain, { chunkSize: CHUNK, noncePrefix: prefix })
    expect(a.equals(b)).toBe(true)
    const c = await encryptBuffer(key, plain, { chunkSize: CHUNK })
    expect(c.equals(a)).toBe(false)
  })

  it('does not contain the plaintext', async () => {
    const plain = Buffer.from('DB_PASSWORD=hunter2 '.repeat(200))
    const sealed = await encryptBuffer(key, plain, { chunkSize: CHUNK })
    expect(sealed.includes(Buffer.from('hunter2'))).toBe(false)
  })
})

describe('APSENC1 tamper detection', () => {
  const plain = randomBytes(3 * CHUNK + 100)
  let sealed: Buffer
  const frame = CHUNK + TAG_LEN

  const fails = async (bad: Buffer, k = key) => {
    let err: unknown = null
    try {
      await decryptBuffer(k, bad)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(BackupDecryptError)
  }

  it('setup', async () => {
    sealed = await encryptBuffer(key, plain, { chunkSize: CHUNK })
  })

  it('a flipped ciphertext bit', async () => {
    const bad = Buffer.from(sealed)
    bad[HEADER_LEN + 10] ^= 1
    await fails(bad)
  })

  it('a flipped tag bit in the last chunk', async () => {
    const bad = Buffer.from(sealed)
    bad[bad.length - 1] ^= 0x80
    await fails(bad)
  })

  it('an edited header (chunk size / nonce prefix)', async () => {
    const bad = Buffer.from(sealed)
    bad[20] ^= 1 // nonce prefix byte
    await fails(bad)
  })

  it('truncation at a chunk boundary (last flag missing)', async () => {
    await fails(sealed.subarray(0, HEADER_LEN + 2 * frame))
  })

  it('truncation inside a chunk and a missing header', async () => {
    await fails(sealed.subarray(0, sealed.length - 5))
    await fails(sealed.subarray(0, 10))
  })

  it('reordered chunks', async () => {
    const h = sealed.subarray(0, HEADER_LEN)
    const c0 = sealed.subarray(HEADER_LEN, HEADER_LEN + frame)
    const c1 = sealed.subarray(HEADER_LEN + frame, HEADER_LEN + 2 * frame)
    const rest = sealed.subarray(HEADER_LEN + 2 * frame)
    await fails(Buffer.concat([h, c1, c0, rest]))
  })

  it('a dropped middle chunk', async () => {
    const h = sealed.subarray(0, HEADER_LEN + frame)
    const rest = sealed.subarray(HEADER_LEN + 2 * frame)
    await fails(Buffer.concat([h, rest]))
  })

  it('appended data', async () => {
    await fails(Buffer.concat([sealed, Buffer.alloc(TAG_LEN + 3)]))
  })

  it('a chunk spliced from another file under the same key', async () => {
    const other = await encryptBuffer(key, randomBytes(plain.length), { chunkSize: CHUNK })
    const bad = Buffer.from(sealed)
    other.copy(bad, HEADER_LEN, HEADER_LEN, HEADER_LEN + frame)
    await fails(bad)
  })

  it('the wrong key, named as such', async () => {
    let msg = ''
    try {
      await decryptBuffer(randomBytes(32), sealed)
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).toContain('different BACKUP_ENCRYPTION_KEY')
  })

  it('a stream that errors never released unauthenticated plaintext of the bad chunk', async () => {
    const bad = Buffer.from(sealed)
    bad[HEADER_LEN + frame + 3] ^= 1 // second chunk
    const dec = createDecryptStream(key)
    const got: Buffer[] = []
    dec.on('data', (c: Buffer) => got.push(c))
    await new Promise<void>((resolve) => {
      dec.on('error', () => resolve())
      dec.end(bad)
    })
    // Only the first (authentic) chunk came out.
    expect(Buffer.concat(got).equals(plain.subarray(0, CHUNK))).toBe(true)
  })
})

describe('parseBackupKey', () => {
  it('accepts 64 hex characters and 32-byte base64', () => {
    const k = randomBytes(32)
    expect(parseBackupKey(k.toString('hex')).equals(k)).toBe(true)
    expect(parseBackupKey(k.toString('base64')).equals(k)).toBe(true)
  })
  it('refuses anything else', () => {
    expect(() => parseBackupKey('short')).toThrow()
    expect(() => parseBackupKey('z'.repeat(64))).toThrow()
    expect(() => parseBackupKey(randomBytes(16).toString('base64'))).toThrow()
  })
})
