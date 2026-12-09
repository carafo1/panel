import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { listAdminNotes, validateNoteBody } from '@/lib/operator-customers'

/**
 * Internal notes about a customer (Customer 360 → Notes). Operators only;
 * never shown to the customer. Notes are append-only: a correction is a new
 * note, so the history of what staff knew stays intact.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  const { id } = await params
  const exists = await db.user.findUnique({ where: { id }, select: { id: true } })
  if (!exists) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })
  return NextResponse.json({ notes: await listAdminNotes(id) })
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  const { id } = await params
  const target = await db.user.findUnique({ where: { id }, select: { id: true, email: true } })
  if (!target) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })

  const body = (await request.json().catch(() => ({}))) as { body?: unknown }
  const checked = validateNoteBody(body.body)
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })

  const note = await db.adminNote.create({
    data: { userId: id, authorId: admin.userId, body: checked.text },
    select: { id: true, body: true, createdAt: true },
  })
  await logAudit({
    userId: admin.userId,
    action: 'admin.customer_note_added',
    resource: 'user',
    resourceId: id,
    req: request,
    // The note itself stays out of the audit log (it may hold sensitive
    // context); its id and length are enough to trace it.
    metadata: { noteId: note.id, length: checked.text.length, targetEmail: target.email },
  }).catch(() => {})

  return NextResponse.json(
    { note: { ...note, author: { id: admin.userId, name: null, email: admin.email } } },
    { status: 201 }
  )
}
