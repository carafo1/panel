/**
 * GET /api/hosting/[id]/databases/[dbId]/pgadmin
 *
 * "Open pgAdmin" — verifies the caller has 'data' access to this database's
 * project, provisions their pgAdmin account with EVERY PostgreSQL database they
 * may reach (so the tree always reflects reality), then hands off to pgAdmin
 * with a short-lived token.
 *
 * `?json=1` returns `{ url }` so the panel can open it in a new tab.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import {
  accessibleProjectsWhere,
  getProjectAccess,
  requireProjectAccess,
} from '@/lib/project-access'
import { decrypt } from '@/lib/encryption'
import { logAudit } from '@/lib/audit'
import {
  provisionPgAdminTenant,
  mintHandoffToken,
  pgAdminUsernameFor,
  pgAdminBaseUrl,
  isPgAdminConfigured,
  type PgServerSpec,
} from '@/lib/db-engine/pgadmin-sso'

const isPostgres = (t: string) => ['postgres', 'postgresql'].includes((t || '').toLowerCase())

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; dbId: string }> }
) {
  const { id: projectId, dbId } = await params
  const wantsJson = new URL(request.url).searchParams.get('json') === '1'

  try {
    const auth = await authenticateRequest(request)
    if (!auth) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }

    if (!isPgAdminConfigured()) {
      return NextResponse.json(
        { error: 'pgAdmin is not available yet. Please try again later.' },
        { status: 503 }
      )
    }

    // Access: project owner, platform admins and team owners/admins ('data').
    const access = await requireProjectAccess(auth, projectId, 'data')
    if (!access.ok) return access.response

    const target = await db.websiteDatabase.findFirst({ where: { id: dbId, projectId } })
    if (!target) {
      return NextResponse.json({ error: 'Database not found' }, { status: 404 })
    }
    if (!isPostgres(target.type)) {
      return NextResponse.json(
        { error: 'pgAdmin manages PostgreSQL databases only' },
        { status: 400 }
      )
    }

    // Register every PostgreSQL database owned by the database's owner, so the
    // tenant sees their whole estate rather than one server at a time.
    //
    // Whose pgAdmin account is opened, and with what in it:
    //   - platform admin on someone else's project → the owner's account with
    //     the owner's whole estate (as before);
    //   - everyone else (the owner, or a team member) → the CALLER's own
    //     account, holding every PostgreSQL database of every project the
    //     caller has 'data' on. A team member must never be dropped into the
    //     owner's account: it lists the owner's databases of every project,
    //     including ones the team cannot reach.
    const asOwner = access.role === 'platform_admin'
    const accountUserId = asOwner ? access.ownerId : auth.userId
    let dbScope: { project: { userId: string } } | { projectId: { in: string[] } }
    if (asOwner) {
      dbScope = { project: { userId: access.ownerId } }
    } else {
      const candidates = await db.project.findMany({
        where: accessibleProjectsWhere(auth.userId),
        select: { id: true },
      })
      const grants = await Promise.all(candidates.map((p) => getProjectAccess(auth, p.id)))
      const projectIds = grants.filter((g) => g?.can('data')).map((g) => g!.projectId)
      dbScope = { projectId: { in: projectIds } }
    }
    const rows = await db.websiteDatabase.findMany({
      where: dbScope,
      include: { project: { select: { name: true, slug: true } } },
      orderBy: { createdAt: 'asc' },
    })

    const servers: PgServerSpec[] = []
    for (const r of rows) {
      if (!isPostgres(r.type)) continue
      const host = r.externalRef || r.host
      if (!host) continue
      let password = ''
      try {
        password = decrypt(r.password)
      } catch {
        // A row whose secret cannot be decrypted would only produce a broken
        // entry with a password prompt — skip it rather than mislead.
        continue
      }
      servers.push({
        name: `${r.project?.name || r.name} (${r.name})`.slice(0, 60),
        host,
        port: r.port || 5432,
        database: r.name,
        user: r.username,
        password,
      })
    }

    if (servers.length === 0) {
      return NextResponse.json(
        { error: 'No PostgreSQL database credentials available to open' },
        { status: 409 }
      )
    }

    const username = pgAdminUsernameFor(accountUserId)
    const prov = await provisionPgAdminTenant(username, servers)
    if (!prov.ok) {
      await logAudit({
        userId: auth.userId,
        action: 'db.pgadmin.open',
        resource: 'database',
        resourceId: dbId,
        req: request,
        status: 'failure',
        // `detail` is the raw cause (stopped container, daemon error, …) kept
        // for support; the customer only sees `message`.
        metadata: { error: prov.message, detail: prov.detail },
      })
      return NextResponse.json({ error: prov.message }, { status: 503 })
    }

    // `uid` is the panel user recorded in the pgAdmin session audit — the
    // person who opened it, not the account owner.
    const token = mintHandoffToken(username, auth.userId)
    const url = `${pgAdminBaseUrl()}/apsamo-sso?token=${encodeURIComponent(token)}`

    await logAudit({
      userId: auth.userId,
      action: 'db.pgadmin.open',
      resource: 'database',
      resourceId: dbId,
      req: request,
      metadata: { database: target.name, projectId, servers: servers.length },
    })

    if (wantsJson) return NextResponse.json({ url, servers: servers.length })
    return NextResponse.redirect(url, 302)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to open pgAdmin' },
      { status: 500 }
    )
  }
}
