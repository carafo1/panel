/**
 * API keys across the platform.
 *
 * GET  /api/admin/security/api-keys?q=&page= — owner, name, prefix, created,
 *      last used. Never the key (only its hash is stored anyway).
 * POST /api/admin/security/api-keys — SUPER ADMIN: { keyId, reason } deletes
 *      the key at once. Audited with the reason; the owner is notified.
 */
import { NextResponse } from 'next/server'
import { requireAdminRole, requireSuperAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'
import { apiKeysOverview, revokeApiKeyById, SecurityActionError } from '@/lib/operator-security'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    const sp = new URL(request.url).searchParams
    const data = await apiKeysOverview({ q: sp.get('q') || undefined, page: Number(sp.get('page')) || 1, pageSize: Number(sp.get('pageSize')) || 25 })
    return NextResponse.json({ ...data, canRevoke: admin.role === 'super_admin' })
  } catch (error) {
    console.error('[admin/security/api-keys] list failed:', error)
    return NextResponse.json({ error: 'Could not load API keys' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  const admin = await requireSuperAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Super admin access required' }, { status: 403 })
  const body = (await request.json().catch(() => ({}))) as { keyId?: unknown; reason?: unknown }
  if (typeof body.keyId !== 'string' || !body.keyId) return NextResponse.json({ error: 'keyId is required' }, { status: 400 })
  try {
    const r = await revokeApiKeyById({ keyId: body.keyId, reason: body.reason })
    await logAudit({
      userId: admin.userId,
      action: 'admin.api_key_revoked',
      resource: 'user',
      resourceId: r.key.userId,
      req: request,
      metadata: { keyName: r.key.name, keyPrefix: r.key.prefix, ownerEmail: r.key.user.email, reason: r.reason },
    })
    await createNotification({
      userId: r.key.userId,
      title: 'An API key was revoked',
      message: `Your API key "${r.key.name}" (${r.key.prefix}…) was revoked by our team. Reason: ${r.reason}`,
      type: 'warning',
      category: 'security',
    }).catch(() => {})
    return NextResponse.json({ success: true, message: r.message })
  } catch (error) {
    if (error instanceof SecurityActionError) return NextResponse.json({ error: error.message }, { status: error.status })
    console.error('[admin/security/api-keys] revoke failed:', error)
    return NextResponse.json({ error: 'Could not revoke the key' }, { status: 500 })
  }
}
