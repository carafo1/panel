import { NextResponse } from 'next/server'
import { addMessage } from '@/lib/support'
import { supportViewer, unauthorized, supportFailure, readSupportBody } from '@/lib/support-http'
import { withRateLimit } from '@/lib/rate-limit'

/**
 * POST /api/support/tickets/[id]/messages   { body, internal? (staff only) }
 * JSON, or multipart/form-data with the same fields plus up to 5 `files`.
 */
async function postHandler(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const viewer = await supportViewer(request)
    if (!viewer) return unauthorized()
    const { id } = await params
    const { fields, files } = await readSupportBody(request)
    return NextResponse.json({ message: await addMessage(id, viewer, fields, files, request) }, { status: 201 })
  } catch (error) {
    return supportFailure(error, '[support] message failed:')
  }
}

export const POST = withRateLimit(postHandler, { limit: 30, windowMs: 60_000 })
