/**
 * Minimal PDF writer (no dependencies) and the invoice layout.
 *
 * An invoice needs text, filled shapes, lines and the two standard Helvetica
 * fonts, all of which PDF 1.4 supports directly — so rather than pull in a PDF
 * library (and risk the production build on a box with restricted egress)
 * this emits the file format by hand.
 *
 * Structure produced:
 *   1 Catalog → 2 Pages → page objects (each with its content stream) → fonts
 * followed by a byte-accurate xref table and trailer.
 *
 * Text is WinAnsi (Windows-1252): "–", "—", "…", "•", "€" and curly quotes
 * are mapped to their WinAnsi bytes; anything the standard fonts cannot draw
 * is left out rather than written as garbage.
 */
import type { InvoiceDocument, InvoiceTone, ServiceKind } from '@/lib/invoice-document'
import type { PdfImage } from '@/lib/pdf-image'

// A5 portrait at 72 dpi (148 × 210 mm): an invoice that reads well on paper
// and on a phone without the empty space of A4.
export const PAGE_W = 419.53
export const PAGE_H = 595.28

// ── Text encoding ──────────────────────────────────────────────────────────

const WIN_ANSI: Record<string, string> = {
  '€': '\x80', '…': '\x85', '‘': '\x91', '’': '\x92', '“': '\x93', '”': '\x94',
  '•': '\x95', '–': '\x96', '—': '\x97', '™': '\x99', '−': '-', ' ': ' ',
}

/** Unicode → WinAnsi bytes (as a latin1 string); unmappable characters dropped. */
export function toWinAnsi(s: string): string {
  let out = ''
  for (const ch of String(s ?? '')) {
    const mapped = WIN_ANSI[ch]
    if (mapped !== undefined) out += mapped
    else if (/[\x20-\x7E\xA1-\xFF]/.test(ch)) out += ch
  }
  return out
}

/** Escape the three characters that are special inside a PDF string. */
function esc(s: string): string {
  return toWinAnsi(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

// ── Font metrics (Adobe AFM widths, 1/1000 em) ─────────────────────────────

// Characters 32..126.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611,
  611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
]
const WIDE: Record<string, number> = { '\x85': 1000, '\x97': 1000, '\x95': 350, '\x96': 556, '\x80': 556 }

export type FontStyle = 'R' | 'B'

/** Width of `s` in points at `size`. */
export function textWidth(s: string, size: number, font: FontStyle = 'R'): number {
  const table = font === 'B' ? HELVETICA_BOLD : HELVETICA
  let w = 0
  for (const ch of toWinAnsi(s)) {
    const c = ch.charCodeAt(0)
    w += c >= 32 && c <= 126 ? table[c - 32] : (WIDE[ch] ?? 556)
  }
  return (w / 1000) * size
}

/** Break text into lines no wider than `maxWidth` (long words are cut). */
export function wrapText(s: string, maxWidth: number, size: number, font: FontStyle = 'R'): string[] {
  const out: string[] = []
  for (const para of String(s ?? '').split(/\r?\n/)) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (textWidth(next, size, font) <= maxWidth) {
        line = next
        continue
      }
      if (line) out.push(line)
      let rest = word
      while (textWidth(rest, size, font) > maxWidth && rest.length > 1) {
        let cut = rest.length - 1
        while (cut > 1 && textWidth(rest.slice(0, cut), size, font) > maxWidth) cut--
        out.push(rest.slice(0, cut))
        rest = rest.slice(cut)
      }
      line = rest
    }
    out.push(line)
  }
  return out
}

// ── Colours ────────────────────────────────────────────────────────────────

/** "#4f46e5" → "0.310 0.275 0.898" (PDF RGB operands). */
function rgb(hex: string): string {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(3)).join(' ')
}

// ── Builder ────────────────────────────────────────────────────────────────

export interface TextOpts {
  size?: number
  font?: FontStyle
  /** Hex colour; default near-black. */
  color?: string
}

export class PdfBuilder {
  private pages: string[][] = [[]]
  private images: PdfImage[] = []

  private get ops(): string[] {
    return this.pages[this.pages.length - 1]
  }

  get pageCount(): number {
    return this.pages.length
  }

  newPage(): this {
    this.pages.push([])
    return this
  }

  /** Run `draw` on a given page (0-based), e.g. footers once all pages exist. */
  onPage(index: number, draw: () => void): this {
    const saved = this.pages
    const target = saved[index]
    this.pages = [target]
    try {
      draw()
    } finally {
      this.pages = saved
    }
    return this
  }

  /** Text with its baseline at (x, y), y measured from the top of the page. */
  text(x: number, y: number, value: string, opts: TextOpts = {}): this {
    const size = opts.size ?? 10
    const font = opts.font === 'B' ? '/F2' : '/F1'
    this.ops.push(
      `q ${rgb(opts.color ?? '#0f172a')} rg BT ${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${(PAGE_H - y).toFixed(2)} Tm (${esc(value)}) Tj ET Q`
    )
    return this
  }

  textRight(xRight: number, y: number, value: string, opts: TextOpts = {}): this {
    return this.text(xRight - textWidth(value, opts.size ?? 10, opts.font ?? 'R'), y, value, opts)
  }

  textCenter(xCenter: number, y: number, value: string, opts: TextOpts = {}): this {
    return this.text(xCenter - textWidth(value, opts.size ?? 10, opts.font ?? 'R') / 2, y, value, opts)
  }

  line(x1: number, y1: number, x2: number, y2: number, color = '#e2e8f0', width = 0.75): this {
    this.ops.push(
      `q ${rgb(color)} RG ${width} w ${x1.toFixed(2)} ${(PAGE_H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(PAGE_H - y2).toFixed(2)} l S Q`
    )
    return this
  }

  /** Filled rectangle; `radius` rounds the corners. */
  rect(x: number, y: number, w: number, h: number, color = '#f1f5f9', radius = 0): this {
    const top = PAGE_H - y
    const bottom = top - h
    const r = Math.max(0, Math.min(radius, w / 2, h / 2))
    if (!r) {
      this.ops.push(`q ${rgb(color)} rg ${x.toFixed(2)} ${bottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f Q`)
      return this
    }
    const k = r * 0.5523 // Bézier circle approximation
    const f = (n: number) => n.toFixed(2)
    const right = x + w
    this.ops.push(
      [
        `q ${rgb(color)} rg`,
        `${f(x + r)} ${f(bottom)} m`,
        `${f(right - r)} ${f(bottom)} l`,
        `${f(right - r + k)} ${f(bottom)} ${f(right)} ${f(bottom + r - k)} ${f(right)} ${f(bottom + r)} c`,
        `${f(right)} ${f(top - r)} l`,
        `${f(right)} ${f(top - r + k)} ${f(right - r + k)} ${f(top)} ${f(right - r)} ${f(top)} c`,
        `${f(x + r)} ${f(top)} l`,
        `${f(x + r - k)} ${f(top)} ${f(x)} ${f(top - r + k)} ${f(x)} ${f(top - r)} c`,
        `${f(x)} ${f(bottom + r)} l`,
        `${f(x)} ${f(bottom + r - k)} ${f(x + r - k)} ${f(bottom)} ${f(x + r)} ${f(bottom)} c`,
        'f Q',
      ].join(' ')
    )
    return this
  }

  /** Draw an image with its top-left corner at (x, y), `w` × `h` points. */
  image(img: PdfImage, x: number, y: number, w: number, h: number): this {
    let i = this.images.indexOf(img)
    if (i < 0) i = this.images.push(img) - 1
    this.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${(PAGE_H - y - h).toFixed(2)} cm /Im${i + 1} Do Q`)
    return this
  }

  /** Serialise to a complete PDF file. */
  build(): Buffer {
    const n = this.pages.length
    const fontRegular = 3 + n * 2
    const fontBold = fontRegular + 1
    // Images follow the fonts: each is an XObject plus, when it has
    // transparency, a greyscale soft mask right after it.
    const imageIds: number[] = []
    let next = fontBold + 1
    for (const img of this.images) {
      imageIds.push(next)
      next += img.alpha ? 2 : 1
    }
    const xobjects = imageIds.length
      ? ` /XObject << ${imageIds.map((id, i) => `/Im${i + 1} ${id} 0 R`).join(' ')} >>`
      : ''
    const objects: string[] = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${this.pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${n} >>`,
    ]
    this.pages.forEach((ops, i) => {
      const content = ops.join('\n')
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
          `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >>${xobjects} >> /Contents ${4 + i * 2} 0 R >>`,
        `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
      )
    })
    objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
    )
    this.images.forEach((img, i) => {
      const dims = `/Width ${img.width} /Height ${img.height} /BitsPerComponent 8 /Filter /FlateDecode`
      const smask = img.alpha ? ` /SMask ${imageIds[i] + 1} 0 R` : ''
      objects.push(
        `<< /Type /XObject /Subtype /Image ${dims} /ColorSpace /DeviceRGB${smask} /Length ${img.rgb.length} >>\nstream\n${img.rgb.toString('latin1')}\nendstream`
      )
      if (img.alpha) {
        objects.push(
          `<< /Type /XObject /Subtype /Image ${dims} /ColorSpace /DeviceGray /Length ${img.alpha.length} >>\nstream\n${img.alpha.toString('latin1')}\nendstream`
        )
      }
    })

    let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
    const offsets: number[] = []
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, 'latin1'))
      out += `${i + 1} 0 obj\n${body}\nendobj\n`
    })

    const xrefPos = Buffer.byteLength(out, 'latin1')
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`

    return Buffer.from(out, 'latin1')
  }
}

// ── Invoice layout (A5 portrait) ───────────────────────────────────────────
//
//   ┌──────────────── tinted band ────────────────┐
//   │ INVOICE                              [logo] │
//   │ Company, address, email            [STATUS] │
//   └─────────────────────────────────────────────┘
//   BILL TO                     Invoice #   INV-…
//   Name / email                Date        …
//                               Due date    …
//   ┌ Service │ Details │ Qty │ Rate │ Amount ┐  (tinted header row)
//   rows …
//   Payment instructions          Subtotal / Total / Paid
//   bank details, link            ▌Amount due  $20.48▐
//   ─────────── footer: thanks · company · page x of n

const C = {
  ink: '#0f172a',
  body: '#334155',
  muted: '#64748b',
  faint: '#94a3b8',
  line: '#e2e8f0',
  accent: '#4f46e5',
  tint: '#eef2ff',
}

const TONE: Record<InvoiceTone, { bg: string; fg: string }> = {
  paid: { bg: '#dcfce7', fg: '#15803d' },
  due: { bg: '#fef3c7', fg: '#b45309' },
  overdue: { bg: '#fee2e2', fg: '#b91c1c' },
  muted: { bg: '#f1f5f9', fg: '#475569' },
}

/** Service label colours: hosting indigo, email teal, domain amber. */
const KIND_COLOR: Record<ServiceKind, string> = {
  hosting: '#4f46e5',
  email: '#0f766e',
  domain: '#b45309',
  other: '#64748b',
}

const M = 30 // page margin
const L = M
const R = PAGE_W - M
const FOOTER_Y = PAGE_H - 30
const CONTENT_BOTTOM = PAGE_H - 62

// Table columns (x positions; numeric columns are right-aligned edges).
const COL_SERVICE = L + 8
const COL_DETAILS = L + 128
const COL_QTY_R = R - 108
const COL_RATE_R = R - 56
const COL_AMOUNT_R = R - 8
const SERVICE_W = COL_DETAILS - COL_SERVICE - 10
const DETAILS_W = COL_QTY_R - 22 - COL_DETAILS

/**
 * Render an invoice document (lib/invoice-document) to an A5 portrait PDF.
 * `logo` is the brand wordmark (lib/pdf-image loadInvoiceLogo); without it
 * the header shows only the company name.
 */
export function renderInvoicePdf(doc: InvoiceDocument, opts: { logo?: PdfImage | null } = {}): Buffer {
  const p = new PdfBuilder()
  let y = 0

  const smallLabel = (x: number, yy: number, s: string) =>
    p.text(x, yy, s.toUpperCase(), { size: 6.5, font: 'B', color: C.muted })

  const tableHeader = () => {
    p.rect(L, y, R - L, 19, C.tint, 3)
    const ty = y + 12.5
    p.text(COL_SERVICE, ty, 'Service', { size: 7.5, font: 'B', color: C.ink })
    p.text(COL_DETAILS, ty, 'Details', { size: 7.5, font: 'B', color: C.ink })
    p.textRight(COL_QTY_R, ty, 'Qty', { size: 7.5, font: 'B', color: C.ink })
    p.textRight(COL_RATE_R, ty, 'Rate', { size: 7.5, font: 'B', color: C.ink })
    p.textRight(COL_AMOUNT_R, ty, 'Amount', { size: 7.5, font: 'B', color: C.ink })
    y += 19
  }

  /** New page when `needed` points do not fit; the table header repeats if asked. */
  const ensure = (needed: number, repeatHeader = false) => {
    if (y + needed <= CONTENT_BOTTOM) return
    p.newPage()
    y = M
    p.text(L, y + 8, `${doc.title} ${doc.number} (continued)`, { size: 8, font: 'B', color: C.muted })
    y += 22
    if (repeatHeader) tableHeader()
  }

  // ── Header band ─────────────────────────────────────────────────────
  const bandTop = 26
  const pad = 16
  const sellerLines = [...doc.seller.lines, ...(doc.seller.email ? [doc.seller.email] : [doc.seller.domain])].slice(0, 6)
  const bandH = Math.max(92, 66 + sellerLines.length * 9.5 + 12)
  p.rect(L, bandTop, R - L, bandH, C.tint, 6)

  p.text(L + pad, bandTop + 36, doc.title.toUpperCase(), { size: doc.title === 'Invoice' ? 26 : 20, font: 'B', color: C.ink })
  p.text(L + pad, bandTop + 58, doc.seller.name, { size: 9.5, font: 'B', color: C.ink })
  let sy = bandTop + 70
  for (const line of sellerLines) {
    p.text(L + pad, sy, line, { size: 7, color: C.muted })
    sy += 9.5
  }

  let rightY = bandTop + pad
  if (opts.logo) {
    const ratio = opts.logo.width / opts.logo.height
    const lw = Math.min(112, 28 * ratio)
    const lh = lw / ratio
    p.image(opts.logo, R - pad - lw, rightY, lw, lh)
    rightY += lh + 12
  } else {
    rightY += 6
  }
  const badgeText = doc.status.label.toUpperCase()
  const bw = textWidth(badgeText, 7, 'B') + 14
  const tone = TONE[doc.status.tone]
  p.rect(R - pad - bw, rightY, bw, 14, tone.bg, 7)
  p.textCenter(R - pad - bw / 2, rightY + 9.6, badgeText, { size: 7, font: 'B', color: tone.fg })

  y = bandTop + bandH + 22

  // ── Bill to · invoice details ───────────────────────────────────────
  const top = y
  smallLabel(L, y, 'Bill to')
  y += 13
  for (const s of wrapText(doc.billTo.name, 170, 10, 'B').slice(0, 2)) {
    p.text(L, y, s, { size: 10, font: 'B', color: C.ink })
    y += 12
  }
  if (doc.billTo.email !== doc.billTo.name) {
    p.text(L, y, doc.billTo.email, { size: 7.5, color: C.muted })
    y += 10
  }
  const leftBottom = y

  const meta: Array<[string, string]> = [
    [doc.title === 'Invoice' ? 'Invoice #' : 'Number', doc.number],
    ...doc.dates.map((d): [string, string] => [d.label === 'Issued' ? 'Date' : d.label === 'Due' ? 'Due date' : d.label, d.value]),
  ]
  const valueW = Math.max(...meta.map(([, v]) => textWidth(v, 7.5)))
  const labelR = R - valueW - 12
  let my = top + 2
  for (const [label, value] of meta) {
    p.textRight(labelR, my, label, { size: 7.5, font: 'B', color: C.ink })
    p.textRight(R, my, value, { size: 7.5, color: C.body })
    my += 12
  }
  y = Math.max(leftBottom, my) + 14

  // ── Items ───────────────────────────────────────────────────────────
  tableHeader()
  for (const item of doc.lines) {
    const svc = wrapText(item.description, SERVICE_W, 8, 'B').slice(0, 3)
    const det = item.detail ? wrapText(item.detail, DETAILS_W, 7.5).slice(0, 3) : []
    const rowH = Math.max(9 + svc.length * 10, det.length * 9.5) + 14
    ensure(rowH, true)
    const ry = y + 12
    p.text(COL_SERVICE, ry, item.kindLabel.toUpperCase(), { size: 5.8, font: 'B', color: KIND_COLOR[item.kind] })
    let ly = ry + 10
    for (const s of svc) {
      p.text(COL_SERVICE, ly, s, { size: 8, font: 'B', color: C.ink })
      ly += 10
    }
    let dy = ry + 10
    for (const s of det) {
      p.text(COL_DETAILS, dy, s, { size: 7.5, color: C.body })
      dy += 9.5
    }
    p.textRight(COL_QTY_R, ry + 10, String(item.quantity), { size: 8, color: C.body })
    p.textRight(COL_RATE_R, ry + 10, item.unitPrice, { size: 8, color: C.body })
    p.textRight(COL_AMOUNT_R, ry + 10, item.amount, { size: 8, font: 'B', color: C.ink })
    y += rowH
    p.line(L, y, R, y, C.line, 0.6)
  }
  y += 18

  // ── Totals (right) · payment (left, or full width below) ─────────────
  const totL = R - 160
  const totalsH = doc.totals.length * 16 + 36

  /** Payment and notes as lines to draw; `width` decides the wrapping. */
  type Run = { text: string; size: number; font?: FontStyle; color: string; after: number }
  const paymentRuns = (width: number): { head: Run[]; accounts: Run[][]; tail: Run[] } => {
    const runs = (text: string, size: number, color: string, font?: FontStyle, after = 3.5): Run[] =>
      wrapText(text, width, size, font).map((t, i, all) => ({ text: t, size, font, color, after: i === all.length - 1 ? after : 3 }))
    const head: Run[] = []
    const accounts: Run[][] = []
    const tail: Run[] = []
    if (doc.payment) {
      const pay = doc.payment
      let host = pay.viewUrl
      try {
        host = new URL(pay.viewUrl).host
      } catch {}
      head.push(...runs('Payment instructions', 8.5, C.ink, 'B', 5))
      head.push(...runs(`Reference: ${pay.reference}`, 7.5, C.body, 'B', 5))
      if (!doc.payInPanel) head.push(...runs(`Pay this order online: sign in at ${host} and open Domains, Orders.`, 7.5, C.body, undefined, 7))
      else if (pay.online) head.push(...runs(`Pay online: sign in at ${host} and open Billing.`, 7.5, C.body, undefined, 7))
      else if (!pay.accounts.length) head.push(...runs(`See how to pay: sign in at ${host} and open Billing.`, 7.5, C.body, undefined, 7))
      for (const a of pay.accounts) {
        const acc: Run[] = [...runs(a.label, 7.5, C.ink, 'B', 3)]
        for (const r of a.rows) acc.push(...runs(`${r.label}: ${r.value}`, 7, C.body, undefined, 3))
        accounts.push(acc)
      }
      if (pay.instructions) tail.push(...runs(pay.instructions, 7, C.muted))
    } else if (doc.paidNote) {
      head.push(...runs('Payment received', 8.5, C.ink, 'B', 4))
      head.push(...runs(`${doc.paidNote}. Thank you.`, 7.5, C.body))
    }
    if (doc.notes) {
      tail.push(...runs('Notes', 8.5, C.ink, 'B', 4).map((r, i) => (i === 0 && (head.length || accounts.length) ? { ...r } : r)))
      tail.push(...runs(doc.notes, 7.5, C.body))
    }
    return { head, accounts, tail }
  }
  const runsH = (rs: Run[]) => rs.reduce((h, r) => h + r.size + r.after, 0)
  /** Height of the payment block laid out in `cols` account columns. */
  const paymentH = (pr: ReturnType<typeof paymentRuns>, cols: number) => {
    let h = runsH(pr.head)
    for (let i = 0; i < pr.accounts.length; i += cols) {
      h += Math.max(...pr.accounts.slice(i, i + cols).map(runsH)) + 5
    }
    return h + (pr.tail.length ? 4 + runsH(pr.tail) : 0)
  }
  const drawRuns = (rs: Run[], x: number, yy: number) => {
    for (const r of rs) {
      p.text(x, yy, r.text, { size: r.size, font: r.font, color: r.color })
      yy += r.size + r.after
    }
    return yy
  }
  const drawPayment = (pr: ReturnType<typeof paymentRuns>, x: number, yy: number, cols: number, colW: number) => {
    yy = drawRuns(pr.head, x, yy)
    for (let i = 0; i < pr.accounts.length; i += cols) {
      const row = pr.accounts.slice(i, i + cols)
      row.forEach((acc, c) => drawRuns(acc, x + c * (colW + 16), yy))
      yy += Math.max(...row.map(runsH)) + 5
    }
    if (pr.tail.length) yy = drawRuns(pr.tail, x, yy + 4)
    return yy
  }

  const drawTotals = (top: number) => {
    let ty = top + 8
    for (const t of doc.totals) {
      if (t.strong) {
        p.line(totL, ty - 8, R, ty - 8, C.line, 0.6)
        p.text(totL + 8, ty + 1, t.label, { size: 8.5, font: 'B', color: C.ink })
        p.textRight(R - 8, ty + 1, t.value, { size: 8.5, font: 'B', color: C.ink })
        ty += 17
      } else {
        p.text(totL + 8, ty, t.label, { size: 8, color: t.muted ? C.muted : C.body })
        p.textRight(R - 8, ty, t.value, { size: 8, color: t.muted ? C.muted : C.body })
        ty += 15
      }
    }
    const boxTop = ty - 4
    if (doc.balanceDue) {
      p.rect(totL, boxTop, R - totL, 30, C.tint, 3)
      p.text(totL + 8, boxTop + 19, 'Amount due', { size: 9.5, font: 'B', color: C.ink })
      p.textRight(R - 8, boxTop + 20, doc.balanceDue, { size: 13, font: 'B', color: C.accent })
      return boxTop + 30
    }
    if (doc.paidNote) {
      p.rect(totL, boxTop, R - totL, 26, TONE.paid.bg, 3)
      p.textCenter((totL + R) / 2, boxTop + 16.5, 'Paid in full', { size: 9.5, font: 'B', color: TONE.paid.fg })
      return boxTop + 26
    }
    return ty
  }

  const sideW = totL - L - 18
  const side = paymentRuns(sideW)
  const sideH = paymentH(side, 1)
  if (y + Math.max(sideH, totalsH) <= CONTENT_BOTTOM) {
    // Everything fits: payment on the left, totals on the right.
    const top = y
    const ty = drawTotals(top)
    const py = drawPayment(side, L, top + 8, 1, sideW)
    y = Math.max(ty, py)
  } else {
    // Totals stay with the items; payment runs full width below, accounts side by side.
    ensure(totalsH)
    y = drawTotals(y) + 22
    const fullW = R - L
    const colW = (fullW - 16) / 2
    const full = paymentRuns(colW)
    ensure(Math.min(paymentH(full, 2), CONTENT_BOTTOM - M - 30))
    p.line(L, y - 10, R, y - 10, C.line, 0.6)
    y = drawPayment(full, L, y + 2, 2, colW)
  }

  // ── Footer on every page ────────────────────────────────────────────
  const pages = p.pageCount
  for (let i = 0; i < pages; i++) {
    p.onPage(i, () => {
      p.line(L, FOOTER_Y - 12, R, FOOTER_Y - 12, C.line, 0.6)
      p.text(L, FOOTER_Y, i === pages - 1 ? 'Thank you for your business.' : `${doc.title} ${doc.number}`, {
        size: 7,
        font: i === pages - 1 ? 'B' : 'R',
        color: C.body,
      })
      p.text(L, FOOTER_Y + 10, [doc.seller.name, doc.seller.domain, doc.seller.email].filter(Boolean).join('  ·  '), {
        size: 6,
        color: C.faint,
      })
      p.textRight(R, FOOTER_Y, `Page ${i + 1} of ${pages}`, { size: 6.5, color: C.faint })
    })
  }

  return p.build()
}
