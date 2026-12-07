/**
 * Rate limits for customer email mutations
 * ========================================
 *
 * The mail settings most worth abusing from a stolen or scripted session:
 *
 *   - mailbox password changes: guessing nothing, but churning credentials on
 *     the mail server (and the Dovecot auth cache) at machine speed
 *   - mail routing: forwarding, aliases and the catch-all — each one redirects
 *     where mail goes, and a script could spray thousands of forwarders to
 *     outside addresses (a classic spam-relay setup)
 *
 * Keyed by the AUTHENTICATED user id (never a client header), so a caller
 * cannot reset their budget by rotating IPs, and another customer's traffic
 * cannot use up theirs. IP is deliberately not part of the key: every one of
 * these requests is authenticated, and an IP key would only add collateral
 * blocking for customers behind one NAT.
 *
 * Uses the in-process limiter (lib/rate-limit), like the auth routes: the
 * panel runs as one process.
 */
import { NextResponse } from 'next/server'
import { rateLimit } from '@/lib/rate-limit'

export const EMAIL_RATE_LIMITS = {
  /** per user AND mailbox */
  mailboxPassword: { limit: 5, windowMs: 15 * 60_000 },
  /** per user, shared by forwarding, alias create/update and catch-all set */
  mailRouting: { limit: 30, windowMs: 10 * 60_000 },
} as const

export type EmailRateLimitKind = keyof typeof EMAIL_RATE_LIMITS

/** The limiter bucket for a kind of mutation (exported for tests). */
export function emailRateLimitKey(
  kind: EmailRateLimitKind,
  userId: string,
  address?: string
): string {
  return kind === 'mailboxPassword'
    ? `email-mailbox-password:${userId}:${(address || '').toLowerCase()}`
    : `email-mail-routing:${userId}`
}

const MESSAGES: Record<EmailRateLimitKind, string> = {
  mailboxPassword:
    'Too many password changes for this mailbox in a short time. Wait a few minutes and try again.',
  mailRouting:
    'Too many forwarding, alias or catch-all changes in a short time. Wait a few minutes and try again.',
}

/**
 * Spend one attempt. Returns a 429 response to send back when the budget is
 * used up, or null to carry on. Call it after authentication, ownership and
 * input validation, and before the Mailcow call.
 */
export function limitEmailMutation(
  kind: EmailRateLimitKind,
  userId: string,
  address?: string
): NextResponse | null {
  const opts = EMAIL_RATE_LIMITS[kind]
  const result = rateLimit({ key: emailRateLimitKey(kind, userId, address), ...opts })
  if (result.success) return null
  const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))
  return NextResponse.json(
    { error: MESSAGES[kind], code: 'RATE_LIMITED', retryAfter },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(opts.limit),
        'X-RateLimit-Remaining': '0',
      },
    }
  )
}
