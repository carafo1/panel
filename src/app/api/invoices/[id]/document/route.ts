import { NextResponse } from 'next/server'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { loadInvoiceDocument } from '@/lib/invoice-document-server'

/**
 * GET /api/invoices/:id/document
 *
 * The invoice as the customer reads it (lib/invoice-document): seller, billed
 * to, dates, lines, totals, status, amount due and how to pay. The invoice view
 * in Billing renders this, and the PDF is drawn from the same document, so the
 * two always match. Same access rule as the PDF: the owner, or an admin.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    const decoded = token ? await verifyTokenFresh(token) : null
    if (!decoded) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { id } = await context.params
    const result = await loadInvoiceDocument(id, decoded)
    if (!result.ok) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })

    return NextResponse.json({ document: result.doc }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[invoices/document] failed:', error)
    return NextResponse.json({ error: 'Could not load the invoice' }, { status: 500 })
  }
}
