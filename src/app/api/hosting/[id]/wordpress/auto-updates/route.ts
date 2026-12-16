import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { loadSite, SiteToolError } from '@/lib/vps/wordpress'
import {
  AUTO_UPDATE_WINDOW_END_HOUR,
  AUTO_UPDATE_WINDOW_START_HOUR,
  closeStaleRuns,
  isAutoUpdateRunning,
  parseAutoUpdateSettings,
  runView,
  settingsFromRow,
  startManualAutoUpdate,
} from '@/lib/wp-auto-update'

/**
 * Automatic WordPress updates of one site (lib/wp-auto-update.ts).
 *
 *   GET  /api/hosting/[id]/wordpress/auto-updates   settings, pause, recent runs
 *   PUT  /api/hosting/[id]/wordpress/auto-updates   { enabled, core, plugins: all|selected|none, pluginList?, themes }
 *   POST /api/hosting/[id]/wordpress/auto-updates   { action: 'run_now' } — back up, update and check now
 *
 * Same permissions as the rest of WordPress management: reading needs
 * 'view', changing the settings or running now needs 'configure'.
 */

async function auth(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  return token ? verifyTokenFresh(token) : null
}

function failure(error: unknown, label: string) {
  if (error instanceof SiteToolError) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error(label, error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

async function state(projectId: string) {
  await closeStaleRuns(projectId)
  const [row, runs, running] = await Promise.all([
    db.wpAutoUpdateSetting.findUnique({ where: { projectId } }),
    db.wpAutoUpdateRun.findMany({ where: { projectId }, orderBy: { startedAt: 'desc' }, take: 20 }),
    isAutoUpdateRunning(projectId),
  ])
  const s = settingsFromRow(row)
  return {
    settings: { enabled: s.enabled, core: s.core, plugins: s.plugins, pluginList: s.pluginList, themes: s.themes },
    paused: s.pausedAt ? { at: s.pausedAt.toISOString(), reason: s.pausedReason } : null,
    running,
    runs: runs.map(runView),
    schedule: {
      windowStartHour: AUTO_UPDATE_WINDOW_START_HOUR,
      windowEndHour: AUTO_UPDATE_WINDOW_END_HOUR,
      note: `Runs every night between ${String(AUTO_UPDATE_WINDOW_START_HOUR).padStart(2, '0')}:00 and ${String(AUTO_UPDATE_WINDOW_END_HOUR).padStart(2, '0')}:00 (server time), after the site's nightly backup.`,
    },
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'view')
    if (!access.ok) return access.response
    await loadSite(id)
    return NextResponse.json(await state(id), { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return failure(error, '[wordpress auto-updates] GET failed:')
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'configure')
    if (!access.ok) return access.response

    const body = await request.json().catch(() => null)
    const parsed = parseAutoUpdateSettings(body)
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
    await loadSite(id)

    const v = parsed.value
    const before = await db.wpAutoUpdateSetting.findUnique({ where: { projectId: id } })
    const data = {
      enabled: v.enabled,
      core: v.core,
      plugins: v.plugins,
      pluginList: JSON.stringify(v.pluginList),
      themes: v.themes,
      updatedBy: decoded.userId,
      // Saving with updates on is how the owner resumes after a pause.
      ...(v.enabled ? { pausedAt: null, pausedReason: null } : {}),
    }
    await db.wpAutoUpdateSetting.upsert({ where: { projectId: id }, create: { projectId: id, ...data }, update: data })

    await logAudit({
      userId: decoded.userId,
      action: 'project.wordpress.auto_update_settings',
      resource: 'project',
      resourceId: id,
      req: request,
      metadata: {
        ...v,
        resumedAfterPause: !!(before?.pausedAt && v.enabled),
        ...(decoded.impersonatedBy ? { impersonatedBy: decoded.impersonatedBy } : {}),
      },
    }).catch(() => {})

    return NextResponse.json({
      ...(await state(id)),
      message: v.enabled ? 'Automatic updates are on.' : 'Automatic updates are off.',
    })
  } catch (error) {
    return failure(error, '[wordpress auto-updates] PUT failed:')
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null
    if (!body || body.action !== 'run_now') return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    const access = await requireProjectAccess(decoded, id, 'configure')
    if (!access.ok) return access.response
    const { project } = await loadSite(id)
    if (project.status !== 'running') {
      return NextResponse.json({ error: 'This website is not running. Start it from the Container tab first.' }, { status: 409 })
    }

    const started = await startManualAutoUpdate(id, decoded.userId)
    if (!started.ok) return NextResponse.json({ error: started.error }, { status: started.status })

    await logAudit({
      userId: decoded.userId,
      action: 'project.wordpress.auto_update_run_now',
      resource: 'project',
      resourceId: id,
      req: request,
      metadata: decoded.impersonatedBy ? { impersonatedBy: decoded.impersonatedBy } : {},
    }).catch(() => {})

    return NextResponse.json(
      { ...(await state(id)), running: true, message: 'Taking a backup, then updating and checking the site. This can take several minutes.' },
      { status: 202 }
    )
  } catch (error) {
    return failure(error, '[wordpress auto-updates] POST failed:')
  }
}
