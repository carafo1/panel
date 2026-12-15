import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { removeFolderProtection, FolderProtectionError } from '@/lib/vps/folder-protection'

/**
 *   DELETE /api/hosting/[id]/php/protected-folders/[protectionId]
 *
 * Remove one user from a protected folder; the folder is unprotected when its
 * last user goes. The id must belong to this website (another website's id is
 * a 404). Permission: configure.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; protectionId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id, protectionId } = await params
    const access = await requireProjectAccess(decoded, id, 'configure')
    if (!access.ok) return access.response

    const change = await removeFolderProtection(id, protectionId)
    await logAudit({
      userId: decoded.userId,
      action: 'project.folder_protection.remove',
      resource: 'project',
      resourceId: id,
      req: request,
      metadata: { path: change.path || '/', username: change.username },
    })
    return NextResponse.json(change)
  } catch (err) {
    if (err instanceof FolderProtectionError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status })
    }
    console.error('Protected folders DELETE error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
