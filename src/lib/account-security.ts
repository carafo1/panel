/**
 * Shared checks for sensitive account actions: second-factor verification
 * with replay protection, single-use backup codes that cannot be spent twice
 * by two racing requests, and per-user + per-IP rate limits.
 *
 * Used by the 2FA routes, password change, email change and account deletion.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { rateLimit } from '@/lib/rate-limit'
import { matchTotpStep, consumeBackupCode } from '@/lib/totp'

/**
 * Look a user up by email, case-insensitively. New and normalised addresses
 * are stored lower-cased; until scripts/normalize-emails.ts has been run an
 * older row may still hold mixed case, so the address exactly as typed
 * (trimmed) is tried as a fallback.
 */
export async function findUserIdByEmail(raw: unknown): Promise<string | null> {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (!lower) return null
  const hit = await db.user.findUnique({ where: { email: lower }, select: { id: true } })
  if (hit) return hit.id
  if (trimmed !== lower) {
    const legacy = await db.user.findUnique({ where: { email: trimmed }, select: { id: true } })
    if (legacy) return legacy.id
  }
  return null
}

export function requestIp(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for')
  return fwd?.split(',')[0]?.trim().slice(0, 64) || req.headers.get('x-real-ip')?.trim().slice(0, 64) || 'unknown'
}

/**
 * Rate limit a sensitive action twice: per account (a stolen session cannot
 * guess the current password or a 2FA code quickly from many IPs) and per IP
 * (one client cannot work through many accounts). Returns a 429 response to
 * send back, or null when the request may proceed.
 */
export function limitSensitiveAction(
  action: string,
  userId: string,
  req: Request,
  opts: { perUser: number; perIp: number; windowMs: number }
): NextResponse | null {
  const results = [
    rateLimit({ key: `sens:${action}:user:${userId}`, limit: opts.perUser, windowMs: opts.windowMs }),
    rateLimit({ key: `sens:${action}:ip:${requestIp(req)}`, limit: opts.perIp, windowMs: opts.windowMs }),
  ]
  const blocked = results.find((r) => !r.success)
  if (!blocked) return null
  const retryAfter = Math.max(1, Math.ceil((blocked.resetAt - Date.now()) / 1000))
  return NextResponse.json(
    { error: 'Too many attempts. Please wait a few minutes and try again.', retryAfter },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  )
}

/**
 * Check a 6-digit authenticator code and use it up: the same code (or any
 * older one) is refused afterwards, even inside its 90-second window. The
 * step is advanced with a conditional update, so two concurrent requests with
 * the same code cannot both pass.
 */
export async function verifyTotpOnce(userId: string, code: unknown): Promise<boolean> {
  if (typeof code !== 'string') return false
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { twoFactorSecret: true, twoFactorLastStep: true },
  })
  if (!user?.twoFactorSecret) return false
  const step = matchTotpStep(code, user.twoFactorSecret)
  if (step === null) return false
  if (user.twoFactorLastStep !== null && step <= user.twoFactorLastStep) return false
  const { count } = await db.user.updateMany({
    where: {
      id: userId,
      OR: [{ twoFactorLastStep: null }, { twoFactorLastStep: { lt: step } }],
    },
    data: { twoFactorLastStep: step },
  })
  return count === 1
}

/**
 * Check a backup code and remove it. Compare-and-set on the stored list, so
 * the same code cannot be spent by two requests racing each other.
 */
export async function spendBackupCode(userId: string, code: unknown): Promise<boolean> {
  if (typeof code !== 'string' || !code.trim() || code.length > 32) return false
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await db.user.findUnique({ where: { id: userId }, select: { twoFactorBackupCodes: true } })
    if (!user?.twoFactorBackupCodes) return false
    const { valid, remaining } = await consumeBackupCode(code, user.twoFactorBackupCodes)
    if (!valid) return false
    const { count } = await db.user.updateMany({
      where: { id: userId, twoFactorBackupCodes: user.twoFactorBackupCodes },
      data: { twoFactorBackupCodes: remaining },
    })
    if (count === 1) return true
    // The list changed under us (another code was used): re-read and retry.
  }
  return false
}

/** How many unused backup codes remain. */
export function backupCodesLeft(stored: string | null): number {
  if (!stored) return 0
  try {
    const v = JSON.parse(stored)
    return Array.isArray(v) ? v.length : 0
  } catch {
    return 0
  }
}

/**
 * Second factor for a sensitive action when 2FA is on: an authenticator code
 * or, when `allowBackup`, a backup code. Returns true when 2FA is off.
 */
export async function checkSecondFactor(
  user: { id: string; twoFactorEnabled: boolean },
  input: { code?: unknown; backupCode?: unknown },
  opts: { allowBackup?: boolean } = {}
): Promise<boolean> {
  if (!user.twoFactorEnabled) return true
  if (typeof input.code === 'string' && input.code.trim()) return verifyTotpOnce(user.id, input.code)
  if (opts.allowBackup && typeof input.backupCode === 'string' && input.backupCode.trim()) {
    return spendBackupCode(user.id, input.backupCode)
  }
  return false
}
