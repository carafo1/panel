/**
 * Security notices by email: password changed, 2FA turned off, email address
 * change requested/confirmed. These are mandatory (no preference switch) —
 * they are how a customer learns that someone else is in their account.
 *
 * Fire-and-forget: a mail failure never breaks the action that triggered it.
 */
import { sendEmail, escapeHtml } from '@/lib/email'
import { panelBaseUrl } from '@/lib/brand-config'

export function securityNoticeHtml(name: string | null, headline: string, body: string, extraHtml = ''): string {
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;font-size:15px;line-height:1.6;color:#1f2430">
<h1 style="font-size:20px;color:#1f2430">${escapeHtml(headline)}</h1>
<p>Hi ${escapeHtml(name || 'there')},</p>
<p>${escapeHtml(body)}</p>
${extraHtml}
<p style="color:#6b7280;font-size:13px">Time: ${escapeHtml(new Date().toUTCString())}</p>
<p style="color:#b91c1c;font-size:14px">If this was not you, sign in at <a href="${escapeHtml(panelBaseUrl())}">${escapeHtml(panelBaseUrl())}</a>, change your password and contact <a href="mailto:{{supportEmail}}">{{supportEmail}}</a>.</p>
</div>`
}

export async function sendSecurityNoticeEmail(
  to: string,
  name: string | null,
  subject: string,
  body: string
): Promise<void> {
  try {
    await sendEmail({
      to,
      subject: `Security notice: ${subject}`.slice(0, 140),
      html: securityNoticeHtml(name, subject, body),
      text: `${subject}\n\n${body}\n\nIf this was not you, sign in, change your password and contact {{supportEmail}}.`,
      replyTo: 'support',
    })
  } catch (err) {
    console.error('[security-notices] email failed:', err instanceof Error ? err.message : err)
  }
}
