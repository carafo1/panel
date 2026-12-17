import { describe, expect, it } from 'bun:test'
import { buildInvoiceDocument, formatInvoiceMoney, lineServiceKind, tidyItemText, type InvoiceDocumentInput } from '../../src/lib/invoice-document'
import { decodePng, pngToPdfImage } from '../../src/lib/pdf-image'
import { deflateSync } from 'zlib'
import { readFileSync } from 'fs'
import { renderInvoicePdf, textWidth, toWinAnsi, wrapText } from '../../src/lib/pdf'

const NOW = new Date('2026-12-16T12:00:00Z')

function input(over: Partial<InvoiceDocumentInput['invoice']> = {}, rest: Partial<InvoiceDocumentInput> = {}): InvoiceDocumentInput {
  return {
    invoice: {
      id: 'inv_abc',
      number: 'INV-2026-0042',
      status: 'unpaid',
      createdAt: new Date('2026-12-01T10:00:00Z'),
      dueDate: new Date('2026-12-20T10:00:00Z'),
      periodStart: new Date('2026-12-01T10:00:00Z'),
      periodEnd: new Date('2026-12-31T10:00:00Z'),
      currency: 'USD',
      subtotal: 10,
      total: 10,
      items: JSON.stringify([{ description: 'Starter — Dec 1 – Dec 31, 2026', quantity: 1, unitPrice: 10, total: 10 }]),
      ...over,
    },
    customer: { name: 'Qansorobad', email: 'owner@example.test' },
    seller: { name: 'Apsamo Technology', domain: 'apsamo.com', email: 'billing@apsamo.com', lines: ['Mogadishu'] },
    payment: { online: false, manual: null },
    appUrl: 'https://panel.example.test/',
    now: NOW,
    ...rest,
  }
}

describe('invoice document', () => {
  it('an open invoice shows what is due, when, and how to pay', () => {
    const doc = buildInvoiceDocument(input())
    expect(doc.status).toEqual({ label: 'Due', tone: 'due' })
    expect(doc.balanceDue).toBe('$10.00')
    expect(doc.lines[0]).toMatchObject({ description: 'Starter', detail: 'Dec 1 – Dec 31, 2026', amount: '$10.00' })
    expect(doc.payment?.viewUrl).toBe('https://panel.example.test/?tab=billing&invoice=inv_abc')
    expect(doc.payment?.reference).toBe('INV-2026-0042')
    expect(doc.dates.map((d) => d.label)).toEqual(['Issued', 'Due', 'Service period'])
  })

  it('past its due date it is overdue', () => {
    const doc = buildInvoiceDocument(input({ dueDate: new Date('2026-12-10T00:00:00Z') }))
    expect(doc.status).toEqual({ label: 'Overdue', tone: 'overdue' })
  })

  it('credit and part payments reduce the amount due', () => {
    const doc = buildInvoiceDocument(input({ total: 30, subtotal: 30, creditApplied: 5, amountPaid: 10, status: 'partially_paid' }))
    expect(doc.balanceDue).toBe('$15.00')
    expect(doc.status.label).toBe('Part paid')
    expect(doc.totals.map((t) => t.label)).toEqual(['Subtotal', 'Total', 'Account credit', 'Paid'])
  })

  it('a paid invoice has no payment block and says when it was paid', () => {
    const doc = buildInvoiceDocument(input({ status: 'paid', amountPaid: 10, paidAt: new Date('2026-12-02T10:00:00Z') }))
    expect(doc.status.tone).toBe('paid')
    expect(doc.payment).toBeNull()
    expect(doc.balanceDue).toBeNull()
    expect(doc.paidNote).toBe('Paid in full on Dec 2, 2026')
    expect(doc.dates.map((d) => d.label)).not.toContain('Due')
  })

  it('void and credit notes ask for nothing', () => {
    expect(buildInvoiceDocument(input({ status: 'void' })).payment).toBeNull()
    const credit = buildInvoiceDocument(input({ type: 'credit_note' }))
    expect(credit.title).toBe('Credit note')
    expect(credit.payment).toBeNull()
  })

  it('bank accounts become labelled rows, empty fields left out', () => {
    const doc = buildInvoiceDocument(
      input({}, {
        payment: {
          online: true,
          manual: {
            instructions: 'Quote the invoice number.',
            accounts: [{ label: 'Premier Bank', accountName: 'Apsamo', accountNumber: '123', iban: null, swift: ' ', phone: null, note: null }],
          },
        },
      })
    )
    expect(doc.payment?.accounts).toEqual([
      { label: 'Premier Bank', rows: [{ label: 'Account holder', value: 'Apsamo' }, { label: 'Account number', value: '123' }] },
    ])
    expect(doc.payment?.online).toBe(true)
  })

  it('older invoices without items still get a line', () => {
    const doc = buildInvoiceDocument({ ...input({ items: '' }), planName: 'Business' })
    expect(doc.lines).toEqual([
      { kind: 'other', kindLabel: 'Service', description: 'Business', detail: null, quantity: 1, unitPrice: '$10.00', amount: '$10.00' },
    ])
  })

  it('tidies dates written by the old toDateString descriptions', () => {
    expect(tidyItemText('Starter — Tue Dec 01 2026 to Thu Dec 31 2026')).toBe('Starter — Dec 1, 2026 – Dec 31, 2026')
  })

  it('formats money in the invoice currency', () => {
    expect(formatInvoiceMoney(1234.5, 'usd')).toBe('$1,234.50')
    expect(formatInvoiceMoney(4, 'EUR')).toBe('€4.00')
  })
})

describe('invoice PDF text', () => {
  it('keeps dashes, ellipses, bullets and the euro sign (WinAnsi), drops what it cannot draw', () => {
    expect(toWinAnsi('a – b — c … • €')).toBe('a \x96 b \x97 c \x85 \x95 \x80')
    expect(toWinAnsi('Soomaali ✓ 日本')).toBe('Soomaali  ')
  })

  it('measures and wraps with real Helvetica widths', () => {
    expect(textWidth('iiii', 10)).toBeLessThan(textWidth('MMMM', 10))
    expect(textWidth('A', 10, 'B')).toBeCloseTo(7.22, 2)
    const lines = wrapText('one two three four five six seven eight nine ten', 60, 10)
    expect(lines.length).toBeGreaterThan(1)
    for (const l of lines) expect(textWidth(l, 10)).toBeLessThanOrEqual(60)
  })

  it('renders a long invoice onto more pages, each a valid page', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ description: `Mailbox ${i + 1} — Dec 2026`, quantity: 1, unitPrice: 1, total: 1 }))
    const doc = buildInvoiceDocument(input({ items: JSON.stringify(items), subtotal: 40, total: 40 }))
    const text = renderInvoicePdf(doc).toString('latin1')
    const count = Number(text.match(/\/Count (\d+)/)?.[1])
    expect(count).toBeGreaterThan(1)
    expect(text).toContain(`Page ${count} of ${count}`)
    const m = text.match(/startxref\s+(\d+)/)
    expect(text.slice(Number(m![1]), Number(m![1]) + 4)).toBe('xref')
  })
})

describe('invoice reminder timing', () => {
  // Imported lazily: the module pulls in the database client.
  const at = (iso: string) => new Date(iso)
  it('due soon within three days, overdue from one to fourteen days late, otherwise nothing', async () => {
    const { reminderStage } = await import('../../src/lib/invoice-reminders')
    const due = at('2026-12-20T10:00:00Z')
    expect(reminderStage(due, at('2026-12-15T10:00:00Z'))).toBeNull() // five days before
    expect(reminderStage(due, at('2026-12-17T10:00:00Z'))).toBe('soon') // three days before
    expect(reminderStage(due, at('2026-12-20T09:00:00Z'))).toBe('soon')
    expect(reminderStage(due, at('2026-12-20T20:00:00Z'))).toBeNull() // just past: not yet overdue
    expect(reminderStage(due, at('2026-12-21T10:00:00Z'))).toBe('overdue')
    expect(reminderStage(due, at('2027-01-03T10:00:00Z'))).toBe('overdue')
    expect(reminderStage(due, at('2027-01-05T10:00:00Z'))).toBeNull() // long overdue: the plan lifecycle speaks
  })
})

describe('what each invoice line is for', () => {
  const items = (d: string) => JSON.stringify([{ description: d, quantity: 1, unitPrice: 5, total: 5 }])

  it('a hosting plan invoice says Web hosting; an email plan says Email hosting', () => {
    const hosting = buildInvoiceDocument({ ...input({ items: items('Starter — Dec 1 – Dec 31, 2026') }), service: { hasPlan: true, planIsEmail: false } })
    expect(hosting.lines[0].kindLabel).toBe('Web hosting')
    const email = buildInvoiceDocument({ ...input({ items: items('Starter Email — Dec 1 – Dec 31, 2026') }), service: { hasPlan: true, planIsEmail: true } })
    expect(email.lines[0].kindLabel).toBe('Email hosting')
  })

  it('a domain order says registration, renewal or transfer, and is paid from Domains', () => {
    const doc = buildInvoiceDocument({ ...input({ items: items('qansorobad.so — 1 year') }), service: { domainOrderType: 'renew' } })
    expect(doc.lines[0]).toMatchObject({ kind: 'domain', kindLabel: 'Domain renewal' })
    expect(doc.payInPanel).toBe(false)
    expect(buildInvoiceDocument(input()).payInPanel).toBe(true)
  })

  it('a mixed invoice labels each line by its own words', () => {
    expect(lineServiceKind('Domain renewal example.so — 1 year', 'hosting')).toBe('domain')
    expect(lineServiceKind('Extra mailboxes', 'hosting')).toBe('email')
    expect(lineServiceKind('Starter — Dec 1 – Dec 31, 2026', 'hosting')).toBe('hosting')
    expect(lineServiceKind('Setup fee', null)).toBe('other')
  })
})

describe('invoice logo', () => {
  /** A 2×1 RGBA PNG: one opaque red pixel, one transparent pixel. */
  function tinyPng(): Buffer {
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      return c >>> 0
    })
    const crc = (b: Buffer) => {
      let c = 0xffffffff
      for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
      return (c ^ 0xffffffff) >>> 0
    }
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length)
      const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
      const c = Buffer.alloc(4)
      c.writeUInt32BE(crc(td))
      return Buffer.concat([len, td, c])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(2, 0)
    ihdr.writeUInt32BE(1, 4)
    ihdr[8] = 8
    ihdr[9] = 6
    const raw = Buffer.from([0, 255, 0, 0, 255, 0, 0, 0, 0])
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  }

  it('decodes an RGBA PNG and keeps its transparency as a mask', () => {
    const d = decodePng(tinyPng())
    expect(d?.width).toBe(2)
    expect([...(d?.rgba ?? [])]).toEqual([255, 0, 0, 255, 0, 0, 0, 0])
    const img = pngToPdfImage(tinyPng())
    expect(img?.alpha).not.toBeNull()
  })

  it('the brand logo decodes, scales to print size and lands in the PDF as an image', () => {
    const logo = pngToPdfImage(readFileSync('public/apsamo-logo.png'))
    expect(logo).not.toBeNull()
    expect(logo!.width).toBe(600)
    const text = renderInvoicePdf(buildInvoiceDocument(input()), { logo }).toString('latin1')
    expect(text).toContain('/Subtype /Image')
    expect(text).toContain('/SMask')
    expect(text).toContain('/Im1 Do')
    // A5 portrait (148 × 210 mm).
    expect(text).toContain('/MediaBox [0 0 419.53 595.28]')
    const m = text.match(/startxref\s+(\d+)/)
    const table = text.slice(Number(m![1]))
    for (const off of [...table.matchAll(/^(\d{10}) \d{5} n/gm)].map((x) => Number(x[1]))) {
      expect(text.slice(off).match(/^\d+ \d+ obj/)).not.toBeNull()
    }
  })

  it('an unsupported image gives no logo instead of a broken PDF', () => {
    expect(pngToPdfImage(Buffer.from('not a png'))).toBeNull()
  })
})
