import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { sendWelcomeEmail } from '@/lib/email'
import { logAudit } from '@/lib/audit'
import { withRateLimit } from '@/lib/rate-limit'
import { maintenanceBlock } from '@/lib/platform-settings'
import { newVerificationToken, verificationUrl as buildVerificationUrl } from '@/lib/email-verification'
import { attachReferral } from '@/lib/referrals'
import { cleanName, isValidEmail, normalizeEmail, passwordProblem } from '@/lib/password-policy'
import { findUserIdByEmail } from '@/lib/account-security'

// Anti-spam: 5 registrations per IP per minute.
export const POST = withRateLimit(registerHandler, { limit: 5, windowMs: 60_000 })

async function registerHandler(request: Request) {
  try {
    // Maintenance mode can pause sign-ups (Settings → Platform).
    const paused = await maintenanceBlock('signups')
    if (paused) return paused

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { password } = body as { password?: unknown }

    if (!body.name || !body.email || !password) {
      return NextResponse.json(
        { error: 'Name, email, and password are required' },
        { status: 400 }
      )
    }

    const nameCheck = cleanName(body.name)
    if (!nameCheck.ok) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 })
    }
    const name = nameCheck.value

    // Shared policy (lib/password-policy): 8+ chars, letters and numbers, not a common password.
    const problem = passwordProblem(password)
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 })
    }

    // Addresses are stored and looked up lower-cased (Foo@x.com == foo@x.com).
    const email = normalizeEmail(body.email)
    if (!isValidEmail(email)) {
      return NextResponse.json(
        { error: 'Please enter a valid email address' },
        { status: 400 }
      )
    }

    // Check if user already exists
    const existingUser = await findUserIdByEmail(body.email)
    if (existingUser) {
      return NextResponse.json(
        { error: 'Email already registered' },
        { status: 409 }
      )
    }

    // Hash password
    const hashedPassword = await hashPassword(password as string)

    // Verification link: stored only as a hash, expires in 48h (lib/email-verification).
    const verification = newVerificationToken()

    // Create user
    const user = await db.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        role: 'user',
        emailVerified: false,
        ...verification.data,
      },
    })

    // Signed up with someone's referral link? (Never blocks registration.)
    await attachReferral(user.id, body.referralCode)

    // Never log the link: it is a credential for this account.
    const verificationUrl = buildVerificationUrl(verification.token)

    // Send the real welcome + verification email.
    // In demo mode (no SMTP env vars) this simply logs to console.
    await sendWelcomeEmail(user.email, user.name, verificationUrl)

    // Create welcome notification
    await db.notification.create({
      data: {
        userId: user.id,
        title: 'Welcome to Apsamo Technology!',
        message: 'Your account has been created. Please verify your email address to get started.',
        type: 'info',
      },
    })

    // Audit successful registration
    await logAudit({
      userId: user.id,
      action: 'user.register',
      resource: 'user',
      resourceId: user.id,
      req: request,
      metadata: { email: user.email, name: user.name },
    })

    // Security: do NOT return the verification token or a session JWT.
    // The user must click the link in the email to verify their account,
    // then sign in normally.
    return NextResponse.json(
      {
        message:
          'Registration successful. Check your email for verification link.',
      },
      { status: 201 }
    )
  } catch (error) {
    console.error('Registration error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
