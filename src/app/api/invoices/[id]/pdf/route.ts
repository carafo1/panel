import { NextResponse } from 'next/server'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { loadInvoiceDocument } from '@/lib/invoice-document-server'
import { renderInvoicePdf } from '@/lib/pdf'
import { loadInvoiceLogo } from '@/lib/pdf-image'

/**
 * GET /api/invoices/:id/pdf
 *
 * Downloadable PDF for an invoice, drawn from the same invoice document as the
 * invoice view in Billing (lib/invoice-document). A customer may fetch their
 * OWN invoice; admins may fetch any. A browser opening the download link sends
 * the httpOnly session cookie, which the proxy turns into the Authorization
 * header; API clients send the header themselves. (A `?token=` query parameter
 * used to be accepted; a login token in a URL leaks into access logs and
 * browser history.)
 *
 * `?download=1` forces a save dialog; otherwise the browser previews it.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    const decoded = token ? await verifyTokenFresh(token) : null
    if (!decoded) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id } = await context.params
    const result = await loadInvoiceDocument(id, decoded)
    if (!result.ok) {
      // Don't reveal that the invoice exists to someone it doesn't belong to.
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
    }

    const pdf = renderInvoicePdf(result.doc, { logo: loadInvoiceLogo() })
    const disposition = new URL(request.url).searchParams.get('download') === '1' ? 'attachment' : 'inline'

    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${disposition}; filename="${result.doc.number}.pdf"`,
        'Content-Length': String(pdf.length),
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (error) {
    console.error('[invoices/pdf] failed:', error)
    return NextResponse.json({ error: 'Could not generate the PDF' }, { status: 500 })
  }
}
