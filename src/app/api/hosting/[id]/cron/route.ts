import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { enforceLimit } from '@/lib/plan-limits'
import { logAudit } from '@/lib/audit'
import { listCronJobs, createCronJob } from '@/lib/vps'
import {
  CronInputError,
  validateCronCommand,
  validateCronDescription,
  validateCronScheduleInput,
} from '@/lib/vps/cron'

/**
 * Project Cron Jobs Endpoint (collection)
 * ========================================
 *
 *   GET  /api/hosting/[id]/cron          — list all cron jobs for the project
 *   POST /api/hosting/[id]/cron          — create a new cron job
 *            body: { expression, command, description? }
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
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response
    const jobs = await listCronJobs(projectId)
    return NextResponse.json({ jobs })
  } catch (error) {
    console.error('List cron jobs error:', error)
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
    const access = await requireProjectAccess(decoded, projectId, 'configure')
    if (!access.ok) return access.response

    // Plan limit. The quota for cron jobs was computed for the usage bar but
    // never enforced, so a customer could create them without limit while the
    // bar sat past 100%. Checked before creating anything.
    // Counted against the project owner's plan, not the caller's (team members).
    const denied = await enforceLimit(access.ownerId, 'cronJobs', { role: decoded.role })
    if (denied) return denied

    const body = await request.json().catch(() => ({}))
    // Ranges, minimum interval, command size (2 KB) and single-line rules:
    // see lib/vps/cron. Invalid input is a 400, never a 500.
    let expression: string
    let command: string
    let description: string | null
    try {
      expression = validateCronScheduleInput(body?.expression)
      command = validateCronCommand(body?.command)
      description = validateCronDescription(body?.description)
    } catch (err) {
      if (err instanceof CronInputError) return NextResponse.json({ error: err.message }, { status: 400 })
      throw err
    }

    const job = await createCronJob(projectId, { expression, command, description })

    await logAudit({
      userId: decoded.userId,
      action: 'project.cron.create',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { jobId: job.id, expression, command: command.slice(0, 200) },
    })

    return NextResponse.json({ job }, { status: 201 })
  } catch (error) {
    const msg = 'Internal server error'
    console.error('Create cron job error:', error)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
