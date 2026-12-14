import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { listBackups, isBackupRunning } from '@/lib/vps'
import { startBackupJob } from '@/lib/backup-jobs'
import { db } from '@/lib/db'

/** At most this many backups per website in BACKUP_WINDOW_MS. */
const BACKUPS_PER_WINDOW = 2
const BACKUP_WINDOW_MS = 10 * 60 * 1000

/**
 * Project Backups Endpoint (collection)
 * =====================================
 *
 *   GET  /api/hosting/[id]/backups            — list all backups for the project
 *   POST /api/hosting/[id]/backups            — start a new backup (202)
 *            body: { type?: 'manual' | 'pre-deploy', note?: string }
 *
 * The backup runs in the background (lib/backup-jobs): POST answers at once
 * with the new row's id and status 'running'; the client polls GET (which
 * also says whether a backup is running) until the row is completed,
 * partial or failed. Each row carries its off-site state (offsiteStatus).
 */

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'view')
    if (!access.ok) return access.response
    const [backups, running] = await Promise.all([listBackups(projectId), isBackupRunning(projectId).catch(() => false)])
    return NextResponse.json({ backups, running: running || backups.some((b) => b.status === 'running') })
  } catch (error) {
    console.error('List backups error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response

    // Each backup is a full archive of the site (up to 5 minutes of work on
    // the server, and disk space). Without a limit a script could fill the
    // disk or keep the server busy for every other customer.
    const recentBackups = await db.websiteBackup.count({
      where: { projectId, createdAt: { gt: new Date(Date.now() - BACKUP_WINDOW_MS) } },
    })
    if (recentBackups >= BACKUPS_PER_WINDOW) {
      return NextResponse.json(
        { error: 'A backup was just made for this website. Please wait a few minutes before creating another.' },
        { status: 429, headers: { 'Retry-After': String(BACKUP_WINDOW_MS / 1000) } }
      )
    }

    const body = await request.json().catch(() => ({}))
    const type = body?.type === 'pre-deploy' ? 'pre-deploy' : 'manual'
    const note = typeof body?.note === 'string' ? body.note.slice(0, 500) : null

    const started = await startBackupJob(projectId, { type, note })

    await logAudit({
      userId: decoded.userId,
      action: 'project.backup.create',
      resource: 'project',
      resourceId: projectId,
      req: request,
      status: started.ok ? 'success' : 'failure',
      metadata: { backupId: started.backupId ?? null, status: started.ok ? 'running' : started.code },
    })

    if (!started.ok) {
      return NextResponse.json({ error: started.error, code: started.code }, { status: started.status })
    }

    return NextResponse.json(
      { backup: { id: started.backupId, status: 'running', message: 'Backup started. It runs in the background.' } },
      { status: 202 }
    )
  } catch (error) {
    const msg = 'Internal server error'
    console.error('Create backup error:', error)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
