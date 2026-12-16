import { NextResponse } from 'next/server'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { rateLimit } from '@/lib/rate-limit'
import { wpActionPermission, WP_USER_ACTIONS, SiteToolError, type WpUserAction } from '@/lib/vps/wordpress'
import { listWordPressUsers, runWordPressUserAction, type WpUserActionInput } from '@/lib/vps/wordpress-users'

/**
 * GET  /api/hosting/[id]/wordpress/users?page=&perPage=&role=&search=
 *        users (login, display name, email, roles, registered), the site's
 *        roles from `wp role list`, totals for paging
 * POST /api/hosting/[id]/wordpress/users
 *        { action: 'user_create', login, email, role, displayName?, password?, sendEmail? }
 *        { action: 'user_set_role', userId, role }
 *        { action: 'user_set_password', userId, password? }
 *        { action: 'user_update', userId, email?, displayName? }
 *        { action: 'user_delete', userId, reassignTo }
 *        { action: 'user_sign_in', userId }   → { signInUrl } single use, 60 s
 *
 * Listing needs 'view'; every change and the sign-in need 'data'
 * (wpActionPermission). Omitting `password` generates one, returned once.
 * Passwords and sign-in tokens are never logged or audited.
 */

async function auth(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  return token ? verifyTokenFresh(token) : null
}

function failure(error: unknown, label: string) {
  if (error instanceof SiteToolError) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error(label, error instanceof Error ? error.message : error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

const NO_STORE = { 'Cache-Control': 'no-store' }

/** Sign-in links per person and site: generous for real use, a brake on scripts. */
const SIGN_IN_LIMIT = { limit: 10, windowMs: 10 * 60 * 1000 }

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, wpActionPermission('user_list'))
    if (!access.ok) return access.response
    const sp = new URL(request.url).searchParams
    const list = await listWordPressUsers(id, {
      page: sp.get('page') ?? undefined,
      perPage: sp.get('perPage') ?? undefined,
      role: sp.get('role') ?? undefined,
      search: sp.get('search') ?? undefined,
    })
    return NextResponse.json(list, { headers: NO_STORE })
  } catch (error) {
    return failure(error, '[wordpress-users] GET failed:')
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await auth(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || typeof body.action !== 'string' || !(WP_USER_ACTIONS as readonly string[]).includes(body.action)) {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    const action = body.action as WpUserAction

    const access = await requireProjectAccess(decoded, id, wpActionPermission(action))
    if (!access.ok) return access.response

    if (action === 'user_sign_in') {
      const rl = rateLimit({ key: `wp-sign-in:${decoded.userId}:${id}`, ...SIGN_IN_LIMIT })
      if (!rl.success) {
        const retry = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000))
        return NextResponse.json(
          { error: 'Too many sign-in links. Wait a few minutes and try again.' },
          { status: 429, headers: { 'Retry-After': String(retry) } }
        )
      }
    }

    // Only the fields each action reads; anything else in the body is ignored.
    const input: WpUserActionInput = {
      action,
      userId: body.userId,
      login: body.login,
      email: body.email,
      role: body.role,
      displayName: body.displayName,
      password: body.password,
      sendEmail: body.sendEmail === true,
      reassignTo: body.reassignTo,
    }

    const result = await runWordPressUserAction(id, input)

    await logAudit({
      userId: decoded.userId,
      action: `project.wordpress.${action}`,
      resource: 'project',
      resourceId: id,
      req: request,
      // Facts about the change only: never a password or a sign-in token.
      metadata: {
        ...result.audit,
        ...(result.user && !result.audit.wpUserId ? { wpUserId: result.user.id } : {}),
        ...(decoded.impersonatedBy ? { impersonatedBy: decoded.impersonatedBy } : {}),
      },
    }).catch(() => {})

    const { audit: _audit, ...response } = result
    void _audit
    return NextResponse.json(response, { headers: NO_STORE })
  } catch (error) {
    return failure(error, '[wordpress-users] POST failed:')
  }
}
