/**
 * GET /api/admin/mail-server?view=…
 *
 * Operator views over the whole mail server (Admin → Email):
 *   overview   — service health, disk, queue/quarantine/ban counts
 *   queue      — outbound messages waiting for delivery
 *   quarantine — messages held by the spam filter, all domains
 *   logs       — server logs (&kind=postfix|dovecot|rspamd-history|…&limit=)
 *   security   — brute-force protection settings and active bans
 *   mailboxes  — every mailbox, with the owning customer where known
 *
 * Admin only. These views are deliberately NOT tenant-filtered.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireAdminRole } from '@/lib/auth'
import { isMailcowConfigured } from '@/lib/mailcow-manage'
import {
  ADMIN_LOG_KINDS,
  type AdminLogKind,
  getAdminLogs,
  getAllMailboxes,
  getAllQuarantine,
  getMailHealth,
  getQueue,
  getSecurityOverview,
} from '@/lib/mail-admin'

const VIEWS = ['overview', 'queue', 'quarantine', 'logs', 'security', 'mailboxes'] as const
type View = (typeof VIEWS)[number]

export async function GET(request: Request) {
  const decoded = await requireAdminRole(request)
  if (!decoded) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  }
  if (!isMailcowConfigured()) {
    return NextResponse.json({ error: 'The mail server is not configured' }, { status: 503 })
  }

  const url = new URL(request.url)
  const view = (url.searchParams.get('view') || 'overview') as View
  if (!VIEWS.includes(view)) {
    return NextResponse.json({ error: 'Unknown view' }, { status: 400 })
  }

  try {
    switch (view) {
      case 'overview': {
        // Each part fails on its own, so one broken lookup does not hide the
        // others. Only when every part fails is the mail server unreachable.
        const [health, queue, quarantine, security] = await Promise.all([
          getMailHealth().catch(() => null),
          getQueue().catch(() => null),
          getAllQuarantine().catch(() => null),
          getSecurityOverview().catch(() => null),
        ])
        if (!health && !queue && !quarantine && !security) {
          throw new Error('every mail-server lookup failed')
        }
        return NextResponse.json({
          health,
          queued: queue?.length ?? null,
          deferred: queue?.filter((q) => q.queue === 'deferred').length ?? null,
          quarantined: quarantine?.length ?? null,
          activeBans: security?.activeBans.length ?? null,
        })
      }
      case 'queue':
        return NextResponse.json({ items: await getQueue() })
      case 'quarantine':
        return NextResponse.json({ items: await getAllQuarantine() })
      case 'security':
        return NextResponse.json(await getSecurityOverview())
      case 'logs': {
        const kind = (url.searchParams.get('kind') || 'postfix') as AdminLogKind
        if (!ADMIN_LOG_KINDS.includes(kind)) {
          return NextResponse.json({ error: 'Unknown log type' }, { status: 400 })
        }
        const limit = Number(url.searchParams.get('limit')) || 200
        return NextResponse.json({ kind, entries: await getAdminLogs(kind, limit) })
      }
      case 'mailboxes': {
        const boxes = await getAllMailboxes()
        const domains = [...new Set(boxes.map((b) => b.domain))]
        // Owner lookup: a standalone email service first, else the domain
        // record (website email). One query each, not one per mailbox.
        const [services, domainRows] = await Promise.all([
          db.emailService.findMany({
            where: { domain: { in: domains } },
            select: { domain: true, status: true, user: { select: { id: true, email: true, name: true } } },
          }),
          db.domain.findMany({
            where: { name: { in: domains } },
            select: { name: true, user: { select: { id: true, email: true, name: true } } },
          }),
        ])
        const owners = new Map<string, { id: string; email: string; name: string | null; source: string }>()
        for (const d of domainRows) owners.set(d.name, { ...d.user, source: 'website' })
        for (const s of services) owners.set(s.domain, { ...s.user, source: 'email-hosting' })
        return NextResponse.json({
          items: boxes.map((b) => ({ ...b, owner: owners.get(b.domain) || null })),
        })
      }
    }
  } catch (err) {
    console.error('[admin/mail-server] view failed', view, err)
    return NextResponse.json(
      { error: 'Could not reach the mail server. Try again in a moment.' },
      { status: 502 }
    )
  }
}
