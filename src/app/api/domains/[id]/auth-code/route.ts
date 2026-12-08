/**
 * POST /api/domains/:id/auth-code   { password }            (owner)
 * POST /api/domains/:id/auth-code   { adminPassword }       (admin, another user's domain)
 * GET  /api/domains/:id/auth-code   x-admin-password header (admin tooling)
 *
 * Retrieves the EPP / auth code for a domain (what another registrar needs to
 * take it away). Anyone holding a stolen session could otherwise walk off
 * with the customer's domain, so:
 *
 *   - the caller re-confirms their password every time (owner and admin);
 *   - attempts are rate limited per user (also bounds password guessing);
 *   - the domain must be unlocked first: a locked domain cannot be
 *     transferred, and unlocking is itself a confirmed, logged action;
 *   - the code is stored ENCRYPTED at rest (AES-256-GCM) and never logged;
 *   - every retrieval is written to the domain log with high severity.
 *
 * SECURITY: passwords are never read from the query string — URLs end up in
 * proxy/access logs, browser history and Referer headers.
 */
import { authenticateRequest } from '@/lib/auth'
import { db } from '@/lib/db'
import { dynadotService } from '@/lib/dynadot-service'
import { ok, apiError, fail } from '@/lib/api-response'
import { assertRegistrarManaged } from '@/lib/domain-ownership'
import { encrypt } from '@/lib/encryption'
import { isAdmin } from '@/lib/security'
import { rateLimit } from '@/lib/rate-limit'
import bcrypt from 'bcryptjs'

/** Attempts per user per hour (successful or not). */
const ATTEMPTS_PER_HOUR = 5

export async function GET(
  request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  return retrieveAuthCode(request, ctx, request.headers.get('x-admin-password'))
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const pick = (k: string) => (body && typeof body[k] === 'string' ? (body[k] as string) : null)
  const password =
    pick('password') || pick('adminPassword') || pick('admin_password') || request.headers.get('x-admin-password')
  return retrieveAuthCode(request, ctx, password)
}

async function retrieveAuthCode(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
  password: string | null
) {
  const user = await authenticateRequest(request)
  if (!user) return apiError.unauthorized()

  const { id } = await params
  try {
    const domain = await db.domain.findUnique({ where: { id } })
    const isOwner = domain?.userId === user.userId
    const userIsAdmin = isAdmin(user.role)
    // Another tenant's domain id answers exactly like a missing one.
    if (!domain || (!isOwner && !userIsAdmin)) return apiError.notFound('Domain not found')

    const limited = rateLimit({ key: `auth-code:${user.userId}`, limit: ATTEMPTS_PER_HOUR, windowMs: 60 * 60_000 })
    if (!limited.success) {
      const retryAfter = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))
      const res = apiError.rateLimited('Too many auth code requests. Try again later.')
      res.headers.set('Retry-After', String(retryAfter))
      return res
    }

    if (!password) {
      return fail('Confirm your password to reveal the auth code.', {
        status: 403,
        errors: [{ code: 'password_required', message: 'Password confirmation required' }],
      })
    }
    const account = await db.user.findUnique({ where: { id: user.userId }, select: { password: true } })
    if (!account?.password || !(await bcrypt.compare(password, account.password).catch(() => false))) {
      await db.domainLog
        .create({
          data: {
            domainId: id,
            userId: user.userId,
            action: 'auth_code_denied',
            status: 'failed',
            message: 'EPP auth code request refused: password confirmation failed',
            metadata: JSON.stringify({ severity: 'high' }),
          },
        })
        .catch(() => {})
      return fail('That password is not correct.', {
        status: 403,
        errors: [{ code: 'password_invalid', message: 'Password confirmation failed' }],
      })
    }

    // Registrar-only operation. An EPP code can only come from the registrar
    // holding the domain — for an external domain the customer must get it from
    // their own provider, and asking Dynadot returns a confusing failure.
    const notOurs = assertRegistrarManaged(domain)
    if (notOurs) return notOurs

    if (domain.locked) {
      return apiError.conflict(
        'Unlock the domain on the Security tab first. A locked domain cannot be transferred, so its auth code is only released once it is unlocked.'
      )
    }

    const result = await dynadotService.getAuthCode(domain.name)
    if (!result.success || !result.authCode) {
      return apiError.badRequest('Failed to retrieve auth code from the registrar')
    }

    // SECURITY: encrypt the auth code before storing — H7
    await db.domain.update({
      where: { id },
      data: { authCode: encrypt(result.authCode) },
    })

    // SECURITY: high-severity audit log for EPP code retrieval (never the code)
    await db.domainLog.create({
      data: {
        domainId: id,
        userId: user.userId,
        action: 'auth_code_retrieved',
        status: 'success',
        message: `EPP auth code retrieved by ${isOwner ? 'owner' : 'admin (' + user.email + ')'}`,
        metadata: JSON.stringify({
          severity: 'high',
          domainName: domain.name,
          requesterRole: user.role,
          ownerUserId: domain.userId,
          passwordConfirmed: true,
          timestamp: new Date().toISOString(),
        }),
      },
    })

    return ok({ authCode: result.authCode }, 'Auth code retrieved successfully')
  } catch (error) {
    console.error('[domains/auth-code] error:', error)
    return apiError.serverError()
  }
}
