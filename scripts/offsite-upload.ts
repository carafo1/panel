/**
 * scripts/offsite-upload.ts — store a backup in Bunny Storage (encrypted unless BACKUP_ENCRYPTION=off).
 * ════════════════════════════════════════════════════════════════════════════
 * Run from the install dir so .env is loaded (BUNNY_*, BACKUP_ENCRYPTION,
 * BACKUP_ENCRYPTION_KEY, DATABASE_URL):
 *
 *   cd /opt/apsamo && bun run scripts/offsite-upload.ts --kind system <archive.tar.gz>
 *   cd /opt/apsamo && bun run scripts/offsite-upload.ts --kind mail <dir-or-archive>
 *   cd /opt/apsamo && bun run scripts/offsite-upload.ts --backfill
 *   cd /opt/apsamo && bun run scripts/offsite-upload.ts --sweep
 *   bun run scripts/offsite-upload.ts --decrypt <file> <out>          (recovery, needs only the key)
 *
 *   --kind system   → <prefix>/system/<name>.enc         (<name> when BACKUP_ENCRYPTION=off)
 *   --kind mail     → <prefix>/mail/<name>.tar.gz.enc    (a directory is tarred first; no .enc when off)
 *   --decrypt       decrypts an APSENC file; a plain (unencrypted) file is copied as-is
 *   --force         upload again even if already stored
 *   --backfill      every local system archive, mailcow backup and website backup
 *                   not yet stored (first deploy); safe to re-run
 *   --sweep         one off-site sweep now (retries, retention)
 *
 * Idempotent: an archive already stored (recorded AND listed in Bunny with the
 * same size) is skipped. Each upload is recorded in OffsiteObject and shown in
 * Admin → Infrastructure → Backups. Exit codes: 0 ok / skipped, 1 upload
 * failed, 2 usage error, 3 off-site storage not configured, or encryption on
 * (the default) without a valid BACKUP_ENCRYPTION_KEY (also --decrypt of an
 * encrypted file without the key).
 * Never prints the storage key or the encryption key.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { open } from 'node:fs/promises'
import { backupEncryptionKey, createAutoDecryptStream, isEncryptedHeader, MAGIC } from '../src/lib/backup-crypto'
import { backfillOffsite, offsiteReadiness, runOffsiteSweep, uploadLocalPath } from '../src/lib/offsite-backups'

function usage(msg?: string): never {
  if (msg) console.error(msg)
  console.error(
    'usage: offsite-upload.ts --kind system|mail <path> [--force]\n' +
      '       offsite-upload.ts --backfill | --sweep\n' +
      '       offsite-upload.ts --decrypt <file> <out>'
  )
  process.exit(2)
}

async function main(argv: string[]): Promise<number> {
  const has = (f: string) => argv.includes(f)
  const val = (f: string) => {
    const i = argv.indexOf(f)
    return i > -1 ? argv[i + 1] : undefined
  }

  if (has('--decrypt')) {
    const [src, out] = [val('--decrypt'), argv[argv.indexOf('--decrypt') + 2]]
    if (!src || !out) usage('--decrypt needs <file> <out>')
    // Encrypted (APSENC header, or named .enc) → decrypt; plain → copy as-is.
    const fh = await open(src, 'r')
    const head = Buffer.alloc(MAGIC.length)
    const { bytesRead } = await fh.read(head, 0, head.length, 0).finally(() => fh.close())
    const encrypted = isEncryptedHeader(head.subarray(0, bytesRead)) || src.endsWith('.enc')
    const key = encrypted ? backupEncryptionKey() : null
    if (encrypted && !key) {
      console.error('This file is encrypted, but BACKUP_ENCRYPTION_KEY is not set.')
      return 3
    }
    await pipeline(createReadStream(src), createAutoDecryptStream(key, { encrypted }), createWriteStream(out, { mode: 0o600 }))
    console.log(encrypted ? `decrypted → ${out}` : `not encrypted; copied as-is → ${out}`)
    return 0
  }

  const ready = offsiteReadiness()
  if (!ready.ok) {
    console.error(`[offsite] ${ready.message}`)
    // Still record the attempt for a single upload, so the console shows it.
    if (has('--kind')) {
      const kind = val('--kind')
      const target = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--kind').pop()
      if ((kind === 'system' || kind === 'mail') && target) await uploadLocalPath(kind, target).catch(() => {})
    }
    return 3
  }

  if (has('--backfill')) {
    const s = await backfillOffsite((m) => console.log(m))
    console.log(
      `[offsite] backfill: system ${s.system.uploaded} uploaded / ${s.system.skipped} already stored / ${s.system.failed.length} failed; ` +
        `mail ${s.mail.uploaded}/${s.mail.skipped}/${s.mail.failed.length}; websites ${s.websites.uploaded}/${s.websites.skipped}/${s.websites.failed.length}; ` +
        `other website archives ${s.legacy.uploaded}/${s.legacy.skipped}/${s.legacy.failed.length}`
    )
    const failed = s.system.failed.length + s.mail.failed.length + s.websites.failed.length + s.legacy.failed.length
    return failed ? 1 : 0
  }

  if (has('--sweep')) {
    const s = await runOffsiteSweep()
    console.log('[offsite] sweep', JSON.stringify(s))
    return s.websites.failed ? 1 : 0
  }

  const kind = val('--kind')
  if (kind !== 'system' && kind !== 'mail') usage('--kind must be system or mail')
  const target = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--kind').pop()
  if (!target) usage('missing <path>')
  const r = await uploadLocalPath(kind, target, { force: has('--force') })
  console.log(`[offsite] ${r.ok ? (r.skipped ? 'already stored' : 'stored') : 'FAILED'}: ${r.key || target}${r.bytes ? ` (${r.bytes} bytes)` : ''}${r.ok ? '' : ` — ${r.message}`}`)
  return r.ok ? 0 : 1
}

// Importable by tests without running.
if (import.meta.main) {
  main(process.argv.slice(2))
    .then(async (code) => {
      const { db } = await import('../src/lib/db')
      await db.$disconnect().catch(() => {})
      process.exit(code)
    })
    .catch((err) => {
      console.error('[offsite] error:', err instanceof Error ? err.message : err)
      process.exit(1)
    })
}

export { main }
