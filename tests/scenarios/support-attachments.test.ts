/**
 * Support ticket attachments: type checks by magic bytes, size and count
 * limits, storage outside the web root under random names, tenant isolation
 * on download, operator access (audited), internal-note privacy, safe
 * download headers, upload rate limiting and purge.
 */
import { describe, it, expect, beforeAll, afterAll, setDefaultTimeout } from 'bun:test'
import { createHash } from 'crypto'
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { db } from '@/lib/db'
import * as tickets from '@/app/api/support/tickets/route'
import * as ticket from '@/app/api/support/tickets/[id]/route'
import * as messages from '@/app/api/support/tickets/[id]/messages/route'
import * as download from '@/app/api/support/attachments/[id]/route'
import {
  ATTACHMENT_MAX_BYTES,
  attachmentsDir,
  purgeTicketAttachments,
  resolveStoragePath,
  sanitizeFilename,
} from '@/lib/support-attachments'
import { makeUser, params } from './helpers'

setDefaultTimeout(30_000)

// ─── Fixtures ──────────────────────────────────────────────────────────────

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4])
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0])
const GIF = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
const WEBP = new Uint8Array([...new TextEncoder().encode('RIFF'), 20, 0, 0, 0, ...new TextEncoder().encode('WEBPVP8 '), 0, 0])
const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n')
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 0, 0])
const LOG = new TextEncoder().encode('2026-12-09 10:00:01 ERROR upstream timed out\n2026-12-09 10:00:02 retrying\n')
const SVG = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')
const HTML = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(document.cookie)</script></html>')
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])

const file = (bytes: Uint8Array, name: string, type = 'application/octet-stream') => new File([bytes], name, { type })

let ipSeq = 0
const nextIp = () => `10.91.${++ipSeq & 255}.${(ipSeq >> 8) & 255}`

function multipart(token: string | null, path: string, fields: Record<string, string>, files: File[], headers: Record<string, string> = {}) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  for (const f of files) form.append('files', f, f.name)
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    body: form,
    headers: { 'x-forwarded-for': nextIp(), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  })
}

async function openTicket(token: string, files: File[], fields: Record<string, string> = {}) {
  const res = await tickets.POST(multipart(token, '/api/support/tickets', { subject: 'Screenshot of the error', body: 'See attached', category: 'technical', ...fields }, files))
  return { status: res.status, data: await res.json(), headers: res.headers }
}

async function replyWith(token: string, id: string, files: File[], fields: Record<string, string> = {}) {
  const res = await messages.POST(multipart(token, `/api/support/tickets/${id}/messages`, { body: 'here', ...fields }, files), params({ id }))
  return { status: res.status, data: await res.json(), headers: res.headers }
}

const getTicket = async (token: string, id: string) =>
  (await ticket.GET(new Request(`http://localhost/api/support/tickets/${id}`, { headers: { Authorization: `Bearer ${token}` } }), params({ id }))).json()

const fetchAttachment = (token: string | null, id: string) =>
  download.GET(
    new Request(`http://localhost/api/support/attachments/${id}`, {
      headers: { 'x-forwarded-for': nextIp(), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }),
    params({ id })
  )

const storedFiles = () => {
  const dir = attachmentsDir()
  if (!existsSync(dir)) return [] as string[]
  return readdirSync(dir).flatMap((sub) => readdirSync(join(dir, sub)).map((f) => `${sub}/${f}`))
}

// ─── Setup ─────────────────────────────────────────────────────────────────

const prevStorageRoot = process.env.STORAGE_ROOT
let storage = ''
beforeAll(() => {
  storage = mkdtempSync(join(tmpdir(), 'apsamo-attachments-'))
  process.env.STORAGE_ROOT = storage
})
afterAll(() => {
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT
  else process.env.STORAGE_ROOT = prevStorageRoot
  try {
    rmSync(storage, { recursive: true, force: true })
  } catch {
    /* Windows may hold a handle briefly */
  }
})

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('support attachments: upload', () => {
  it('a customer opens a ticket with every allowed type; bytes are stored under random names outside the web root', async () => {
    const c = await makeUser('att-types')
    const res = await openTicket(c.token, [
      file(PNG, 'screen.png', 'text/html'), // the browser's type is ignored
      file(JPG, 'photo.JPG'),
      file(GIF, 'anim.gif'),
      file(WEBP, 'shot.webp'),
      file(PDF, 'invoice.pdf'),
    ])
    expect(res.status).toBe(201)
    const id = res.data.ticket.id

    const t = (await getTicket(c.token, id)).ticket
    const atts = t.messages[0].attachments
    expect(atts.map((a: { mimeType: string }) => a.mimeType)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'])
    expect(atts.map((a: { isImage: boolean }) => a.isImage)).toEqual([true, true, true, true, false])
    expect(atts[0].sizeBytes).toBe(PNG.length)
    expect(atts[0].url).toBe(`/api/support/attachments/${atts[0].id}`)
    // Storage details never reach the client.
    expect(JSON.stringify(t)).not.toContain('storagePath')

    const rows = await db.ticketAttachment.findMany({ where: { ticketId: id }, orderBy: { createdAt: 'asc' } })
    expect(rows).toHaveLength(5)
    for (const r of rows) {
      expect(r.storagePath).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{40}$/)
      expect(r.uploaderId).toBe(c.id)
      expect(r.messageId).toBe(t.messages[0].id)
      const abs = resolveStoragePath(r.storagePath)
      expect(abs.startsWith(join(storage, 'support-attachments'))).toBe(true)
      expect(readFileSync(abs).length).toBe(r.sizeBytes)
    }
    expect(rows[0].sha256).toBe(createHash('sha256').update(PNG).digest('hex'))
    expect(storedFiles().some((f) => f.includes('screen'))).toBe(false)

    // A second message: zip and log files are fine too.
    const r2 = await replyWith(c.token, id, [file(ZIP, 'site.zip'), file(LOG, 'error.log'), file(LOG, 'notes.txt')])
    expect(r2.status).toBe(201)
    expect(r2.data.message.attachments.map((a: { mimeType: string }) => a.mimeType)).toEqual(['application/zip', 'text/plain', 'text/plain'])
  })

  it('refuses files whose bytes are not an allowed type, or do not match their name — and stores nothing', async () => {
    const c = await makeUser('att-refuse')
    const { data } = await openTicket(c.token, [])
    const id = data.ticket.id
    const before = { rows: await db.ticketAttachment.count(), files: storedFiles().length, msgs: await db.supportMessage.count({ where: { ticketId: id } }) }

    const cases: Array<[Uint8Array, string]> = [
      [EXE, 'setup.pdf'], // an executable pretending to be a PDF
      [EXE, 'tool.exe'],
      [SVG, 'logo.svg'],
      [SVG, 'logo.txt'], // markup is refused even as "text"
      [HTML, 'page.log'],
      [HTML, 'page.html'],
      [PNG, 'image.html'], // real PNG, but would be saved as .html
      [PDF, 'doc.png'], // mismatch
      [LOG, 'notes.png'], // text called .png
      [new Uint8Array([0x41, 0x00, 0x42]), 'binary.txt'], // NUL byte: not text
      [new Uint8Array([]), 'empty.png'],
    ]
    for (const [bytes, name] of cases) {
      const r = await replyWith(c.token, id, [file(bytes, name, 'image/png')])
      expect({ name, status: r.status }).toEqual({ name, status: 400 })
      expect(typeof r.data.error).toBe('string')
    }
    // One bad file refuses the whole message, good files included.
    const mixed = await replyWith(c.token, id, [file(PNG, 'ok.png'), file(SVG, 'bad.svg')])
    expect(mixed.status).toBe(400)

    expect(await db.ticketAttachment.count()).toBe(before.rows)
    expect(storedFiles().length).toBe(before.files)
    expect(await db.supportMessage.count({ where: { ticketId: id } })).toBe(before.msgs)
  })

  it('enforces 10 MB per file, 5 files per message and the declared body size', async () => {
    const c = await makeUser('att-limits')
    const { data } = await openTicket(c.token, [])
    const id = data.ticket.id

    const big = new Uint8Array(ATTACHMENT_MAX_BYTES + 1)
    big.set(PDF)
    expect((await replyWith(c.token, id, [file(big, 'huge.pdf')])).status).toBe(413)

    const exact = new Uint8Array(ATTACHMENT_MAX_BYTES)
    exact.set(PDF)
    expect((await replyWith(c.token, id, [file(exact, 'max.pdf')])).status).toBe(201)

    const six = Array.from({ length: 6 }, (_, i) => file(PNG, `s${i}.png`))
    const r6 = await replyWith(c.token, id, six)
    expect(r6.status).toBe(400)
    expect(r6.data.error).toContain('5')

    // A body declaring more than 5 × 10 MB is refused before it is read.
    const declared = await messages.POST(
      multipart(c.token, `/api/support/tickets/${id}/messages`, { body: 'x' }, [file(PNG, 'a.png')], { 'content-length': String(60 * 1024 * 1024) }),
      params({ id })
    )
    expect(declared.status).toBe(413)
  })

  it('sanitises file names and allows a file-only reply, but not an empty one', async () => {
    const c = await makeUser('att-names')
    const { data } = await openTicket(c.token, [])
    const id = data.ticket.id
    const r = await replyWith(c.token, id, [file(PNG, '../../etc/<b>"evil"</b>\u202Egnp.png')], { body: '' })
    expect(r.status).toBe(201)
    const name = r.data.message.attachments[0].filename as string
    expect(name).not.toMatch(/[\\/<>"\u202e]/)
    expect(name.endsWith('.png')).toBe(true)
    expect(r.data.message.body).toBe('')

    const empty = await messages.POST(
      new Request(`http://localhost/api/support/tickets/${id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body: '' }),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}`, 'x-forwarded-for': nextIp() },
      }),
      params({ id })
    )
    expect(empty.status).toBe(400)

    expect(sanitizeFilename('')).toBe('attachment.bin')
    expect(sanitizeFilename('C:\\Users\\me\\report.pdf')).toBe('report.pdf')
    expect(sanitizeFilename(`${'a'.repeat(300)}.log`)).toHaveLength(120)
    expect(sanitizeFilename(`${'a'.repeat(300)}.log`).endsWith('.log')).toBe(true)
  })

  it('a customer cannot attach to someone else’s ticket', async () => {
    const alice = await makeUser('att-own-a')
    const bob = await makeUser('att-own-b')
    const { data } = await openTicket(alice.token, [])
    const r = await replyWith(bob.token, data.ticket.id, [file(PNG, 'x.png')])
    expect(r.status).toBe(404)
    expect(await db.ticketAttachment.count({ where: { ticketId: data.ticket.id } })).toBe(0)
  })

  it('rate-limits uploads per user with Retry-After', async () => {
    const c = await makeUser('att-rate')
    const { data } = await openTicket(c.token, [file(PNG, 'first.png')]) // 1 upload
    const id = data.ticket.id
    let last = { status: 0, headers: new Headers() }
    for (let i = 0; i < 10; i++) last = await replyWith(c.token, id, [file(PNG, `p${i}.png`)])
    expect(last.status).toBe(429)
    expect(Number(last.headers.get('Retry-After'))).toBeGreaterThan(0)
    // Text-only replies are not throttled by the upload limit.
    expect((await replyWith(c.token, id, [], { body: 'still here' })).status).toBe(201)
  })
})

describe('support attachments: download', () => {
  it('only the ticket owner and operators can download; safe headers; operator downloads are audited', async () => {
    const alice = await makeUser('att-dl-a')
    const bob = await makeUser('att-dl-b')
    const admin = await makeUser('att-dl-admin', 'admin')
    const { data } = await openTicket(alice.token, [file(PNG, 'shot.png'), file(LOG, 'app.log')])
    const [png, log] = (await getTicket(alice.token, data.ticket.id)).ticket.messages[0].attachments

    expect((await fetchAttachment(null, png.id)).status).toBe(401)
    expect((await fetchAttachment(bob.token, png.id)).status).toBe(404)
    expect((await fetchAttachment(alice.token, 'does-not-exist')).status).toBe(404)

    const own = await fetchAttachment(alice.token, png.id)
    expect(own.status).toBe(200)
    expect(own.headers.get('Content-Type')).toBe('image/png')
    expect(own.headers.get('Content-Disposition')).toStartWith('attachment;')
    expect(own.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(own.headers.get('Content-Security-Policy')).toContain('sandbox')
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(PNG)

    const text = await fetchAttachment(alice.token, log.id)
    expect(text.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    expect(text.headers.get('Content-Disposition')).toContain('filename="app.log"')

    // Customers' own downloads are not audited; operators' are.
    const auditBefore = await db.auditLog.count({ where: { action: 'support.attachment.download', resourceId: data.ticket.id } })
    expect(auditBefore).toBe(0)
    const staff = await fetchAttachment(admin.token, png.id)
    expect(staff.status).toBe(200)
    const audit = await db.auditLog.findMany({ where: { action: 'support.attachment.download', resourceId: data.ticket.id } })
    expect(audit).toHaveLength(1)
    expect(audit[0].userId).toBe(admin.id)
    expect(audit[0].metadata ?? '').toContain(png.id)
  })

  it('attachments on internal notes are staff-only; operator uploads are audited', async () => {
    const c = await makeUser('att-int')
    const admin = await makeUser('att-int-admin', 'super_admin')
    const { data } = await openTicket(c.token, [])
    const id = data.ticket.id

    const note = await replyWith(admin.token, id, [file(PDF, 'internal-report.pdf')], { body: 'customer is on the old plan', internal: 'true' })
    expect(note.status).toBe(201)
    expect(note.data.message.internal).toBe(true)
    const noteAtt = note.data.message.attachments[0]

    const visible = await replyWith(admin.token, id, [file(PNG, 'fix.png')], { body: 'Fixed, see screenshot' })
    expect(visible.status).toBe(201)
    const visibleAtt = visible.data.message.attachments[0]

    const asCustomer = (await getTicket(c.token, id)).ticket
    const seen = asCustomer.messages.flatMap((m: { attachments: Array<{ id: string }> }) => m.attachments.map((a) => a.id))
    expect(seen).toContain(visibleAtt.id)
    expect(seen).not.toContain(noteAtt.id)
    expect((await fetchAttachment(c.token, noteAtt.id)).status).toBe(404)
    expect((await fetchAttachment(c.token, visibleAtt.id)).status).toBe(200)
    expect((await fetchAttachment(admin.token, noteAtt.id)).status).toBe(200)

    const uploads = await db.auditLog.findMany({ where: { action: 'support.attachment.upload', resourceId: id } })
    expect(uploads).toHaveLength(2)
    expect(uploads.every((u) => u.userId === admin.id)).toBe(true)
  })

  it('never serves a type outside the allowlist, even if a row says so', async () => {
    const c = await makeUser('att-forged')
    const { data } = await openTicket(c.token, [file(PNG, 'a.png')])
    const row = await db.ticketAttachment.findFirstOrThrow({ where: { ticketId: data.ticket.id } })
    await db.ticketAttachment.update({ where: { id: row.id }, data: { mimeType: 'image/svg+xml' } })
    expect((await fetchAttachment(c.token, row.id)).status).toBe(404)
    await db.ticketAttachment.update({ where: { id: row.id }, data: { mimeType: 'text/html' } })
    expect((await fetchAttachment(c.token, row.id)).status).toBe(404)
    // A storage path that is not one of ours is never resolved.
    await db.ticketAttachment.update({ where: { id: row.id }, data: { mimeType: 'image/png', storagePath: '../../../etc/passwd' } })
    expect((await fetchAttachment(c.token, row.id)).status).toBe(404)
  })

  it('purgeTicketAttachments removes the files and the rows', async () => {
    const c = await makeUser('att-purge')
    const { data } = await openTicket(c.token, [file(PNG, 'a.png'), file(PDF, 'b.pdf')])
    const id = data.ticket.id
    const rows = await db.ticketAttachment.findMany({ where: { ticketId: id } })
    const paths = rows.map((r) => resolveStoragePath(r.storagePath))
    expect(paths.every((p) => statSync(p).isFile())).toBe(true)

    expect(await purgeTicketAttachments(id)).toBe(2)
    expect(paths.some((p) => existsSync(p))).toBe(false)
    expect(await db.ticketAttachment.count({ where: { ticketId: id } })).toBe(0)
  })
})
