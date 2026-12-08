import { NextResponse } from 'next/server'
import { CronInputError } from '@/lib/vps/cron'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { updateCronJob, deleteCronJob, runCronJobNow } from '@/lib/vps'

/**
 * Project Cron Job Endpoint (single)
 * ===================================
 *
 *   PATCH  /api/hosting/[id]/cron/[jobId]            — update a cron job
 *              body: { expression?, command?, description?, enabled? }
 *   DELETE /api/hosting/[id]/cron/[jobId]            — delete a cron job
 *   POST   /api/hosting/[id]/cron/[jobId]?action=run — run the job immediately
 */

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; jobId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId, jobId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response
    const existing = await db.cronJob.findFirst({
      where: { id: jobId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: 'Cron job not found' }, { status: 404 })
    }

    const body = await request.json().catch(() => ({}))
    const patch: Record<string, unknown> = {}
    if (body?.expression !== undefined) patch.expression = body.expression
    if (body?.command !== undefined) patch.command = body.command
    if (body?.description !== undefined) patch.description = body.description
    if (body?.enabled !== undefined) patch.enabled = !!body.enabled

    let job: Awaited<ReturnType<typeof updateCronJob>>
    try {
      job = await updateCronJob(jobId, patch)
    } catch (err) {
      // Invalid schedule, command or description: a 400 with the reason.
      if (err instanceof CronInputError) return NextResponse.json({ error: err.message }, { status: 400 })
      throw err
    }

    await logAudit({
      userId: decoded.userId,
      action: 'project.cron.update',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { jobId, patch },
    })

    return NextResponse.json({ job })
  } catch (error) {
    const msg = 'Internal server error'
    console.error('Update cron job error:', error)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; jobId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId, jobId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response
    const existing = await db.cronJob.findFirst({
      where: { id: jobId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: 'Cron job not found' }, { status: 404 })
    }

    await deleteCronJob(jobId)

    await logAudit({
      userId: decoded.userId,
      action: 'project.cron.delete',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { jobId },
    })

    return NextResponse.json({ message: 'Cron job deleted' })
  } catch (error) {
    console.error('Delete cron job error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; jobId: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const { id: projectId, jobId } = await params
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response
    const existing = await db.cronJob.findFirst({
      where: { id: jobId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: 'Cron job not found' }, { status: 404 })
    }

    const url = new URL(request.url)
    const action = url.searchParams.get('action')
    if (action !== 'run') {
      return NextResponse.json(
        { error: 'Unknown action (expected ?action=run)' },
        { status: 400 }
      )
    }

    const result = await runCronJobNow(jobId)

    await logAudit({
      userId: decoded.userId,
      action: 'project.cron.run',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { jobId, status: result.status, exitCode: result.exitCode },
    })

    return NextResponse.json(result)
  } catch (error) {
    // Jobs run only inside the website's container; say so instead of a 500.
    if (error instanceof Error && /has no container yet/.test(error.message)) {
      return NextResponse.json(
        { error: 'The website has no container yet. Deploy and start the website; cron jobs run inside its container.' },
        { status: 409 }
      )
    }
    const msg = 'Internal server error'
    console.error('Run cron job error:', error)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
