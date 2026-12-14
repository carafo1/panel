/**
 * src/lib/support.ts
 * ════════════════════════════════════════════════════════════════════════════
 * Support tickets with a live conversation.
 *
 * Customers open tickets and see only their own. Staff (admins) see every
 * ticket, reply, assign, set priority and status, and can add internal notes.
 * New messages are pushed over the realtime service:
 *   ticket:<id>       the conversation (customer + staff)
 *   ticketstaff:<id>  internal notes — staff only, so a note can never reach
 *                     the customer even through a live update
 * Room access is checked by /api/realtime/authorize using canViewTicket().
 * ════════════════════════════════════════════════════════════════════════════
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import { getProjectAccess } from '@/lib/project-access'
import { broadcastToRoom } from '@/lib/realtime'
import { logAudit } from '@/lib/audit'
import {
  ATTACHMENTS_PER_TICKET,
  AttachmentError,
  attachmentView,
  checkFiles,
  checkUploadRate,
  removeFiles,
  writeFiles,
  type AttachmentView,
  type CheckedFile,
  type IncomingFile,
} from '@/lib/support-attachments'

export const TICKET_STATUSES = ['open', 'waiting_customer', 'resolved', 'closed'] as const
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
export const TICKET_CATEGORIES = ['billing', 'technical', 'domain', 'email', 'account', 'other'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

export class SupportError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 = 400
  ) {
    super(message)
    this.name = 'SupportError'
  }
}

export interface Viewer {
  userId: string
  role: string
  email?: string
}

export const isStaff = (v: Viewer) => v.role === 'admin' || v.role === 'super_admin'

function cleanText(value: unknown, label: string, min: number, max: number): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (v.length < min) throw new SupportError(min <= 1 ? `${label} is required.` : `${label} must be at least ${min} characters.`)
  if (v.length > max) throw new SupportError(`${label} is too long (${max} characters max).`)
  return v
}

async function newReference(): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const ref = `T-${crypto.randomInt(10000, 999999)}`
    if (!(await db.supportTicket.findUnique({ where: { reference: ref }, select: { id: true } }))) return ref
  }
  return `T-${crypto.randomBytes(4).toString('hex').toUpperCase()}`
}

type AttachmentRow = { id: string; filename: string; mimeType: string; sizeBytes: number }

const messageView = (m: {
  id: string
  body: string
  fromStaff: boolean
  internal: boolean
  createdAt: Date
  author: { name: string }
  attachments?: AttachmentRow[]
}) => ({
  id: m.id,
  body: m.body,
  fromStaff: m.fromStaff,
  internal: m.internal,
  createdAt: m.createdAt,
  // Customers see "Support team", not which admin answered.
  authorName: m.author.name,
  attachments: (m.attachments ?? []).map(attachmentView) as AttachmentView[],
})

const ATTACHMENT_SELECT = { id: true, filename: true, mimeType: true, sizeBytes: true } as const

/**
 * Validate, throttle and store a message's files. Returns what to create in
 * the database and the stored paths (to remove again if the write fails).
 */
async function prepareAttachments(viewer: Viewer, files: IncomingFile[] | undefined, ticketId?: string) {
  if (!files?.length) return { checked: [] as CheckedFile[], paths: [] as string[] }
  const checked = checkFiles(files)
  if (ticketId) {
    const existing = await db.ticketAttachment.count({ where: { ticketId } })
    if (existing + checked.length > ATTACHMENTS_PER_TICKET) {
      throw new AttachmentError(`This ticket already has ${existing} attachments (${ATTACHMENTS_PER_TICKET} max). Please open a new ticket.`)
    }
  }
  checkUploadRate(viewer.userId, isStaff(viewer))
  const paths = await writeFiles(checked)
  return { checked, paths }
}

function attachmentRows(checked: CheckedFile[], paths: string[], ticketId: string, messageId: string, uploaderId: string) {
  return checked.map((f, i) => ({
    ticketId,
    messageId,
    uploaderId,
    filename: f.filename,
    mimeType: f.mimeType,
    sizeBytes: f.sizeBytes,
    storagePath: paths[i],
    sha256: f.sha256,
  }))
}

/** Operators' uploads are audited (customers' are their own data). */
async function auditStaffUpload(viewer: Viewer, ticketId: string, checked: CheckedFile[], req?: Request) {
  if (!isStaff(viewer) || !checked.length) return
  await logAudit({
    userId: viewer.userId,
    action: 'support.attachment.upload',
    resource: 'support_ticket',
    resourceId: ticketId,
    req,
    metadata: { files: checked.map((f) => ({ name: f.filename, type: f.mimeType, size: f.sizeBytes, sha256: f.sha256 })) },
  })
}

/** May this viewer see the ticket (and join its live room)? */
export async function canViewTicket(ticketId: string, viewer: Viewer, staffRoom = false): Promise<boolean> {
  if (isStaff(viewer)) return true
  if (staffRoom) return false
  const t = await db.supportTicket.findUnique({ where: { id: ticketId }, select: { userId: true } })
  return !!t && t.userId === viewer.userId
}

async function notifyStaff(title: string, message: string, link: string, onlyUserId?: string | null) {
  const staff = onlyUserId
    ? [{ id: onlyUserId }]
    : await db.user.findMany({ where: { role: { in: ['admin', 'super_admin'] }, status: 'active' }, select: { id: true } })
  await Promise.all(staff.map((s) => createNotification({ userId: s.id, title, message, type: 'info', link }).catch(() => {})))
}

// ─── Customer + staff operations ───────────────────────────────────────────

export async function createTicket(
  viewer: Viewer,
  input: { subject?: unknown; body?: unknown; category?: unknown; priority?: unknown; projectId?: unknown },
  files?: IncomingFile[],
  req?: Request
) {
  const subject = cleanText(input.subject, 'Subject', 3, 150)
  const body = cleanText(input.body, 'Message', 1, 10000)
  const category = TICKET_CATEGORIES.includes(input.category as never) ? (input.category as string) : 'other'
  // Customers may say "high"; only staff can mark something urgent.
  const asked = TICKET_PRIORITIES.includes(input.priority as never) ? (input.priority as string) : 'normal'
  const priority = asked === 'urgent' && !isStaff(viewer) ? 'high' : asked

  let projectId: string | null = null
  if (typeof input.projectId === 'string' && input.projectId) {
    const access = await getProjectAccess({ userId: viewer.userId, role: viewer.role }, input.projectId)
    if (!access?.can('view')) throw new SupportError('That website was not found.', 404)
    projectId = input.projectId
  }

  const open = await db.supportTicket.count({ where: { userId: viewer.userId, status: { in: ['open', 'waiting_customer'] } } })
  if (open >= 20) throw new SupportError('You have 20 open tickets. Please wait for those to be answered or close some first.')

  const { checked, paths } = await prepareAttachments(viewer, files)
  const reference = await newReference()
  let ticket: { id: string; reference: string }
  try {
    ticket = await db.$transaction(async (tx) => {
      const t = await tx.supportTicket.create({
        data: {
          reference,
          userId: viewer.userId,
          subject,
          category,
          priority,
          projectId,
          lastReplyBy: 'customer',
          messages: { create: { authorId: viewer.userId, body, fromStaff: false } },
        },
        select: { id: true, reference: true, messages: { select: { id: true } } },
      })
      if (checked.length) {
        await tx.ticketAttachment.createMany({ data: attachmentRows(checked, paths, t.id, t.messages[0].id, viewer.userId) })
      }
      return { id: t.id, reference: t.reference }
    })
  } catch (err) {
    await removeFiles(paths)
    throw err
  }
  await auditStaffUpload(viewer, ticket.id, checked, req)

  await notifyStaff(`New support ticket ${ticket.reference}`, subject, `/?tab=admin&ticket=${ticket.id}`)
  return ticket
}

export async function listTickets(viewer: Viewer, opts: { all?: boolean; status?: string; q?: string } = {}) {
  const staffView = opts.all && isStaff(viewer)
  const where: Record<string, unknown> = staffView ? {} : { userId: viewer.userId }
  if (opts.status && opts.status !== 'all') {
    where.status = opts.status === 'active' ? { in: ['open', 'waiting_customer'] } : opts.status
  }
  if (staffView && opts.q?.trim()) {
    const q = opts.q.trim()
    where.OR = [{ reference: { contains: q } }, { subject: { contains: q } }, { user: { email: { contains: q } } }]
  }
  const rows = await db.supportTicket.findMany({
    where,
    orderBy: [{ lastMessageAt: 'desc' }],
    take: 200,
    select: {
      id: true, reference: true, subject: true, status: true, priority: true, category: true,
      lastMessageAt: true, lastReplyBy: true, createdAt: true,
      user: { select: { email: true, name: true } },
      assignedTo: { select: { id: true, name: true } },
      _count: { select: { messages: true } },
    },
  })
  return rows.map((r) => ({
    ...r,
    // What the viewer should do next.
    needsAttention: staffView ? r.lastReplyBy === 'customer' && r.status === 'open' : r.status === 'waiting_customer',
    user: staffView ? r.user : undefined,
    assignedTo: staffView ? r.assignedTo : undefined,
  }))
}

export async function getTicket(ticketId: string, viewer: Viewer) {
  const t = await db.supportTicket.findUnique({
    where: { id: ticketId },
    include: {
      user: { select: { id: true, email: true, name: true } },
      assignedTo: { select: { id: true, name: true } },
      messages: {
        orderBy: { createdAt: 'asc' },
        include: { author: { select: { name: true } }, attachments: { select: ATTACHMENT_SELECT, orderBy: { createdAt: 'asc' } } },
      },
    },
  })
  if (!t || (!isStaff(viewer) && t.userId !== viewer.userId)) throw new SupportError('Ticket not found', 404)
  const staff = isStaff(viewer)
  return {
    id: t.id,
    reference: t.reference,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    category: t.category,
    projectId: t.projectId,
    createdAt: t.createdAt,
    closedAt: t.closedAt,
    customer: staff ? t.user : undefined,
    assignedTo: staff ? t.assignedTo : undefined,
    messages: t.messages
      .filter((m) => staff || !m.internal)
      .map((m) => {
        const v = messageView(m)
        return staff ? v : { ...v, authorName: m.fromStaff ? 'Support team' : v.authorName }
      }),
  }
}

export async function addMessage(
  ticketId: string,
  viewer: Viewer,
  input: { body?: unknown; internal?: unknown },
  files?: IncomingFile[],
  req?: Request
) {
  // A message may be just a file (a screenshot), but never empty.
  const body = files?.length ? cleanText(input.body ?? '', 'Message', 0, 10000) : cleanText(input.body, 'Message', 1, 10000)
  const staff = isStaff(viewer)
  const internal = staff && input.internal === true
  const t = await db.supportTicket.findUnique({
    where: { id: ticketId },
    select: { id: true, userId: true, status: true, reference: true, subject: true, assignedToId: true, user: { select: { email: true, name: true } } },
  })
  if (!t || (!staff && t.userId !== viewer.userId)) throw new SupportError('Ticket not found', 404)
  if (t.status === 'closed' && !staff) throw new SupportError('This ticket is closed. Open a new ticket if you still need help.')

  const { checked, paths } = await prepareAttachments(viewer, files, ticketId)
  let msg
  try {
    msg = await db.$transaction(async (tx) => {
      const m = await tx.supportMessage.create({
        data: { ticketId, authorId: viewer.userId, body, fromStaff: staff, internal },
        select: { id: true },
      })
      if (checked.length) await tx.ticketAttachment.createMany({ data: attachmentRows(checked, paths, ticketId, m.id, viewer.userId) })
      return tx.supportMessage.findUniqueOrThrow({
        where: { id: m.id },
        include: { author: { select: { name: true } }, attachments: { select: ATTACHMENT_SELECT, orderBy: { createdAt: 'asc' } } },
      })
    })
  } catch (err) {
    await removeFiles(paths)
    throw err
  }
  await auditStaffUpload(viewer, ticketId, checked, req)

  if (!internal) {
    await db.supportTicket.update({
      where: { id: ticketId },
      data: {
        lastMessageAt: new Date(),
        lastReplyBy: staff ? 'staff' : 'customer',
        // A staff answer waits on the customer; a customer reply reopens it.
        status: staff ? (t.status === 'closed' ? 'closed' : 'waiting_customer') : 'open',
        closedAt: staff ? undefined : null,
      },
    })
  }

  const view = messageView(msg)
  if (internal) {
    await broadcastToRoom(`ticketstaff:${ticketId}`, 'ticket:message', view)
  } else {
    await broadcastToRoom(`ticket:${ticketId}`, 'ticket:message', { ...view, authorName: staff ? 'Support team' : view.authorName })
    await broadcastToRoom(`ticketstaff:${ticketId}`, 'ticket:message', view)
  }

  if (staff && !internal) {
    await createNotification({
      userId: t.userId,
      title: `Support replied to ${t.reference}`,
      message: t.subject,
      type: 'info',
      link: `/?tab=support&ticket=${ticketId}`,
    }).catch(() => {})
    const safe = body.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!)
    const files = msg.attachments.length
    const filesNote = files
      ? `<p>${files} attachment${files === 1 ? '' : 's'} — open the ticket in your panel to view ${files === 1 ? 'it' : 'them'}.</p>`
      : ''
    await sendEmail({
      to: t.user.email,
      subject: `[{{brand}} ${t.reference}] ${t.subject}`,
      html: `<p>Hello ${t.user.name.replace(/[<>&]/g, '')},</p><p>The {{brand}} support team replied to your ticket:</p>${safe ? `<blockquote style="border-left:3px solid #6366f1;padding-left:12px;white-space:pre-wrap">${safe}</blockquote>` : ''}${filesNote}<p>Reply from the Support section of your panel.</p>`,
      replyTo: 'support',
    }).catch(() => {})
  } else if (!staff) {
    await notifyStaff(`Customer replied to ${t.reference}`, t.subject, `/?tab=admin&ticket=${ticketId}`, t.assignedToId)
  }
  return view
}

export async function updateTicket(
  ticketId: string,
  viewer: Viewer,
  input: { status?: unknown; priority?: unknown; category?: unknown; assignedToId?: unknown }
) {
  const staff = isStaff(viewer)
  const t = await db.supportTicket.findUnique({ where: { id: ticketId }, select: { userId: true, status: true } })
  if (!t || (!staff && t.userId !== viewer.userId)) throw new SupportError('Ticket not found', 404)

  const data: Record<string, unknown> = {}
  if (input.status !== undefined) {
    if (!TICKET_STATUSES.includes(input.status as never)) throw new SupportError('Unknown status.')
    // Customers can close, mark resolved, or reopen — not set "waiting on customer".
    if (!staff && input.status === 'waiting_customer') throw new SupportError('Not allowed.', 403)
    data.status = input.status
    data.closedAt = input.status === 'closed' || input.status === 'resolved' ? new Date() : null
  }
  if (input.priority !== undefined || input.category !== undefined || input.assignedToId !== undefined) {
    if (!staff) throw new SupportError('Only the support team can change that.', 403)
    if (input.priority !== undefined) {
      if (!TICKET_PRIORITIES.includes(input.priority as never)) throw new SupportError('Unknown priority.')
      data.priority = input.priority
    }
    if (input.category !== undefined) {
      if (!TICKET_CATEGORIES.includes(input.category as never)) throw new SupportError('Unknown category.')
      data.category = input.category
    }
    if (input.assignedToId !== undefined) {
      if (input.assignedToId === null || input.assignedToId === '') data.assignedToId = null
      else {
        const a = await db.user.findUnique({ where: { id: String(input.assignedToId) }, select: { role: true } })
        if (!a || (a.role !== 'admin' && a.role !== 'super_admin')) throw new SupportError('Tickets can only be assigned to staff.')
        data.assignedToId = String(input.assignedToId)
      }
    }
  }
  await db.supportTicket.update({ where: { id: ticketId }, data })
  await broadcastToRoom(`ticket:${ticketId}`, 'ticket:updated', { status: data.status })
  await broadcastToRoom(`ticketstaff:${ticketId}`, 'ticket:updated', data)
  return { ok: true }
}

/**
 * An attachment the viewer may download. Customers: only on their own
 * tickets and never on an internal note. Anything else is "not found", so
 * ids cannot be probed.
 */
export async function attachmentForViewer(attachmentId: string, viewer: Viewer) {
  const a = await db.ticketAttachment.findUnique({
    where: { id: attachmentId },
    select: {
      id: true, ticketId: true, filename: true, mimeType: true, sizeBytes: true, storagePath: true, sha256: true,
      ticket: { select: { userId: true, reference: true } },
      message: { select: { internal: true } },
    },
  })
  if (!a) throw new SupportError('Attachment not found', 404)
  if (!isStaff(viewer) && (a.ticket.userId !== viewer.userId || !a.message || a.message.internal)) {
    throw new SupportError('Attachment not found', 404)
  }
  return a
}

/** Staff members a ticket can be assigned to. */
export async function listStaff() {
  return db.user.findMany({
    where: { role: { in: ['admin', 'super_admin'] }, status: 'active' },
    select: { id: true, name: true, email: true },
    orderBy: { name: 'asc' },
  })
}
