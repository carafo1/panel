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
import type { InvoiceDocument, InvoiceTone } from '@/lib/invoice-document'

export const PAGE_W = 595.28 // A4 @ 72dpi
export const PAGE_H = 841.89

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

  /** Serialise to a complete PDF file. */
  build(): Buffer {
    const n = this.pages.length
    const fontRegular = 3 + n * 2
    const fontBold = fontRegular + 1
    const objects: string[] = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${this.pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${n} >>`,
    ]
    this.pages.forEach((ops, i) => {
      const content = ops.join('\n')
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
          `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`,
        `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
      )
    })
    objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
    )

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

// ── Invoice layout ─────────────────────────────────────────────────────────

const C = {
  ink: '#0f172a',
  body: '#334155',
  muted: '#64748b',
  faint: '#94a3b8',
  line: '#e2e8f0',
  soft: '#f8fafc',
  accent: '#4f46e5',
  accentSoft: '#eef2ff',
}

const TONE: Record<InvoiceTone, { bg: string; fg: string }> = {
  paid: { bg: '#dcfce7', fg: '#15803d' },
  due: { bg: '#fef3c7', fg: '#b45309' },
  overdue: { bg: '#fee2e2', fg: '#b91c1c' },
  muted: { bg: '#f1f5f9', fg: '#475569' },
}

const L = 48 // left margin
const R = PAGE_W - 48 // right edge
const FOOTER_Y = PAGE_H - 46
const CONTENT_BOTTOM = PAGE_H - 92

/** Render an invoice document (lib/invoice-document) to a PDF. */
export function renderInvoicePdf(doc: InvoiceDocument): Buffer {
  const p = new PdfBuilder()
  let y = 0

  const pageTop = () => {
    p.rect(0, 0, PAGE_W, 6, C.accent)
    y = 40
  }
  /** Start a new page when `needed` points would not fit; returns true when it did. */
  const ensure = (needed: number, onNewPage?: () => void) => {
    if (y + needed <= CONTENT_BOTTOM) return false
    p.newPage()
    pageTop()
    p.text(L, y + 8, `${doc.title} ${doc.number} (continued)`, { size: 9, font: 'B', color: C.muted })
    y += 28
    onNewPage?.()
    return true
  }

  // ── Header ──────────────────────────────────────────────────────────
  pageTop()
  y = 62
  p.text(L, y, doc.seller.name, { size: 18, font: 'B', color: C.ink })
  p.textRight(R, y, doc.title.toUpperCase(), { size: 22, font: 'B', color: C.accent })
  let ly = y + 16
  const sellerLines = [...doc.seller.lines, doc.seller.domain, ...(doc.seller.email ? [doc.seller.email] : [])]
  for (const line of sellerLines.slice(0, 7)) {
    p.text(L, ly, line, { size: 8.5, color: C.muted })
    ly += 11.5
  }
  p.textRight(R, y + 17, doc.number, { size: 10.5, font: 'B', color: C.body })
  // Status badge
  const badgeText = doc.status.label.toUpperCase()
  const bw = textWidth(badgeText, 8, 'B') + 16
  const tone = TONE[doc.status.tone]
  p.rect(R - bw, y + 25, bw, 16, tone.bg, 8)
  p.textCenter(R - bw / 2, y + 36, badgeText, { size: 8, font: 'B', color: tone.fg })
  y = Math.max(ly, y + 48) + 14

  // ── Summary band: bill to · dates · amount ──────────────────────────
  const bandH = Math.max(78, 30 + doc.dates.length * 14)
  p.rect(L, y, R - L, bandH, C.soft, 8)
  const col1 = L + 16
  const col2 = L + (R - L) * 0.38
  const col3R = R - 16
  const label = (x: number, yy: number, s: string, right = false) =>
    right
      ? p.textRight(x, yy, s.toUpperCase(), { size: 7.5, font: 'B', color: C.faint })
      : p.text(x, yy, s.toUpperCase(), { size: 7.5, font: 'B', color: C.faint })
  label(col1, y + 20, 'Billed to')
  let by = y + 36
  for (const s of wrapText(doc.billTo.name, col2 - col1 - 16, 10.5, 'B').slice(0, 2)) {
    p.text(col1, by, s, { size: 10.5, font: 'B', color: C.ink })
    by += 13
  }
  if (doc.billTo.email !== doc.billTo.name) p.text(col1, by, doc.billTo.email, { size: 9, color: C.muted })

  let dy = y + 20
  for (const d of doc.dates) {
    p.text(col2, dy, d.label, { size: 8.5, color: C.muted })
    p.text(col2 + 78, dy, d.value, { size: 8.5, font: 'B', color: C.body })
    dy += 14
  }

  label(col3R, y + 20, doc.balanceDue ? 'Amount due' : doc.title === 'Credit note' ? 'Credit' : 'Total', true)
  const headline = doc.balanceDue ?? doc.totals.find((t) => t.label === 'Total')?.value ?? ''
  p.textRight(col3R, y + 44, headline, { size: 19, font: 'B', color: doc.balanceDue ? C.accent : C.ink })
  if (doc.paidNote) p.textRight(col3R, y + 60, doc.paidNote, { size: 8.5, color: TONE.paid.fg })
  else if (doc.balanceDue) {
    const due = doc.dates.find((d) => d.label === 'Due')
    if (due) p.textRight(col3R, y + 60, `Due ${due.value}`, { size: 8.5, color: doc.status.tone === 'overdue' ? TONE.overdue.fg : C.muted })
  }
  y += bandH + 26

  // ── Items ───────────────────────────────────────────────────────────
  const xQty = R - 190
  const xUnit = R - 95
  const descW = xQty - L - 40
  const tableHeader = () => {
    p.text(L, y, 'DESCRIPTION', { size: 7.5, font: 'B', color: C.faint })
    p.textRight(xQty, y, 'QTY', { size: 7.5, font: 'B', color: C.faint })
    p.textRight(xUnit, y, 'UNIT PRICE', { size: 7.5, font: 'B', color: C.faint })
    p.textRight(R, y, 'AMOUNT', { size: 7.5, font: 'B', color: C.faint })
    y += 8
    p.line(L, y, R, y, C.ink, 0.9)
    y += 17
  }
  tableHeader()
  for (const item of doc.lines) {
    const descLines = wrapText(item.description, descW, 10, 'B').slice(0, 3)
    const detailLines = item.detail ? wrapText(item.detail, descW, 8.5).slice(0, 2) : []
    const h = descLines.length * 13 + detailLines.length * 11.5 + 12
    ensure(h, tableHeader)
    const top = y
    for (const s of descLines) {
      p.text(L, y, s, { size: 10, font: 'B', color: C.ink })
      y += 13
    }
    for (const s of detailLines) {
      p.text(L, y - 1, s, { size: 8.5, color: C.muted })
      y += 11.5
    }
    p.textRight(xQty, top, String(item.quantity), { size: 10, color: C.body })
    p.textRight(xUnit, top, item.unitPrice, { size: 10, color: C.body })
    p.textRight(R, top, item.amount, { size: 10, font: 'B', color: C.ink })
    y += 2
    p.line(L, y, R, y, C.line)
    y += 16
  }

  // ── Totals ──────────────────────────────────────────────────────────
  const tl = R - 230
  ensure(doc.totals.length * 18 + 60)
  y += 2
  for (const t of doc.totals) {
    if (t.strong) {
      p.line(tl, y - 9, R, y - 9, C.line)
      y += 4
      p.text(tl, y, t.label, { size: 11, font: 'B', color: C.ink })
      p.textRight(R, y, t.value, { size: 11, font: 'B', color: C.ink })
      y += 19
    } else {
      p.text(tl, y, t.label, { size: 9.5, color: t.muted ? C.muted : C.body })
      p.textRight(R, y, t.value, { size: 9.5, color: t.muted ? C.muted : C.body })
      y += 16
    }
  }
  if (doc.balanceDue) {
    y += 4
    p.rect(tl - 12, y - 4, R - tl + 12, 30, C.accentSoft, 6)
    p.text(tl, y + 15, 'Amount due', { size: 11, font: 'B', color: C.accent })
    p.textRight(R - 10, y + 15, doc.balanceDue, { size: 12, font: 'B', color: C.accent })
    y += 40
  } else if (doc.paidNote) {
    y += 4
    p.rect(tl - 12, y - 4, R - tl + 12, 28, TONE.paid.bg, 6)
    p.textCenter((tl - 12 + R) / 2, y + 14, doc.paidNote, { size: 10, font: 'B', color: TONE.paid.fg })
    y += 38
  }

  // ── How to pay ──────────────────────────────────────────────────────
  if (doc.payment) {
    const pay = doc.payment
    const bankH = pay.accounts.reduce((n, a) => n + 18 + a.rows.length * 13, 0)
    const instr = pay.instructions ? wrapText(pay.instructions, R - L - 32, 8.5) : []
    const boxH = 46 + (pay.online ? 26 : 0) + bankH + instr.length * 11.5 + 14
    ensure(Math.min(boxH, CONTENT_BOTTOM - 60) + 20)
    y += 12
    const top = y
    p.rect(L, top, R - L, boxH, '#ffffff', 8)
    p.line(L, top, R, top, C.line)
    p.text(L + 16, y + 22, 'HOW TO PAY', { size: 7.5, font: 'B', color: C.faint })
    p.textRight(R - 16, y + 22, `Reference: ${pay.reference}`, { size: 8.5, font: 'B', color: C.body })
    y += 40
    if (pay.online) {
      p.text(L + 16, y, 'Pay online in your customer panel:', { size: 9, color: C.body })
      p.text(L + 16 + textWidth('Pay online in your customer panel: ', 9), y, pay.viewUrl, { size: 9, font: 'B', color: C.accent })
      y += 22
    }
    for (const a of pay.accounts) {
      p.text(L + 16, y, a.label, { size: 9.5, font: 'B', color: C.ink })
      y += 14
      for (const r of a.rows) {
        p.text(L + 16, y, r.label, { size: 8.5, color: C.muted })
        p.text(L + 130, y, r.value, { size: 8.5, font: 'B', color: C.body })
        y += 13
      }
      y += 4
    }
    for (const s of instr) {
      p.text(L + 16, y, s, { size: 8.5, color: C.muted })
      y += 11.5
    }
    if (!pay.online && !pay.accounts.length) {
      p.text(L + 16, y, `View this invoice and how to pay: ${pay.viewUrl}`, { size: 9, color: C.body })
      y += 14
    }
    y = top + boxH + 10
  }

  // ── Notes ───────────────────────────────────────────────────────────
  if (doc.notes) {
    const lines = wrapText(doc.notes, R - L, 9)
    ensure(Math.min(lines.length, 12) * 12 + 30)
    y += 14
    p.text(L, y, 'NOTES', { size: 7.5, font: 'B', color: C.faint })
    y += 14
    for (const s of lines.slice(0, 30)) {
      ensure(12)
      p.text(L, y, s, { size: 9, color: C.body })
      y += 12
    }
  }

  // ── Footer on every page ────────────────────────────────────────────
  const pages = p.pageCount
  for (let i = 0; i < pages; i++) {
    p.onPage(i, () => {
      p.line(L, FOOTER_Y - 14, R, FOOTER_Y - 14, C.line)
      p.text(L, FOOTER_Y, i === pages - 1 ? 'Thank you for your business.' : `${doc.title} ${doc.number}`, {
        size: 8.5,
        font: i === pages - 1 ? 'B' : 'R',
        color: C.body,
      })
      p.text(L, FOOTER_Y + 12, [doc.seller.name, doc.seller.domain, doc.seller.email].filter(Boolean).join('  ·  '), {
        size: 7.5,
        color: C.faint,
      })
      p.textRight(R, FOOTER_Y, `Page ${i + 1} of ${pages}`, { size: 8, color: C.faint })
    })
  }

  return p.build()
}
