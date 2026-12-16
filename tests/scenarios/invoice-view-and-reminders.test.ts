/**
 * Invoices a customer reads in the panel, and the reminders that chase them:
 *  - /api/invoices/:id/document and /pdf: the owner and admins only; anyone
 *    else gets 404, so an id never confirms that an invoice exists.
 *  - lib/invoice-reminders: due-soon once, overdue once (not for a plan's
 *    renewal invoice, which the sweep chases itself), nothing for paid,
 *    void, draft or long-overdue invoices.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as documentRoute from '@/app/api/invoices/[id]/document/route'
import * as pdfRoute from '@/app/api/invoices/[id]/pdf/route'
import { runInvoiceReminders } from '@/lib/invoice-reminders'
import { makeUser, makePlan, authed, params, uid, DAY } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>

let owner: U
let stranger: U
let admin: U
const now = Date.now()

async function invoice(userId: string, data: Record<string, unknown> = {}) {
  return db.invoice.create({
    data: {
      number: uid('INV'),
      userId,
      items: JSON.stringify([{ description: 'Starter — Dec 1 – Dec 31, 2026', quantity: 1, unitPrice: 10, total: 10 }]),
      subtotal: 10,
      total: 10,
      currency: 'USD',
      status: 'unpaid',
      dueDate: new Date(now + 5 * DAY),
      ...data,
    },
  })
}

beforeAll(async () => {
  owner = await makeUser('iv-owner')
  stranger = await makeUser('iv-stranger')
  admin = await makeUser('iv-admin', 'super_admin')
})

describe('reading an invoice in the panel', () => {
  it('the owner gets the full document; it matches the invoice', async () => {
    const inv = await invoice(owner.id, { creditApplied: 2 })
    const res = await documentRoute.GET(authed(owner.token, `/api/invoices/${inv.id}/document`), params({ id: inv.id }))
    expect(res.status).toBe(200)
    const { document } = await res.json()
    expect(document.number).toBe(inv.number)
    expect(document.balanceDue).toBe('$8.00')
    expect(document.status.label).toBe('Due')
    expect(document.lines[0].description).toBe('Starter')
    expect(document.payment.viewUrl).toContain(`invoice=${inv.id}`)
  })

  it("someone else's invoice is not found; an admin can read it", async () => {
    const inv = await invoice(owner.id)
    const other = await documentRoute.GET(authed(stranger.token, `/api/invoices/${inv.id}/document`), params({ id: inv.id }))
    expect(other.status).toBe(404)
    const pdfOther = await pdfRoute.GET(authed(stranger.token, `/api/invoices/${inv.id}/pdf`), params({ id: inv.id }))
    expect(pdfOther.status).toBe(404)
    const asAdmin = await documentRoute.GET(authed(admin.token, `/api/invoices/${inv.id}/document`), params({ id: inv.id }))
    expect(asAdmin.status).toBe(200)
    const anon = await documentRoute.GET(authed(null, `/api/invoices/${inv.id}/document`), params({ id: inv.id }))
    expect(anon.status).toBe(401)
  })

  it('the PDF opens inline, or downloads with ?download=1', async () => {
    const inv = await invoice(owner.id)
    const view = await pdfRoute.GET(authed(owner.token, `/api/invoices/${inv.id}/pdf`), params({ id: inv.id }))
    expect(view.status).toBe(200)
    expect(view.headers.get('content-type')).toBe('application/pdf')
    expect(view.headers.get('content-disposition')).toStartWith('inline;')
    const bytes = Buffer.from(await view.arrayBuffer()).toString('latin1')
    expect(bytes.startsWith('%PDF-')).toBe(true)
    const dl = await pdfRoute.GET(authed(owner.token, `/api/invoices/${inv.id}/pdf?download=1`), params({ id: inv.id }))
    expect(dl.headers.get('content-disposition')).toBe(`attachment; filename="${inv.number}.pdf"`)
  })
})

describe('invoice reminders', () => {
  it('sends due-soon and overdue once each, and only where they apply', async () => {
    const u = await makeUser('iv-remind')
    const plan = await makePlan()
    const sub = await db.subscription.create({
      data: {
        userId: u.id,
        planId: plan.id,
        status: 'active',
        currentPeriodStart: new Date(now - 10 * DAY),
        currentPeriodEnd: new Date(now + 20 * DAY),
      },
    })

    const soon = await invoice(u.id, { dueDate: new Date(now + 2 * DAY) })
    const overdue = await invoice(u.id, { dueDate: new Date(now - 2 * DAY) })
    const planOverdue = await invoice(u.id, { dueDate: new Date(now - 2 * DAY), subscriptionId: sub.id })
    const planSoon = await invoice(u.id, { dueDate: new Date(now + 2 * DAY), subscriptionId: sub.id })
    const later = await invoice(u.id, { dueDate: new Date(now + 10 * DAY) })
    const ancient = await invoice(u.id, { dueDate: new Date(now - 40 * DAY) })
    const paid = await invoice(u.id, { dueDate: new Date(now + 2 * DAY), status: 'paid', amountPaid: 10 })
    const voided = await invoice(u.id, { dueDate: new Date(now - 2 * DAY), status: 'void' })
    const draft = await invoice(u.id, { dueDate: new Date(now + 2 * DAY), status: 'draft' })
    const coveredByCredit = await invoice(u.id, { dueDate: new Date(now + 2 * DAY), creditApplied: 10 })

    await runInvoiceReminders(new Date(now))

    const rows = await db.invoice.findMany({
      where: { userId: u.id },
      select: { id: true, remindedDueSoonAt: true, remindedOverdueAt: true },
    })
    const by = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(by[soon.id].remindedDueSoonAt).not.toBeNull()
    expect(by[overdue.id].remindedOverdueAt).not.toBeNull()
    expect(by[planSoon.id].remindedDueSoonAt).not.toBeNull()
    expect(by[planOverdue.id].remindedOverdueAt).toBeNull() // the sweep's own notice covers it
    for (const quiet of [later, ancient, paid, voided, draft, coveredByCredit]) {
      expect(by[quiet.id].remindedDueSoonAt).toBeNull()
      expect(by[quiet.id].remindedOverdueAt).toBeNull()
    }

    const notes = await db.notification.findMany({ where: { userId: u.id }, select: { title: true, message: true, link: true } })
    const soonNote = notes.find((n) => n.message.includes(soon.number))
    expect(soonNote?.title).toBe('Invoice due soon')
    expect(soonNote?.link).toBe(`/?tab=billing&invoice=${soon.id}`)
    expect(notes.find((n) => n.message.includes(overdue.number))?.title).toBe('Invoice overdue')

    // A second sweep sends nothing new.
    const before = notes.length
    await runInvoiceReminders(new Date(now + 60 * 1000))
    expect(await db.notification.count({ where: { userId: u.id } })).toBe(before)
  })
})
