import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { addFolderProtection, listFolderProtections, FolderProtectionError } from '@/lib/vps/folder-protection'

/**
 * Password-protected folders of a website (HTTP basic auth, lib/folder-protection)
 * =============================================================================
 *
 *   GET  /api/hosting/[id]/php/protected-folders   — protected folders and their
 *                                                     usernames (never a hash)
 *                                                     (permission: view)
 *   POST /api/hosting/[id]/php/protected-folders   — { path, username, password,
 *                                                     acknowledgeWarning? }
 *                                                     protect a folder for a user, or
 *                                                     change that user's password
 *                                                     (permission: configure)
 *
 * POST refusals: 400 invalid path / username / password; 404 the folder does
 * not exist on the website; 409 CONFIRM_REQUIRED with `warning` (the whole
 * site, wp-admin, folders visitors load assets from) until the request is
 * repeated with acknowledgeWarning: true; 409 UNSUPPORTED (no Apache) or
 * NOT_DEPLOYED; 409 LIMIT.
 *
 * The password is hashed on the server (bcrypt) and never logged or stored
 * in plain text.
 */

function folderProtectionErrorResponse(err: unknown, what: string) {
  if (err instanceof FolderProtectionError) {
    return NextResponse.json(
      { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.warning ? { warning: err.warning } : {}) },
      { status: err.status }
    )
  }
  console.error(`${what} error:`, err)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'view')
    if (!access.ok) return access.response
    const list = await listFolderProtections(id)
    return NextResponse.json({ ...list, canEdit: access.can('configure') })
  } catch (err) {
    return folderProtectionErrorResponse(err, 'Protected folders GET')
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'configure')
    if (!access.ok) return access.response

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'A JSON body is required.' }, { status: 400 })
    }
    const change = await addFolderProtection(id, body as Record<string, unknown>)
    await logAudit({
      userId: decoded.userId,
      action: change.updated ? 'project.folder_protection.password_change' : 'project.folder_protection.add',
      resource: 'project',
      resourceId: id,
      req: request,
      // Folder and username only: never the password.
      metadata: { path: change.path || '/', username: change.username },
    })
    return NextResponse.json(change, { status: change.updated ? 200 : 201 })
  } catch (err) {
    return folderProtectionErrorResponse(err, 'Protected folders POST')
  }
}
