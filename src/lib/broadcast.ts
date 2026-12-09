/**
 * Admin broadcasts, sent by the background job queue.
 *
 * The broadcast route used to notify and email every recipient inside the
 * HTTP request: a large audience timed out half way, and the operator's retry
 * sent the whole thing again to the people who already had it. Now:
 *
 *   - the route resolves the audience ONCE and enqueues a `send_broadcast`
 *     job (lib/automation runs it via the worker), returning at once;
 *   - an idempotency key (given by the client, or derived from the content)
 *     makes a retried request return the existing broadcast instead of
 *     queueing a second one;
 *   - the job sends in chunks and records how far it got after each one, so
 *     a crash or retry resumes where it stopped instead of starting over;
 *   - names and the message are HTML-escaped in the email body.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendEmail, escapeHtml } from '@/lib/email'
import { rateLimit } from '@/lib/rate-limit'

export const BROADCAST_JOB_TYPE = 'send_broadcast'
export const BROADCAST_CHUNK_SIZE = 50
/** Without an explicit key, the same content from the same admin is a duplicate for this long. */
export const DERIVED_KEY_WINDOW_MS = 10 * 60 * 1000

export type Audience = 'all' | 'active' | 'suspended' | 'with-hosting' | 'with-email' | 'paying'

export interface BroadcastPayload {
  title: string
  message: string
  type: 'info' | 'success' | 'warning' | 'error'
  audience: Audience
  sendEmail: boolean
  recipientIds: string[]
  adminUserId: string
  idempotencyKey: string
}

export interface BroadcastProgress {
  total: number
  /** Index of the next recipient to process. */
  nextIndex: number
  notified: number
  emailed: number
  failed: number
  done: boolean
}

/** Resolve an audience to real recipients. */
export async function resolveRecipients(audience: Audience) {
  const select = { id: true, email: true, name: true, status: true }
  switch (audience) {
    case 'all':
      return db.user.findMany({ select })
    case 'suspended':
      return db.user.findMany({ where: { status: { in: ['suspended', 'fraud'] } }, select })
    case 'with-hosting':
      return db.user.findMany({ where: { status: 'active', projects: { some: {} } }, select })
    case 'with-email':
      return db.user.findMany({ where: { status: 'active', emailServices: { some: {} } }, select })
    case 'paying':
      return db.user.findMany({
        where: { status: 'active', subscriptions: { some: { status: { in: ['active', 'trialing'] } } } },
        select,
      })
    case 'active':
    default:
      return db.user.findMany({ where: { status: 'active' }, select })
  }
}

/** The email body. Every customer-controlled or admin-typed value is escaped. */
export function broadcastEmailHtml(name: string | null | undefined, message: string): string {
  return `<p>Hi ${escapeHtml(name || 'there')},</p><p>${escapeHtml(message).replace(/\n/g, '<br>')}</p><p>— Apsamo Technology</p>`
}

/**
 * Normalise the idempotency key: a client key, or a digest of the content so
 * a plain double-submit is caught too. Hashed either way so it is safe to
 * match inside the JSON payload.
 */
export function broadcastKey(opts: {
  clientKey?: string | null
  adminUserId: string
  title: string
  message: string
  audience: string
  sendEmail: boolean
}): { key: string; derived: boolean } {
  const raw = opts.clientKey?.trim()
    ? `client:${opts.adminUserId}:${opts.clientKey.trim().slice(0, 200)}`
    : `derived:${opts.adminUserId}:${opts.audience}:${opts.sendEmail}:${opts.title}\n${opts.message}`
  return { key: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 40), derived: !opts.clientKey?.trim() }
}

/** An existing broadcast job with this key (within the window for derived keys). */
export async function findBroadcastByKey(key: string, derived: boolean) {
  return db.jobQueue.findFirst({
    where: {
      type: BROADCAST_JOB_TYPE,
      payload: { contains: `"idempotencyKey":"${key}"` },
      ...(derived ? { createdAt: { gte: new Date(Date.now() - DERIVED_KEY_WINDOW_MS) } } : {}),
    },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Enqueue a broadcast, or return the existing one for the same key. The
 * in-process lock stops two simultaneous identical requests from both
 * passing the lookup (the panel runs as one process).
 */
export async function enqueueBroadcast(
  payload: BroadcastPayload,
  derived: boolean
): Promise<{ jobId: string; duplicate: boolean }> {
  const existing = await findBroadcastByKey(payload.idempotencyKey, derived)
  if (existing) return { jobId: existing.id, duplicate: true }
  const lock = rateLimit({ key: `broadcast:${payload.idempotencyKey}`, limit: 1, windowMs: DERIVED_KEY_WINDOW_MS })
  if (!lock.success) {
    const again = await findBroadcastByKey(payload.idempotencyKey, false)
    if (again) return { jobId: again.id, duplicate: true }
  }
  const progress: BroadcastProgress = {
    total: payload.recipientIds.length,
    nextIndex: 0,
    notified: 0,
    emailed: 0,
    failed: 0,
    done: false,
  }
  const job = await db.jobQueue.create({
    data: {
      type: BROADCAST_JOB_TYPE,
      payload: JSON.stringify(payload),
      status: 'queued',
      attempts: 0,
      maxAttempts: 5,
      runAt: new Date(),
      result: JSON.stringify(progress),
    },
  })
  return { jobId: job.id, duplicate: false }
}

export function readProgress(result: string | null | undefined, total: number): BroadcastProgress {
  try {
    const p = result ? JSON.parse(result) : null
    if (p && typeof p.nextIndex === 'number') return { total, notified: 0, emailed: 0, failed: 0, done: false, ...p }
  } catch {
    /* fall through */
  }
  return { total, nextIndex: 0, notified: 0, emailed: 0, failed: 0, done: false }
}

/**
 * Job handler: send the broadcast from where it last stopped, chunk by chunk,
 * saving progress after each chunk. Returns the final progress (stored as the
 * job result).
 */
export async function runBroadcastJob(jobId: string, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const payload = raw as unknown as BroadcastPayload
  const ids = Array.isArray(payload.recipientIds) ? payload.recipientIds : []
  const job = await db.jobQueue.findUnique({ where: { id: jobId }, select: { result: true } })
  const progress = readProgress(job?.result, ids.length)

  while (progress.nextIndex < ids.length) {
    const chunkIds = ids.slice(progress.nextIndex, progress.nextIndex + BROADCAST_CHUNK_SIZE)
    const users = await db.user.findMany({
      where: { id: { in: chunkIds } },
      select: { id: true, email: true, name: true },
    })
    for (const u of users) {
      try {
        await createNotification({ userId: u.id, title: payload.title, message: payload.message, type: payload.type })
        progress.notified++
      } catch {
        progress.failed++
      }
      if (payload.sendEmail && u.email) {
        const sent = await sendEmail({
          to: u.email,
          subject: payload.title,
          html: broadcastEmailHtml(u.name, payload.message),
          text: `Hi ${u.name || 'there'},\n\n${payload.message}\n\n— Apsamo Technology`,
        }).catch(() => ({ success: false }))
        if (sent.success) progress.emailed++
        else progress.failed++
      }
    }
    progress.nextIndex += chunkIds.length
    // Saved after every chunk: a retry resumes here instead of re-sending.
    await db.jobQueue
      .updateMany({ where: { id: jobId, status: 'processing' }, data: { result: JSON.stringify(progress) } })
      .catch(() => {})
  }
  progress.done = true
  return { ...progress }
}
