/**
 * POST /api/admin/broadcast
 *
 * Tell customers something — planned maintenance, an incident, a price change.
 * There was no way to reach them at all: notifications were only ever raised
 * by automated events, so an operator with news had to email people by hand
 * out of the database.
 *
 * **Preview by default.** A call without `confirm: true` sends nothing and
 * returns who WOULD be reached, with a sample. Broadcasting is irreversible
 * and outward-facing — an operator who mis-picks the audience cannot unsend
 * it — so the destructive step is opt-in rather than the default.
 *
 * In-app notifications are the primary channel and always written. Email is
 * opt-in per broadcast, because most announcements do not warrant landing in
 * everyone's inbox, and a mail server that suddenly emits hundreds of
 * identical messages is how a sending domain gets a reputation problem.
 *
 * **Sent in the background, exactly once.** Confirming enqueues a
 * `send_broadcast` job (lib/broadcast) and returns 202 with its id; the job
 * sends in chunks and saves its progress, so a crash resumes rather than
 * re-sending. An idempotency key (Idempotency-Key header or `idempotencyKey`,
 * or a digest of the content for 10 minutes) makes a retried request return
 * the same broadcast instead of a second one.
 *
 * GET /api/admin/broadcast?jobId=…  → progress of one broadcast.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import {
  resolveRecipients,
  broadcastKey,
  enqueueBroadcast,
  readProgress,
  BROADCAST_JOB_TYPE,
} from '@/lib/broadcast'

const schema = z.object({
  title: z.string().min(3).max(120),
  message: z.string().min(3).max(4000),
  type: z.enum(['info', 'success', 'warning', 'error']).default('info'),
  audience: z
    .enum(['all', 'active', 'suspended', 'with-hosting', 'with-email', 'paying'])
    .default('active'),
  /** Also send it as an email, not just an in-app notification. */
  sendEmail: z.boolean().default(false),
  /** Must be true to actually send. Absent = preview only. */
  confirm: z.boolean().default(false),
  idempotencyKey: z.string().max(200).optional(),
})

export async function GET(request: Request) {
  const auth = await requireAdminRole(request)
  if (!auth) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  const jobId = new URL(request.url).searchParams.get('jobId') || ''
  if (!jobId) return NextResponse.json({ error: 'jobId is required' }, { status: 400 })
  const job = await db.jobQueue.findUnique({ where: { id: jobId } })
  if (!job || job.type !== BROADCAST_JOB_TYPE) {
    return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 })
  }
  let total = 0
  try {
    total = (JSON.parse(job.payload).recipientIds || []).length
  } catch {
    /* unreadable payload: progress shows 0 */
  }
  return NextResponse.json({ jobId: job.id, status: job.status, error: job.error, progress: readProgress(job.result, total) })
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdminRole(request)
    if (!auth) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
    }

    const body = schema.parse(await request.json())
    const recipients = await resolveRecipients(body.audience)

    if (recipients.length === 0) {
      return NextResponse.json(
        { error: 'That audience matches nobody.', audience: body.audience },
        { status: 400 }
      )
    }

    // ── Preview ──
    if (!body.confirm) {
      return NextResponse.json({
        preview: true,
        audience: body.audience,
        recipientCount: recipients.length,
        willEmail: body.sendEmail,
        sample: recipients.slice(0, 5).map((r) => r.email),
        message:
          `This will notify ${recipients.length} customer(s)` +
          (body.sendEmail ? ' and email them.' : ' in the panel only.') +
          ' Send again with confirm: true to go ahead — it cannot be undone.',
      })
    }

    // ── Send (background job, once per idempotency key) ──
    const { key, derived } = broadcastKey({
      clientKey: request.headers.get('idempotency-key') || body.idempotencyKey || null,
      adminUserId: auth.userId,
      title: body.title,
      message: body.message,
      audience: body.audience,
      sendEmail: body.sendEmail,
    })
    const { jobId, duplicate } = await enqueueBroadcast(
      {
        title: body.title,
        message: body.message,
        type: body.type,
        audience: body.audience,
        sendEmail: body.sendEmail,
        recipientIds: recipients.map((r) => r.id),
        adminUserId: auth.userId,
        idempotencyKey: key,
      },
      derived
    )

    if (!duplicate) {
      await logAudit({
        userId: auth.userId,
        action: 'admin.broadcast',
        resource: 'user',
        resourceId: jobId,
        req: request,
        metadata: {
          title: body.title,
          audience: body.audience,
          recipients: recipients.length,
          sendEmail: body.sendEmail,
          jobId,
        },
      }).catch(() => {})
      // Start now rather than waiting for the worker's next tick. The job
      // claim is atomic, so the worker picking it up too is harmless.
      void import('@/lib/automation')
        .then((m) => m.processJob(jobId, { enforceMaxAttempts: true }))
        .catch((err) => console.error('[broadcast] immediate start failed; the worker will run it:', err))
    }

    return NextResponse.json(
      {
        queued: true,
        duplicate,
        jobId,
        recipientCount: recipients.length,
        message: duplicate
          ? 'This broadcast was already sent or is being sent — it was not queued again.'
          : `Sending to ${recipients.length} customer(s) in the background` +
            (body.sendEmail ? ' (panel and email).' : ' (panel only).'),
      },
      { status: duplicate ? 200 : 202 }
    )
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: err.issues[0]?.message || 'Invalid request' },
        { status: 400 }
      )
    }
    console.error('Broadcast error:', err)
    return NextResponse.json({ error: 'Broadcast failed' }, { status: 500 })
  }
}
