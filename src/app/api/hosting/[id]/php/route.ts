import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { getPhpSettings, savePhpSettings, PhpSettingsError } from '@/lib/site-php'

/**
 * PHP settings of a website (lib/php-settings, lib/site-php)
 * ==========================================================
 *
 *   GET /api/hosting/[id]/php   — version, php.ini values, the plan's limits,
 *                                 whether saved settings still wait to be applied
 *                                 (permission: view)
 *   PUT /api/hosting/[id]/php   — save { version, uploadMaxMB, memoryLimitMB,
 *                                 maxExecutionTime, maxInputVars }
 *                                 (permission: configure, like other site settings)
 *
 * Saving does not restart anything: the values reach the site with the next
 * "Apply settings" (WordPress) or "Redeploy" (PHP / Laravel), which the page
 * offers to start right away when the caller may deploy.
 *
 * Errors: 400 { error, errors: [{ field, message }] } for values outside the
 * plan's limits or a version the site type cannot run; 409 for a website that
 * is not a PHP site.
 */

function errorResponse(err: unknown, what: string) {
  if (err instanceof PhpSettingsError) {
    return NextResponse.json({ error: err.message, ...(err.errors.length ? { errors: err.errors } : {}) }, { status: err.status })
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
    const settings = await getPhpSettings(id)
    return NextResponse.json({
      settings,
      canEdit: access.can('configure'),
      canApply: access.can('deploy'),
    })
  } catch (err) {
    return errorResponse(err, 'PHP settings GET')
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'configure')
    if (!access.ok) return access.response

    const body = await request.json().catch(() => null)
    const result = await savePhpSettings(id, body)

    if (result.changed) {
      await logAudit({
        userId: decoded.userId,
        action: result.versionChanged ? 'project.php.version_change' : 'project.php.settings_update',
        resource: 'project',
        resourceId: id,
        req: request,
        metadata: { before: result.before, after: result.after },
      })
    }

    const wp = result.view.appliesWith === 'apply-settings'
    const message = !result.changed
      ? 'Nothing changed.'
      : wp
        ? 'Saved. It takes effect when you apply settings; the website restarts for a few seconds.'
        : 'Saved. It takes effect with the next deploy of this website.'
    return NextResponse.json({
      settings: result.view,
      changed: result.changed,
      versionChanged: result.versionChanged,
      message,
      canApply: access.can('deploy'),
    })
  } catch (err) {
    return errorResponse(err, 'PHP settings PUT')
  }
}
