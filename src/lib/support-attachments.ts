/**
 * src/lib/support-attachments.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Files attached to support messages (customers and staff).
 *
 * Rules:
 *   - Allowed: png, jpg, webp, gif, pdf, txt/log, zip. At most 10 MB each and
 *     5 per message (50 per ticket).
 *   - The type is decided by the file's own bytes (magic numbers), never by
 *     the browser's Content-Type. The file name's extension must agree with
 *     what the bytes are, so a PNG called "page.html" is refused rather than
 *     saved to someone's disk as an HTML file. Text files must be UTF-8
 *     without control characters and must not look like HTML/SVG/XML markup.
 *   - Bytes are stored under <STORAGE_ROOT>/support-attachments/ with a
 *     random server-generated name (mode 0600), outside any web root. The
 *     user's file name is only ever a display label.
 *   - Downloads go through /api/support/attachments/[id], which checks that
 *     the ticket belongs to the caller (or the caller is an operator) and
 *     that the message is not an internal note, and always answers with
 *     Content-Disposition: attachment + nosniff. Only the allowlisted types
 *     can ever be served, so SVG/HTML never render inline.
 * ════════════════════════════════════════════════════════════════════════════
 */
import crypto from 'crypto'
import path from 'path'
import { promises as fs } from 'fs'
import { db } from '@/lib/db'
import { rateLimit } from '@/lib/rate-limit'
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_MESSAGE } from '@/lib/support-attachment-limits'

export { ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_MESSAGE }
export const ATTACHMENTS_PER_TICKET = 50
/** Largest multipart body a message with attachments may declare. */
export const ATTACHMENT_REQUEST_MAX_BYTES = ATTACHMENTS_PER_MESSAGE * ATTACHMENT_MAX_BYTES + 1024 * 1024
/** Upload requests (each with up to 5 files) per user per window. */
export const UPLOAD_LIMIT = { customer: 10, staff: 60, windowMs: 10 * 60_000 }

export class AttachmentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 413 | 429 = 400,
    readonly retryAfter?: number
  ) {
    super(message)
    this.name = 'AttachmentError'
  }
}

interface FileType {
  mime: string
  /** Extensions (lower case, no dot) a file of this type may carry. */
  ext: string[]
  image: boolean
}

const TYPES = {
  png: { mime: 'image/png', ext: ['png'], image: true },
  jpeg: { mime: 'image/jpeg', ext: ['jpg', 'jpeg'], image: true },
  gif: { mime: 'image/gif', ext: ['gif'], image: true },
  webp: { mime: 'image/webp', ext: ['webp'], image: true },
  pdf: { mime: 'application/pdf', ext: ['pdf'], image: false },
  zip: { mime: 'application/zip', ext: ['zip'], image: false },
  text: { mime: 'text/plain', ext: ['txt', 'log'], image: false },
} satisfies Record<string, FileType>

/** Every MIME type the download route may ever send. */
export const SERVABLE_MIME_TYPES: ReadonlySet<string> = new Set(Object.values(TYPES).map((t) => t.mime))

export function isImageMime(mime: string): boolean {
  return Object.values(TYPES).some((t) => t.image && t.mime === mime)
}

const startsWith = (b: Uint8Array, sig: number[], offset = 0) =>
  b.length >= offset + sig.length && sig.every((v, i) => b[offset + i] === v)
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))

/** Plain UTF-8 text that is not markup a browser could render. */
function isSafeText(b: Uint8Array): boolean {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    return false
  }
  // NUL and other C0 controls (except tab, LF, FF, CR) and DEL mean binary.
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) return false
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 512).toLowerCase()
  if (/^<(!doctype|html|head|body|svg|\?xml|script|iframe|object|embed|!--)/.test(head)) return false
  // An SVG or HTML root anywhere near the top is markup, whatever it is called.
  if (/<svg[\s>]|<html[\s>]|<script[\s>]/.test(head)) return false
  return true
}

/** The type the bytes really are, or null when not allowed. */
export function detectFileType(b: Uint8Array): FileType | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return TYPES.png
  if (startsWith(b, [0xff, 0xd8, 0xff])) return TYPES.jpeg
  if (startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a'))) return TYPES.gif
  if (startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8)) return TYPES.webp
  if (startsWith(b, ascii('%PDF-'))) return TYPES.pdf
  // Local file header, or an empty archive's end-of-central-directory record.
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06])) return TYPES.zip
  if (b.length > 0 && isSafeText(b)) return TYPES.text
  return null
}

/**
 * A display name that is safe in a header and on any file system: no path,
 * no control or reserved characters, bounded length, extension kept.
 */
export function sanitizeFilename(raw: string, fallbackExt = 'bin'): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  let name = base
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[<>:"|?*;`'$%\\/]/g, '_')
    // Bidi overrides can disguise "gpj.exe" as "exe.jpg".
    .replace(/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (!name) name = `attachment.${fallbackExt}`
  if (name.length > 120) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : ''
    name = name.slice(0, 120 - ext.length) + ext
  }
  return name
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export interface IncomingFile {
  name: string
  bytes: Uint8Array
}

export interface CheckedFile {
  filename: string
  mimeType: string
  sizeBytes: number
  bytes: Uint8Array
  sha256: string
}

const LIMIT_MB = Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)

/** Validate one file. Throws AttachmentError with a message for the user. */
export function checkFile(file: IncomingFile): CheckedFile {
  const shown = sanitizeFilename(file.name)
  if (file.bytes.length === 0) throw new AttachmentError(`"${shown}" is empty.`)
  if (file.bytes.length > ATTACHMENT_MAX_BYTES) throw new AttachmentError(`"${shown}" is larger than ${LIMIT_MB} MB.`, 413)
  const type = detectFileType(file.bytes)
  if (!type) {
    throw new AttachmentError(`"${shown}" is not an allowed file type. Attach images (PNG, JPG, WebP, GIF), PDF, text/log or ZIP files.`)
  }
  const ext = extensionOf(shown)
  if (!type.ext.includes(ext)) {
    throw new AttachmentError(`"${shown}" does not match its contents (it is a ${type.ext[0].toUpperCase()} file). Rename it to .${type.ext[0]} and try again.`)
  }
  return {
    filename: shown,
    mimeType: type.mime,
    sizeBytes: file.bytes.length,
    bytes: file.bytes,
    sha256: crypto.createHash('sha256').update(file.bytes).digest('hex'),
  }
}

/** Validate a message's files: count first, then each one. */
export function checkFiles(files: IncomingFile[]): CheckedFile[] {
  if (files.length > ATTACHMENTS_PER_MESSAGE) {
    throw new AttachmentError(`You can attach up to ${ATTACHMENTS_PER_MESSAGE} files per message.`)
  }
  return files.map(checkFile)
}

/**
 * Read the files of a multipart form without trusting it: refuses too many
 * files or an oversized one before buffering its bytes.
 */
export async function readFormFiles(form: FormData, field = 'files'): Promise<IncomingFile[]> {
  const entries = form.getAll(field).filter((v): v is File => typeof v === 'object' && v !== null && 'arrayBuffer' in v)
  if (entries.length > ATTACHMENTS_PER_MESSAGE) {
    throw new AttachmentError(`You can attach up to ${ATTACHMENTS_PER_MESSAGE} files per message.`)
  }
  const out: IncomingFile[] = []
  for (const f of entries) {
    if (f.size > ATTACHMENT_MAX_BYTES) throw new AttachmentError(`"${sanitizeFilename(f.name)}" is larger than ${LIMIT_MB} MB.`, 413)
    out.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })
  }
  return out
}

/** Per-user upload throttle (in addition to the per-route request limit). */
export function checkUploadRate(userId: string, staff: boolean): void {
  const r = rateLimit({
    key: `support-attachments:${userId}`,
    limit: staff ? UPLOAD_LIMIT.staff : UPLOAD_LIMIT.customer,
    windowMs: UPLOAD_LIMIT.windowMs,
  })
  if (!r.success) {
    const retryAfter = Math.max(1, Math.ceil((r.resetAt - Date.now()) / 1000))
    throw new AttachmentError('You are uploading files too quickly. Please wait a few minutes and try again.', 429, retryAfter)
  }
}

// ─── Storage ───────────────────────────────────────────────────────────────

/** Read per call so tests (and a late STORAGE_ROOT) get the right place. */
export function attachmentsDir(): string {
  return path.join(process.env.STORAGE_ROOT || path.join(process.cwd(), 'storage'), 'support-attachments')
}

const STORAGE_NAME = /^[0-9a-f]{2}\/[0-9a-f]{40}$/

/** Absolute path for a stored name; refuses anything that is not ours. */
export function resolveStoragePath(storagePath: string): string {
  if (!STORAGE_NAME.test(storagePath)) throw new AttachmentError('Attachment not found', 404)
  return path.join(attachmentsDir(), ...storagePath.split('/'))
}

/** Write the files under random names. Returns their storage paths in order. */
export async function writeFiles(files: CheckedFile[]): Promise<string[]> {
  const written: string[] = []
  try {
    for (const f of files) {
      const name = crypto.randomBytes(20).toString('hex')
      const rel = `${name.slice(0, 2)}/${name}`
      const abs = resolveStoragePath(rel)
      await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o700 })
      await fs.writeFile(abs, f.bytes, { flag: 'wx', mode: 0o600 })
      written.push(rel)
    }
    return written
  } catch (err) {
    await removeFiles(written)
    throw err
  }
}

/** Best-effort removal (a file already gone is fine). */
export async function removeFiles(storagePaths: string[]): Promise<void> {
  await Promise.all(
    storagePaths.map((p) =>
      fs.unlink(resolveStoragePath(p)).catch((err: NodeJS.ErrnoException) => {
        if (err?.code !== 'ENOENT') console.error('[support-attachments] could not delete a file:', err?.code ?? err)
      })
    )
  )
}

export async function readStoredFile(storagePath: string): Promise<Buffer> {
  try {
    return await fs.readFile(resolveStoragePath(storagePath))
  } catch (err) {
    if (err instanceof AttachmentError) throw err
    throw new AttachmentError('Attachment not found', 404)
  }
}

/**
 * Delete every attachment of a ticket: files first, then rows. There is no
 * ticket deletion in the panel today; whatever deletes a ticket must call
 * this (cascading rows alone would leave the files on disk).
 */
export async function purgeTicketAttachments(ticketId: string): Promise<number> {
  const rows = await db.ticketAttachment.findMany({ where: { ticketId }, select: { id: true, storagePath: true } })
  await removeFiles(rows.map((r) => r.storagePath))
  await db.ticketAttachment.deleteMany({ where: { ticketId } })
  return rows.length
}

// ─── Views ─────────────────────────────────────────────────────────────────

export interface AttachmentView {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  isImage: boolean
  url: string
}

export function attachmentView(a: { id: string; filename: string; mimeType: string; sizeBytes: number }): AttachmentView {
  return {
    id: a.id,
    filename: a.filename,
    mimeType: a.mimeType,
    sizeBytes: Number(a.sizeBytes),
    isImage: isImageMime(a.mimeType),
    url: `/api/support/attachments/${a.id}`,
  }
}

/** RFC 6266 Content-Disposition, always "attachment". */
export function contentDisposition(filename: string): string {
  const asciiName = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}
