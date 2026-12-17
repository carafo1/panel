/**
 * Invoice document: one description of an invoice for every place a customer
 * reads it — the PDF (lib/pdf renderInvoicePdf) and the invoice view in
 * Billing (components/billing/invoice-viewer). Both render this, so they can
 * never disagree about a total, a status or how to pay.
 *
 * Pure and dependency-free (unit-tested in tests/unit/invoice-document.test.ts).
 * The server part that loads an invoice and checks access is
 * lib/invoice-document-server.
 */
import { formatDay, formatPeriod } from '@/lib/format-day'

export type InvoiceTone = 'paid' | 'due' | 'overdue' | 'muted'

/** What a line pays for, shown on every invoice line so it is never unclear. */
export type ServiceKind = 'hosting' | 'email' | 'domain' | 'other'

export const SERVICE_KIND_LABEL: Record<ServiceKind, string> = {
  hosting: 'Web hosting',
  email: 'Email hosting',
  domain: 'Domain',
  other: 'Service',
}

const DOMAIN_ORDER_LABEL: Record<string, string> = {
  register: 'Domain registration',
  renew: 'Domain renewal',
  transfer: 'Domain transfer',
}

/**
 * The service an invoice is for, from what it is attached to: a plan
 * (hosting or email) or a domain order. Null when it is attached to neither
 * (an admin invoice): each line's text decides then.
 */
export function invoiceServiceKind(ctx: {
  planIsEmail?: boolean | null
  hasPlan?: boolean
  hasDomainOrder?: boolean
}): ServiceKind | null {
  if (ctx.hasDomainOrder) return 'domain'
  if (ctx.hasPlan) return ctx.planIsEmail ? 'email' : 'hosting'
  return null
}

/** A line's service: words in its text first (an invoice can mix), else the invoice's. */
export function lineServiceKind(text: string, fallback: ServiceKind | null): ServiceKind {
  const t = text.toLowerCase()
  if (/\bemail\b|\bmailbox(es)?\b/.test(t)) return 'email'
  if (/\bdomain\b|\bregistration\b|\btransfer\b|\b[a-z0-9-]+\.[a-z]{2,}\b/.test(t)) return 'domain'
  if (/\bhosting\b|\bwebsite\b/.test(t)) return 'hosting'
  return fallback ?? 'other'
}

export interface InvoiceBankAccount {
  label: string
  rows: Array<{ label: string; value: string }>
}

export interface InvoiceDocument {
  id: string
  title: 'Invoice' | 'Credit note'
  number: string
  status: { label: string; tone: InvoiceTone }
  seller: { name: string; domain: string; email: string | null; lines: string[] }
  billTo: { name: string; email: string }
  dates: Array<{ label: string; value: string }>
  lines: Array<{
    /** Web hosting / Email hosting / Domain registration … */
    kindLabel: string
    kind: ServiceKind
    description: string
    detail: string | null
    quantity: number
    unitPrice: string
    amount: string
  }>
  /** Pay from Billing; false for a domain order, which is paid from Domains. */
  payInPanel: boolean
  totals: Array<{ label: string; value: string; strong?: boolean; muted?: boolean }>
  currency: string
  /** Formatted balance still to pay, or null when nothing is due. */
  balanceDue: string | null
  balanceDueAmount: number
  /** "Paid in full on Dec 1, 2026" for a settled invoice. */
  paidNote: string | null
  notes: string | null
  /** How to pay; null when nothing is due (paid, void, refunded, credit note). */
  payment: {
    viewUrl: string
    online: boolean
    reference: string
    accounts: InvoiceBankAccount[]
    instructions: string | null
  } | null
  viewUrl: string
}

export interface InvoiceDocumentInput {
  invoice: {
    id: string
    number: string
    status: string
    type?: string | null
    createdAt: Date
    dueDate?: Date | null
    paidAt?: Date | null
    periodStart?: Date | null
    periodEnd?: Date | null
    currency: string
    subtotal: number
    discount?: number | null
    couponCode?: string | null
    tax?: number | null
    taxName?: string | null
    creditApplied?: number | null
    total: number
    amountPaid?: number | null
    amountRefunded?: number | null
    notes?: string | null
    /** JSON array of { description, quantity, unitPrice, total }. */
    items?: string | null
  }
  /** Fallback line when the invoice has no items (older invoices). */
  planName?: string | null
  /** What the invoice is attached to, for each line's service label. */
  service?: {
    hasPlan?: boolean
    planIsEmail?: boolean | null
    /** register | renew | transfer when the invoice is for a domain order. */
    domainOrderType?: string | null
  }
  customer: { name?: string | null; email: string }
  seller: { name: string; domain: string; email?: string | null; lines?: string[] }
  payment: {
    /** A card / mobile-money method is available in the panel. */
    online: boolean
    /** lib/payment-methods manualPaymentDetails, when bank transfer is on. */
    manual: {
      instructions: string | null
      accounts: Array<{
        label: string | null
        accountName: string | null
        accountNumber: string | null
        iban: string | null
        swift: string | null
        phone: string | null
        note: string | null
      }>
    } | null
  }
  /** Panel origin, e.g. https://panel.apsamo.com */
  appUrl: string
  now?: Date
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100

/** "$4.99", "€12.00"; an unknown code as "XYZ 4.99". */
export function formatInvoiceMoney(amount: number, currency: string): string {
  const code = (currency || 'USD').toUpperCase()
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(round2(amount))
  } catch {
    return `${code} ${round2(amount).toFixed(2)}`
  }
}

const MONTH = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec'
const OLD_DATE = new RegExp(`\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (${MONTH}) (\\d{2}) (\\d{4})\\b`, 'g')

/**
 * Item text as people read it. Invoices raised before lib/format-day carry
 * "Tue Dec 01 2026 to Thu Dec 31 2026"; that becomes "Dec 1, 2026 – Dec 31, 2026".
 */
export function tidyItemText(s: string): string {
  return s
    .replace(OLD_DATE, (_m, mon: string, day: string, year: string) => `${mon} ${Number(day)}, ${year}`)
    .replace(new RegExp(`(\\d{4}) to ((?:${MONTH}) \\d)`, 'g'), '$1 – $2')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "Starter — Dec 1 – Dec 31, 2026" → description "Starter", detail "Dec 1 – Dec 31, 2026". */
function splitLine(text: string): { description: string; detail: string | null } {
  const t = tidyItemText(text)
  const i = t.indexOf(' — ')
  if (i > 0) return { description: t.slice(0, i).trim(), detail: t.slice(i + 3).trim() || null }
  return { description: t || 'Item', detail: null }
}

function parseItems(raw: string | null | undefined) {
  try {
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.map((i) => ({
      description: String(i?.description ?? 'Item'),
      quantity: Number(i?.quantity ?? 1) || 1,
      unitPrice: Number(i?.unitPrice ?? 0) || 0,
      total: Number(i?.total ?? 0) || 0,
    }))
  } catch {
    return []
  }
}

export function invoiceStatus(
  inv: { status: string; type?: string | null; dueDate?: Date | null },
  balance: number,
  now: Date
): { label: string; tone: InvoiceTone } {
  const s = inv.status
  if (s === 'void' || s === 'cancelled') return { label: 'Void', tone: 'muted' }
  if (s === 'refunded') return { label: 'Refunded', tone: 'muted' }
  if (inv.type === 'credit_note') return { label: 'Credit note', tone: 'muted' }
  if (s === 'paid' || balance <= 0.009) return { label: 'Paid', tone: 'paid' }
  if (inv.dueDate && inv.dueDate.getTime() < now.getTime()) return { label: 'Overdue', tone: 'overdue' }
  if (s === 'partially_paid') return { label: 'Part paid', tone: 'due' }
  return { label: 'Due', tone: 'due' }
}

export function buildInvoiceDocument(input: InvoiceDocumentInput): InvoiceDocument {
  const { invoice: inv, customer, seller } = input
  const now = input.now ?? new Date()
  const currency = (inv.currency || 'USD').toUpperCase()
  const money = (n: number) => formatInvoiceMoney(n, currency)
  const isCreditNote = inv.type === 'credit_note'

  const discount = round2(inv.discount || 0)
  const tax = round2(inv.tax || 0)
  const credit = round2(inv.creditApplied || 0)
  const paid = round2(inv.amountPaid || 0)
  const refunded = round2(inv.amountRefunded || 0)
  const closed = ['void', 'cancelled', 'refunded'].includes(inv.status) || isCreditNote
  const balance = closed || inv.status === 'paid' ? 0 : Math.max(0, round2(inv.total - credit - paid))
  const status = invoiceStatus(inv, balance, now)

  let items = parseItems(inv.items)
  if (!items.length) {
    items = [{ description: input.planName || 'Service', quantity: 1, unitPrice: inv.subtotal, total: inv.subtotal }]
  }
  const invoiceKind = invoiceServiceKind({
    hasPlan: input.service?.hasPlan,
    planIsEmail: input.service?.planIsEmail,
    hasDomainOrder: !!input.service?.domainOrderType,
  })
  const orderLabel = input.service?.domainOrderType ? DOMAIN_ORDER_LABEL[input.service.domainOrderType] : undefined
  const lines = items.slice(0, 40).map((i) => {
    const { description, detail } = splitLine(i.description)
    const kind = lineServiceKind(i.description, invoiceKind)
    const kindLabel = kind === 'domain' && orderLabel ? orderLabel : SERVICE_KIND_LABEL[kind]
    return { kind, kindLabel, description, detail, quantity: i.quantity, unitPrice: money(i.unitPrice), amount: money(i.total) }
  })

  const totals: InvoiceDocument['totals'] = [{ label: 'Subtotal', value: money(inv.subtotal) }]
  if (discount > 0) totals.push({ label: `Discount${inv.couponCode ? ` (${inv.couponCode})` : ''}`, value: `−${money(discount)}` })
  if (tax > 0) totals.push({ label: inv.taxName || 'Tax', value: money(tax) })
  totals.push({ label: 'Total', value: money(inv.total), strong: true })
  if (credit > 0) totals.push({ label: 'Account credit', value: `−${money(credit)}`, muted: true })
  if (paid > 0) totals.push({ label: 'Paid', value: `−${money(paid)}`, muted: true })
  if (refunded > 0) totals.push({ label: 'Refunded', value: money(refunded), muted: true })

  const dates: InvoiceDocument['dates'] = [{ label: 'Issued', value: formatDay(inv.createdAt) }]
  if (inv.dueDate && balance > 0) dates.push({ label: 'Due', value: formatDay(inv.dueDate) })
  if (inv.paidAt) dates.push({ label: 'Paid', value: formatDay(inv.paidAt) })
  if (inv.periodStart && inv.periodEnd) dates.push({ label: 'Service period', value: formatPeriod(inv.periodStart, inv.periodEnd) })

  const base = input.appUrl.replace(/\/+$/, '')
  const viewUrl = `${base}/?tab=billing&invoice=${encodeURIComponent(inv.id)}`

  const accounts: InvoiceBankAccount[] = (input.payment.manual?.accounts ?? [])
    .filter((a) => a.label)
    .map((a) => ({
      label: a.label as string,
      rows: (
        [
          ['Account holder', a.accountName],
          ['Account number', a.accountNumber],
          ['IBAN', a.iban],
          ['SWIFT / BIC', a.swift],
          ['Number', a.phone],
          ['Details', a.note],
        ] as Array<[string, string | null]>
      )
        .filter(([, v]) => v && v.trim())
        .map(([label, v]) => ({ label, value: (v as string).trim() })),
    }))

  return {
    id: inv.id,
    title: isCreditNote ? 'Credit note' : 'Invoice',
    number: inv.number,
    status,
    seller: { name: seller.name, domain: seller.domain, email: seller.email || null, lines: (seller.lines ?? []).slice(0, 6) },
    billTo: { name: customer.name?.trim() || customer.email, email: customer.email },
    dates,
    lines,
    totals,
    currency,
    balanceDue: balance > 0 ? money(balance) : null,
    balanceDueAmount: balance,
    paidNote: status.tone === 'paid' ? (inv.paidAt ? `Paid in full on ${formatDay(inv.paidAt)}` : 'Paid in full') : null,
    notes: inv.notes?.trim() || null,
    payment:
      balance > 0
        ? {
            viewUrl,
            online: input.payment.online,
            reference: inv.number,
            accounts,
            instructions: input.payment.manual?.instructions?.trim() || null,
          }
        : null,
    viewUrl,
    payInPanel: !input.service?.domainOrderType,
  }
}
