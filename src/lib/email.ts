/**
 * Email service with graceful fallback to console logging.
 *
 * Used by:
 *  - #2 Real Email Delivery
 *
 * If SMTP env vars (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS) are set,
 * we send real email via nodemailer. Otherwise we log to console and return
 * success (demo mode) so the rest of the application keeps working.
 */
import nodemailer, { type Transporter } from 'nodemailer'
import { FROM_EMAIL } from '@/lib/brand-config'
import { isProduction } from '@/lib/demo-mode'
import { effectiveIdentity, identityDefaults, type PlatformIdentity } from '@/lib/platform-settings'
import type { RunPurpose } from '@/lib/site-type'

interface SendEmailOptions {
  to: string
  subject: string
  html: string
  text?: string
  /** Where replies go: the platform's support or billing address (Settings → Platform). */
  replyTo?: 'support' | 'billing'
  /** Append the platform footer (brand, legal name/address, support). Default true. */
  footer?: boolean
}

/** A message after the platform identity has been applied. */
interface BrandedEmail {
  to: string
  subject: string
  html: string
  text: string
  fromName: string
  replyTo?: string
}

interface SendEmailResult {
  success: boolean
  messageId?: string
  demo?: boolean
}

// ─── Platform identity ──────────────────────────────────────────────────
//
// Brand name, support/billing addresses and legal details come from
// Settings → Platform (lib/platform-settings, AppSetting platform.identity),
// each falling back to its env value (lib/brand-config). Templates write the
// tokens below instead of a hard-coded "Apsamo"; sendEmail fills them in.
//
// The sending ADDRESS (FROM_EMAIL) stays env-driven on purpose: it has to
// match the mail server's SPF/DKIM. Only the display name follows the brand.

export const BRAND_TOKENS = {
  brand: '{{brand}}',
  supportEmail: '{{supportEmail}}',
  billingEmail: '{{billingEmail}}',
} as const

/** The identity emails use. Never throws: a database problem means env values. */
export async function emailIdentity(): Promise<PlatformIdentity> {
  try {
    return await effectiveIdentity()
  } catch {
    return identityDefaults()
  }
}

function fillTokens(s: string, id: PlatformIdentity, encode: (v: string) => string): string {
  return s
    .replaceAll(BRAND_TOKENS.brand, encode(id.brandName))
    .replaceAll(BRAND_TOKENS.supportEmail, encode(id.supportEmail))
    .replaceAll(BRAND_TOKENS.billingEmail, encode(id.billingEmail))
}

function addressLines(id: PlatformIdentity): string[] {
  return id.legalAddress
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
}

/** Footer shown under every transactional email. Legal lines only when set. */
export function brandFooter(id: PlatformIdentity): { html: string; text: string } {
  const legal = id.legalName && id.legalName !== id.brandName ? id.legalName : ''
  const address = addressLines(id).join(', ')
  const support = id.supportEmail
  const html =
    `<div style="max-width:560px;margin:24px auto 0;padding:16px 32px 0;border-top:1px solid #e5e7eb;` +
    `font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:12px;line-height:1.6;color:#9ca3af">` +
    `<strong style="color:#6b7280">${escapeHtml(id.brandName)}</strong>` +
    (legal ? `<br/>${escapeHtml(legal)}` : '') +
    (address ? `<br/>${escapeHtml(address)}` : '') +
    (support ? `<br/>Need help? <a href="mailto:${escapeHtml(support)}" style="color:#6b7280">${escapeHtml(support)}</a>` : '') +
    `</div>`
  const text = ['--', id.brandName, legal, address, support ? `Need help? ${support}` : ''].filter(Boolean).join('\n')
  return { html, text }
}

/** Apply the platform identity: tokens, footer, From display name, Reply-To. */
export function brandEmail(opts: SendEmailOptions, id: PlatformIdentity): BrandedEmail {
  const plain = (v: string) => v
  let html = fillTokens(opts.html, id, escapeHtml)
  let text = fillTokens(opts.text ?? opts.html.replace(/<[^>]*>/g, ''), id, plain)
  if (opts.footer !== false) {
    const f = brandFooter(id)
    html = `${html}\n${f.html}`
    text = `${text}\n\n${f.text}`
  }
  const replyTo = opts.replyTo === 'billing' ? id.billingEmail : opts.replyTo === 'support' ? id.supportEmail : undefined
  return {
    to: opts.to,
    subject: headerSafe(fillTokens(opts.subject, id, plain), 200),
    html,
    text,
    // Quotes would break the "Name" <addr> header form; control chars are header injection.
    fromName: headerSafe(id.brandName, 80).replace(/["<>\\]/g, '').trim() || 'Support',
    replyTo: replyTo || undefined,
  }
}

let transporter: Transporter | null = null
let transporterWarningLogged = false

function getTransporter(): Transporter | null {
  if (transporter) return transporter
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
    if (!transporterWarningLogged) {
       
      console.warn(
        '\x1b[33m[email] SMTP env vars not configured - running in demo mode. ' +
          'Set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS to send real email.\x1b[0m'
      )
      transporterWarningLogged = true
    }
    return null
  }

  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: Number(SMTP_PORT) === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  })
  return transporter
}

/**
 * Send mail over HTTPS (port 443) via a provider's REST API. This is the only
 * path that works on hosts where outbound SMTP (25/465/587) is blocked — which
 * is the case on the Apsamo production VPS. Configure with:
 *   EMAIL_PROVIDER = resend | brevo | sendgrid
 *   EMAIL_API_KEY  = <the provider's API key>
 * Returns a result, or `null` for an unknown provider so the caller can fall
 * back to SMTP / demo mode.
 */
async function sendViaApi(
  provider: string,
  apiKey: string,
  opts: BrandedEmail
): Promise<SendEmailResult | null> {
  const text = opts.text
  try {
    if (provider === 'resend') {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: `${opts.fromName} <${FROM_EMAIL}>`,
          to: [opts.to],
          ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
          subject: opts.subject,
          html: opts.html,
          text,
        }),
      })
      if (res.ok) {
        const d = (await res.json().catch(() => ({}))) as { id?: string }
        return { success: true, messageId: d.id }
      }
      console.error('[email] Resend API error', res.status, (await res.text().catch(() => '')).slice(0, 300))
      return { success: false }
    }
    if (provider === 'brevo' || provider === 'sendinblue') {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: FROM_EMAIL, name: opts.fromName },
          to: [{ email: opts.to }],
          ...(opts.replyTo ? { replyTo: { email: opts.replyTo } } : {}),
          subject: opts.subject,
          htmlContent: opts.html,
          textContent: text,
        }),
      })
      if (res.ok) {
        const d = (await res.json().catch(() => ({}))) as { messageId?: string }
        return { success: true, messageId: d.messageId }
      }
      console.error('[email] Brevo API error', res.status, (await res.text().catch(() => '')).slice(0, 300))
      return { success: false }
    }
    if (provider === 'sendgrid') {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: opts.to }] }],
          from: { email: FROM_EMAIL, name: opts.fromName },
          ...(opts.replyTo ? { reply_to: { email: opts.replyTo } } : {}),
          subject: opts.subject,
          content: [
            { type: 'text/plain', value: text || ' ' },
            { type: 'text/html', value: opts.html },
          ],
        }),
      })
      if (res.ok) {
        return { success: true, messageId: res.headers.get('x-message-id') || undefined }
      }
      console.error('[email] SendGrid API error', res.status, (await res.text().catch(() => '')).slice(0, 300))
      return { success: false }
    }
  } catch (err) {
    console.error(`[email] ${provider} API request failed:`, err)
    return { success: false }
  }
  return null // unknown provider → let the caller fall back
}

/**
 * Send an email. Prefers an HTTP-API provider (works where SMTP is blocked),
 * then SMTP, then demo-mode console logging.
 */
export async function sendEmail(
  input: SendEmailOptions
): Promise<SendEmailResult> {
  const opts = brandEmail(input, await emailIdentity())

  // 1) HTTP-API provider (Resend/Brevo/SendGrid) over 443 — the only path that
  //    works on this VPS, where outbound SMTP ports are blocked.
  const provider = (process.env.EMAIL_PROVIDER || '').toLowerCase().trim()
  const apiKey = process.env.EMAIL_API_KEY || process.env.RESEND_API_KEY || ''
  if (provider && apiKey) {
    const apiResult = await sendViaApi(provider, apiKey, opts)
    if (apiResult) return apiResult
  }

  // 2) SMTP (nodemailer) — kept for hosts that allow outbound SMTP.
  const t = getTransporter()
  if (!t) {
    // SECURITY: never print message bodies in production. They carry password
    // reset links, verification links and invitations — anything in the log
    // could take over an account. And don't report a message as sent when it
    // wasn't: callers (and customers) would believe it arrived.
    if (isProduction()) {
      console.error(
        `[email] No email provider configured — "${opts.subject}" to ${opts.to} was NOT sent. ` +
          'Set EMAIL_PROVIDER + EMAIL_API_KEY, or SMTP_HOST/PORT/USER/PASS.'
      )
      return { success: false }
    }
    // Development only: show the message so links can be followed locally.
    console.log(
      `\n========== [DEMO EMAIL] ==========\n` +
        `To: ${opts.to}\n` +
        `Subject: ${opts.subject}\n` +
        `----- HTML -----\n${opts.html}\n` +
        `----------------\n`
    )
    return {
      success: true,
      messageId: `demo-${Date.now()}@${FROM_EMAIL.split('@')[1] || 'apsamo.com'}`,
      demo: true,
    }
  }

  try {
    const info = await t.sendMail({
      from: `"${opts.fromName}" <${FROM_EMAIL}>`,
      to: opts.to,
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
    })
    return { success: true, messageId: info.messageId }
  } catch (error) {
     
    console.error('[email] Failed to send email:', error)
    return { success: false }
  }
}

// ─── Escaping for template values ──────────────────────────────────────

/**
 * HTML-escape a value before it goes into an email body. Names, team names
 * and project names are chosen by users: unescaped, a team called
 * `<a href="https://evil">Reset your password</a>` put a working phishing
 * link inside a genuine Apsamo email sent to someone else.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** A value for a header line (Subject): no CR/LF, bounded length. */
function headerSafe(value: unknown, max = 120): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max)
}

/**
 * Send a welcome + email-verification email.
 */
export async function sendWelcomeEmail(
  email: string,
  name: string,
  verificationUrl: string
): Promise<SendEmailResult> {
  const n = escapeHtml(name)
  const v = escapeHtml(verificationUrl)
  return sendEmail({
    to: email,
    subject: 'Welcome to {{brand}} - please verify your email',
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: auto; padding: 32px;">
        <h1 style="color: #706fd3;">Welcome to {{brand}}, ${n}!</h1>
        <p>We're excited to have you on board. Before you can start deploying, please verify your email address:</p>
        <p style="text-align: center; margin: 32px 0;">
          <a href="${v}" style="background: #706fd3; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Verify Email
          </a>
        </p>
        <p style="color: #6b7280; font-size: 14px;">
          Or copy this link into your browser:<br/>
          <a href="${v}">${v}</a>
        </p>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;"/>
        <p style="color: #9ca3af; font-size: 12px;">
          If you did not create an account, you can safely ignore this email.
        </p>
      </div>
    `,
    text: `Welcome to {{brand}}, ${name}!\n\nPlease verify your email by visiting: ${verificationUrl}`,
  })
}

/**
 * Send a password-reset email.
 */
export async function sendPasswordResetEmail(
  email: string,
  resetUrl: string
): Promise<SendEmailResult> {
  const r = escapeHtml(resetUrl)
  return sendEmail({
    to: email,
    subject: 'Reset your {{brand}} password',
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: auto; padding: 32px;">
        <h1 style="color: #706fd3;">Password reset request</h1>
        <p>We received a request to reset your {{brand}} password. Click the button below to choose a new password:</p>
        <p style="text-align: center; margin: 32px 0;">
          <a href="${r}" style="background: #706fd3; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Reset Password
          </a>
        </p>
        <p style="color: #6b7280; font-size: 14px;">
          Or copy this link into your browser:<br/>
          <a href="${r}">${r}</a>
        </p>
        <p style="color: #ef4444; font-size: 13px;">
          This link will expire in 1 hour. If you did not request a reset, please ignore this email.
        </p>
      </div>
    `,
    text: `Reset your {{brand}} password by visiting: ${resetUrl}\n\nThis link expires in 1 hour.`,
  })
}

/**
 * Send a team-invitation email.
 */
export async function sendTeamInvitationEmail(
  email: string,
  teamName: string,
  inviteUrl: string
): Promise<SendEmailResult> {
  const t = escapeHtml(teamName)
  const i = escapeHtml(inviteUrl)
  return sendEmail({
    to: email,
    subject: `You've been invited to join "${headerSafe(teamName)}" on {{brand}}`,
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: auto; padding: 32px;">
        <h1 style="color: #706fd3;">Team invitation</h1>
        <p>You've been invited to collaborate on the team <strong>${t}</strong> on {{brand}}.</p>
        <p style="text-align: center; margin: 32px 0;">
          <a href="${i}" style="background: #706fd3; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
            Accept Invitation
          </a>
        </p>
        <p style="color: #6b7280; font-size: 14px;">
          Or copy this link into your browser:<br/>
          <a href="${i}">${i}</a>
        </p>
      </div>
    `,
    text: `You've been invited to join "${teamName}" on {{brand}}.\n\nAccept: ${inviteUrl}`,
  })
}

/**
 * Words for a deployment-status email. A managed WordPress site's run is an
 * install or a settings change, never a "deployment" (lib/site-type).
 */
export function deploymentEmailWords(
  projectName: string,
  status: string,
  purpose: RunPurpose = 'deploy'
): { title: string; body: string } {
  const ok = status === 'live' || status === 'success'
  const name = projectName
  switch (purpose) {
    case 'install':
      return ok
        ? { title: 'WordPress installed', body: `WordPress is installed on ${name}.` }
        : {
            title: 'WordPress install failed',
            body: `The WordPress install for ${name} did not finish. Nothing was published. Open the website in the panel to try again, or reply to contact support.`,
          }
    case 'apply':
      return ok
        ? { title: 'Settings applied', body: `The settings of ${name} were applied.` }
        : {
            title: 'Settings not applied',
            body: `Applying the settings of ${name} did not finish. Its files and database were not changed. Open the website in the panel to try again.`,
          }
    default:
      return ok
        ? { title: 'Deploy succeeded', body: `The latest deploy of ${name} succeeded and is now live.` }
        : {
            title: 'Deploy failed',
            body: `The latest deploy of ${name} failed. If the site was already online, it keeps serving the previous version. The build log on the website's page shows what went wrong.`,
          }
  }
}

/**
 * Send a deployment-status email (worded for an install, a settings change
 * or a deploy).
 */
export async function sendDeploymentEmail(
  email: string,
  projectName: string,
  status: string,
  url?: string,
  purpose: RunPurpose = 'deploy'
): Promise<SendEmailResult> {
  const isSuccess = status === 'live' || status === 'success'
  const color = isSuccess ? '#706fd3' : '#ef4444'
  const icon = isSuccess ? '✅' : '⚠️'
  const words = deploymentEmailWords(projectName, status, purpose)

  const title = escapeHtml(words.title)
  const body = escapeHtml(words.body)
  const u = url ? escapeHtml(url) : ''
  return sendEmail({
    to: email,
    subject: `${icon} ${headerSafe(words.title, 40)}: ${headerSafe(projectName)}`,
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: auto; padding: 32px;">
        <h1 style="color: ${color};">${icon} ${title}</h1>
        <p>${body}</p>
        ${
          u
            ? `<p>Your website: <a href="${u}">${u}</a></p>`
            : ''
        }
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;"/>
        <p style="color: #9ca3af; font-size: 12px;">
          You're receiving this email because website update notifications are on in your notification settings.
        </p>
      </div>
    `,
    text: `${icon} ${words.title}\n\n${words.body}${
      url ? `\n\nYour website: ${url}` : ''
    }`,
  })
}

// ─── Automatic WordPress updates (lib/wp-auto-update.ts) ──────────────────

export interface AutoUpdateEmailChange {
  kind: 'core' | 'plugin' | 'theme'
  name: string
  title?: string
  from: string
  to: string
}

export interface AutoUpdateEmailInput {
  outcome: 'updated' | 'failed'
  changes: AutoUpdateEmailChange[]
  /** Customer-safe reason, for a failed run. */
  reason?: string | null
  /** For a failed run: true = the pre-update backup was restored, false = restoring failed. */
  restored?: boolean | null
  /** Automatic updates were paused for the site after this run. */
  paused?: boolean
}

function changeLine(c: AutoUpdateEmailChange): string {
  const what = c.kind === 'core' ? 'WordPress' : `${c.title || c.name} (${c.kind})`
  return `${what}: ${c.from} → ${c.to}`
}

/**
 * Words for the summary email of an automatic WordPress update run. Sent only
 * when something was updated or the run failed (never for "no updates").
 */
export function wordPressAutoUpdateEmailWords(
  siteName: string,
  input: AutoUpdateEmailInput
): { title: string; intro: string; lines: string[]; outro: string } {
  const lines = input.changes.map(changeLine)
  if (input.outcome === 'updated') {
    return {
      title: 'WordPress updates installed',
      intro: `These updates were installed automatically on ${siteName}. The site was checked afterwards and answers normally:`,
      lines,
      outro: 'A backup taken just before updating is in the Backups tab if you need it.',
    }
  }
  if (input.restored === true) {
    return {
      title: 'WordPress updates undone',
      intro:
        `After the automatic updates on ${siteName}, the site did not answer normally` +
        (input.reason ? ` (${input.reason})` : '') +
        '. It was restored automatically from the backup taken just before updating, so it runs as it did before. These were the updates that were undone:',
      lines,
      outro: input.paused
        ? 'Automatic updates are paused for this site until you turn them on again in its WordPress tab. Try the updates one at a time from that tab to find the one that causes the problem.'
        : 'Try the updates one at a time from the WordPress tab to find the one that causes the problem.',
    }
  }
  if (input.restored === false) {
    return {
      title: 'WordPress updates need attention',
      intro:
        `After the automatic updates on ${siteName}, the site did not answer normally` +
        (input.reason ? ` (${input.reason})` : '') +
        ', and restoring the backup taken before updating did not finish. Our team has been alerted and will look at it.',
      lines,
      outro: 'You can also restore the backup yourself from the Backups tab, or reply to this email to contact support.',
    }
  }
  return {
    title: 'WordPress updates did not run',
    intro: `The automatic WordPress updates on ${siteName} could not be installed${input.reason ? `: ${input.reason}` : '.'} Nothing on the site was changed.`,
    lines,
    outro: 'They will be tried again the next night. You can also update from the WordPress tab.',
  }
}

/** Send the summary of an automatic WordPress update run to the site owner. */
export async function sendWordPressAutoUpdateEmail(
  email: string,
  siteName: string,
  input: AutoUpdateEmailInput,
  url?: string | null
): Promise<SendEmailResult> {
  const w = wordPressAutoUpdateEmailWords(siteName, input)
  const ok = input.outcome === 'updated'
  const color = ok ? '#706fd3' : '#ef4444'
  const icon = ok ? '✅' : '⚠️'
  const u = url ? escapeHtml(url) : ''
  return sendEmail({
    to: email,
    subject: `${icon} ${headerSafe(w.title, 40)}: ${headerSafe(siteName)}`,
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: auto; padding: 32px;">
        <h1 style="color: ${color};">${icon} ${escapeHtml(w.title)}</h1>
        <p>${escapeHtml(w.intro)}</p>
        ${w.lines.length ? `<ul>${w.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : ''}
        <p>${escapeHtml(w.outro)}</p>
        ${u ? `<p>Your website: <a href="${u}">${u}</a></p>` : ''}
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;"/>
        <p style="color: #9ca3af; font-size: 12px;">
          You're receiving this email because automatic WordPress updates are on for this website and website update notifications are on in your notification settings.
        </p>
      </div>
    `,
    text: `${icon} ${w.title}\n\n${w.intro}\n${w.lines.map((l) => `- ${l}`).join('\n')}\n\n${w.outro}${url ? `\n\nYour website: ${url}` : ''}`,
  })
}
