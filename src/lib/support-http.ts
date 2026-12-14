/** Shared request plumbing for the /api/support routes. */
import { NextResponse } from 'next/server'
import { extractTokenFromHeader, verifyTokenFresh } from '@/lib/auth'
import { SupportError, type Viewer } from '@/lib/support'
import {
  ATTACHMENT_REQUEST_MAX_BYTES,
  AttachmentError,
  readFormFiles,
  type IncomingFile,
} from '@/lib/support-attachments'
import { declaredBodyLength } from '@/lib/request-limits'

export async function supportViewer(request: Request): Promise<Viewer | null> {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const auth = token ? await verifyTokenFresh(token) : null
  return auth ? { userId: auth.userId, role: auth.role, email: auth.email } : null
}

export const unauthorized = () => NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })

/**
 * The fields and files of a ticket or message request. JSON stays supported
 * (no files); multipart/form-data carries the same fields plus `files`.
 * An oversized body is refused from its declared length before it is read.
 */
export async function readSupportBody(request: Request): Promise<{ fields: Record<string, unknown>; files: IncomingFile[] }> {
  const type = (request.headers.get('content-type') || '').toLowerCase()
  if (!type.startsWith('multipart/form-data')) {
    const fields = await request.json().catch(() => ({}))
    return { fields: fields && typeof fields === 'object' ? (fields as Record<string, unknown>) : {}, files: [] }
  }
  const declared = declaredBodyLength(request)
  if (declared !== null && declared > ATTACHMENT_REQUEST_MAX_BYTES) {
    throw new AttachmentError('The attachments are too large: up to 5 files of 10 MB each.', 413)
  }
  const form = await request.formData().catch(() => null)
  if (!form) throw new AttachmentError('Could not read the upload. Please try again.')
  const fields: Record<string, unknown> = {}
  for (const key of ['subject', 'body', 'category', 'priority', 'projectId', 'internal']) {
    const v = form.get(key)
    if (typeof v === 'string') fields[key] = key === 'internal' ? v === 'true' : v
  }
  return { fields, files: await readFormFiles(form) }
}

export function supportFailure(error: unknown, label: string) {
  if (error instanceof SupportError) return NextResponse.json({ error: error.message }, { status: error.status })
  if (error instanceof AttachmentError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.status, headers: error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : undefined }
    )
  }
  console.error(label, error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}
