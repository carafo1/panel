/**
 * Settings → Platform.
 *
 * GET   /api/admin/platform — identity (saved values and the env defaults
 *       they fall back to), maintenance mode, feature flags and integration
 *       status. Operators. Never a secret.
 * PATCH /api/admin/platform — SUPER ADMIN: { section: 'identity', values }
 *       or { section: 'maintenance', values: { enabled, message, blockOrders,
 *       blockSignups } }, with a reason. Audited with before / after.
 */
import { NextResponse } from 'next/server'
import { requireAdminRole, requireSuperAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import {
  PlatformSettingsError,
  getMaintenance,
  identityDefaults,
  saveIdentity,
  saveMaintenance,
  savedIdentity,
} from '@/lib/platform-settings'
import { featureFlags, integrationStatuses } from '@/lib/platform-status'
import { BRAND_DOMAIN, MAIL_SERVER_HOSTNAME, NO_REPLY_EMAIL, NS1_HOSTNAME, NS2_HOSTNAME, panelBaseUrl } from '@/lib/brand-config'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    const [identity, maintenance, flags, integrations] = await Promise.all([savedIdentity(), getMaintenance(), featureFlags(), integrationStatuses()])
    return NextResponse.json({
      canEdit: admin.role === 'super_admin',
      identity: { saved: identity, defaults: identityDefaults() },
      // Set by the environment; shown, not editable here.
      environment: [
        { key: 'BRAND_DOMAIN', label: 'Brand domain', value: BRAND_DOMAIN },
        { key: 'APP_URL', label: 'Panel address', value: panelBaseUrl() },
        { key: 'NO_REPLY_EMAIL', label: 'Sender address', value: NO_REPLY_EMAIL },
        { key: 'MAIL_SERVER_HOSTNAME', label: 'Mail server', value: MAIL_SERVER_HOSTNAME },
        { key: 'NS1_HOSTNAME / NS2_HOSTNAME', label: 'Nameservers', value: `${NS1_HOSTNAME}, ${NS2_HOSTNAME}` },
      ],
      maintenance,
      flags,
      integrations,
    })
  } catch (error) {
    console.error('[admin/platform] GET failed:', error)
    return NextResponse.json({ error: 'Could not load platform settings' }, { status: 500 })
  }
}

export async function PATCH(request: Request) {
  const admin = await requireSuperAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Super admin access required' }, { status: 403 })
  if (admin.impersonatedBy) return NextResponse.json({ error: 'Not available during support access' }, { status: 403 })
  const body = (await request.json().catch(() => ({}))) as { section?: unknown; values?: unknown; reason?: unknown }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : ''
  if (reason.length < 3) return NextResponse.json({ error: 'A reason is required.' }, { status: 400 })

  try {
    if (body.section === 'identity') {
      const before = await savedIdentity()
      const after = await saveIdentity(body.values, admin.userId)
      await logAudit({ userId: admin.userId, action: 'admin.platform.identity_updated', resource: 'platform', req: request, metadata: { reason, before, after } })
      return NextResponse.json({ success: true, message: 'Platform identity saved.', identity: after })
    }
    if (body.section === 'maintenance') {
      const before = await getMaintenance()
      const after = await saveMaintenance(body.values, admin.userId)
      await logAudit({
        userId: admin.userId,
        action: after.enabled ? (before.enabled ? 'admin.platform.maintenance_updated' : 'admin.platform.maintenance_on') : 'admin.platform.maintenance_off',
        resource: 'platform',
        req: request,
        metadata: { reason, before, after },
      })
      return NextResponse.json({
        success: true,
        message: after.enabled ? 'Maintenance mode is on.' : 'Maintenance mode is off.',
        maintenance: after,
      })
    }
    return NextResponse.json({ error: 'section must be identity or maintenance' }, { status: 400 })
  } catch (error) {
    if (error instanceof PlatformSettingsError) return NextResponse.json({ error: error.message }, { status: error.status })
    console.error('[admin/platform] PATCH failed:', error)
    return NextResponse.json({ error: 'Could not save platform settings' }, { status: 500 })
  }
}
