import { NextResponse } from 'next/server'
import { attachmentForViewer, isStaff } from '@/lib/support'
import { supportViewer, unauthorized, supportFailure } from '@/lib/support-http'
import { SERVABLE_MIME_TYPES, contentDisposition, readStoredFile } from '@/lib/support-attachments'
import { logAudit } from '@/lib/audit'
import { withRateLimit } from '@/lib/rate-limit'

/**
 * GET /api/support/attachments/[id]
 *
 * The bytes of a ticket attachment. The ticket must belong to the caller, or
 * the caller is an operator; internal-note attachments are operators only.
 * Always `Content-Disposition: attachment` with nosniff and a sandboxing CSP,
 * so nothing renders as a page; <img> thumbnails still work (img ignores the
 * disposition). Operator downloads are audited.
 */
async function getHandler(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const viewer = await supportViewer(request)
    if (!viewer) return unauthorized()
    const { id } = await params
    const a = await attachmentForViewer(id, viewer)
    // Only what the upload check allows is ever served; anything else (a row
    // edited by hand) is treated as missing rather than sent with its type.
    if (!SERVABLE_MIME_TYPES.has(a.mimeType)) return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
    const bytes = await readStoredFile(a.storagePath)

    if (isStaff(viewer)) {
      await logAudit({
        userId: viewer.userId,
        action: 'support.attachment.download',
        resource: 'support_ticket',
        resourceId: a.ticketId,
        req: request,
        metadata: { attachmentId: a.id, ticket: a.ticket.reference, name: a.filename, sha256: a.sha256 },
      })
    }

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': a.mimeType === 'text/plain' ? 'text/plain; charset=utf-8' : a.mimeType,
        'Content-Length': String(bytes.length),
        'Content-Disposition': contentDisposition(a.filename),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'none'; script-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'private, max-age=300',
        Vary: 'Authorization, Cookie',
      },
    })
  } catch (error) {
    return supportFailure(error, '[support] attachment download failed:')
  }
}

// Generous: a ticket page loads every image thumbnail through here.
export const GET = withRateLimit(getHandler, { limit: 240, windowMs: 60_000 })
