import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { enforceLimit, enforceOverage } from '@/lib/plan-limits'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { db } from '@/lib/db'
import {
  provisionProjectDatabase,
  listProjectDatabases,
  DatabaseRequestError,
  NO_SERVER_DATABASE_MESSAGE,
} from '@/lib/vps'
import { validateDatabaseName } from '@/lib/db-engine/names'

/**
 * Project Databases Endpoint (collection)
 * =======================================
 *
 *   GET  /api/hosting/[id]/databases              — list all DBs for the project
 *                                                   (?reveal=true to decrypt passwords)
 *   POST /api/hosting/[id]/databases              — provision a new DB container
 *                                                   body: { type?: 'mysql'|'mariadb'|'postgres', name? }
 *
 * `name` is optional; when given it must match ^[a-z][a-z0-9_]{0,47}$ and not
 * be an engine-reserved name (400 otherwise). A website that is not on a
 * server yet answers 409.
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
    // Database credentials (?reveal=true) are project data.
    const access = await requireProjectAccess(decoded, projectId, 'data')
    if (!access.ok) return access.response
    const url = new URL(request.url)
    const reveal = url.searchParams.get('reveal') === 'true'
    const databases = await listProjectDatabases(projectId, reveal)
    return NextResponse.json({ databases })
  } catch (error) {
    console.error('List databases error:', error)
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

    // Plan limit. The quota for databases was computed for the usage bar but
    // never enforced, so a customer could create them without limit while the
    // bar sat past 100%. Checked before creating anything.
    // Counted against the PROJECT OWNER's plan, not a team member's. `role`
    // stays the caller's: it only exempts a platform admin doing the work.
    const denied = await enforceLimit(access.ownerId, 'databases', { role: decoded.role })
    if (denied) return denied

    // A database only grows from here. Refuse while the customer is
    // already over their storage allowance.
    const overQuota = await enforceOverage(access.ownerId, 'disk', { role: decoded.role })
    if (overQuota) return overQuota

    const body = await request.json().catch(() => ({}))
    // Normalize type: accept 'mysql', 'mariadb', 'postgres', or 'postgresql'
    // (alias). Default to mariadb for back-compat with older callers.
    const rawType = typeof body?.type === 'string' ? body.type.toLowerCase() : 'mariadb'
    const type: 'mysql' | 'mariadb' | 'postgres' =
      rawType === 'mysql'
        ? 'mysql'
        : rawType === 'postgres' || rawType === 'postgresql'
          ? 'postgres'
          : 'mariadb'
    // Validated HERE, server-side, before anything is created: the name
    // reaches docker flags, an in-container shell and (SQLite) a file path.
    // Omitted / empty means "generate one".
    let name: string | undefined
    const rawName: unknown = body?.name
    const nameGiven =
      rawName !== undefined && rawName !== null && !(typeof rawName === 'string' && !rawName.trim())
    if (nameGiven) {
      const check = validateDatabaseName(typeof rawName === 'string' ? rawName.trim() : rawName, type)
      if (!check.ok) {
        return NextResponse.json({ error: check.error, code: 'INVALID_DATABASE_NAME' }, { status: 400 })
      }
      name = check.name
    }

    // A website that is not on a server yet has nowhere to run a database.
    const site = await db.project.findUnique({ where: { id: projectId }, select: { serverId: true } })
    if (!site?.serverId) {
      return NextResponse.json({ error: NO_SERVER_DATABASE_MESSAGE, code: 'NO_SERVER' }, { status: 409 })
    }

    const pdb = await provisionProjectDatabase(projectId, { type, name })

    // Audit.
    await logAudit({
      userId: decoded.userId,
      action: 'project.database.create',
      resource: 'project',
      resourceId: projectId,
      req: request,
      metadata: { name: pdb.name, type: pdb.type, host: pdb.host },
    })

    // Return the new row with plaintext password ONCE so the user can copy it.
    return NextResponse.json(
      {
        database: {
          name: pdb.name,
          type: pdb.type,
          host: pdb.host,
          port: pdb.port,
          username: pdb.username,
          password: pdb.password, // plaintext — caller should prompt user to copy now
          externalRef: pdb.externalRef,
        },
      },
      { status: 201 }
    )
  } catch (error) {
    // Known, customer-actionable failures keep their message and status.
    if (error instanceof DatabaseRequestError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    console.error('Create database error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
