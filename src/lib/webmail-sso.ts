/**
 * Webmail single sign-on
 * ======================
 *
 * Signs a customer into webmail from the panel without them typing a password.
 *
 * Why it has to work this way — all measured against the live mail server:
 *
 *  - SOGo's own login form can never accept a real password. Mailcow writes a
 *    random, unusable hash into SOGo's auth view on purpose ("generate random
 *    password for sogo to deny direct login", its own source). So /SOGo/ is a
 *    dead end and always was.
 *  - App passwords are rejected by mailcow's UI login (tested: real password →
 *    302 + MAILCOWUI logged; app password → 200, refused). So a scoped
 *    throwaway credential cannot drive this.
 *  - Mailcow's UI login accepts a cold cross-origin POST with no cookies and no
 *    CSRF token (tested: 302 + MAILCOWUI logged). That is what makes an
 *    auto-submitted form from the panel viable.
 *
 * Which leaves exactly one workable credential: the real mailbox password,
 * encrypted at rest and replayed by the browser into mailcow's login form.
 *
 * The password is written into a self-submitting form rather than sent through
 * a URL, so it never lands in browser history, a Referer header, or a server
 * access log. The page is generated per click, is `no-store`, and is only
 * reachable by the authenticated owner of that mailbox.
 */
import crypto from 'crypto'
import { db } from '@/lib/db'
import { encrypt, decrypt } from '@/lib/encryption'
import { mailServerHost } from '@/lib/email-hosting'

/**
 * Remember (or update) the password the panel just set for a mailbox.
 *
 * Best-effort by design: single sign-on is a convenience, so a storage failure
 * must never break creating a mailbox or changing its password.
 */
export async function rememberMailboxPassword(opts: {
  serviceId: string
  address: string
  password: string
}): Promise<void> {
  const address = opts.address.toLowerCase().trim()
  try {
    const passwordEnc = encrypt(opts.password)
    await db.emailMailboxSecret.upsert({
      where: { address },
      create: { serviceId: opts.serviceId, address, passwordEnc },
      update: { serviceId: opts.serviceId, passwordEnc, lastVerifiedAt: null },
    })
  } catch (err) {
    console.error('[webmail-sso] could not store credential for', address, err)
  }
}

/** Drop a stored credential — used when the mailbox is deleted. */
export async function forgetMailboxPassword(address: string): Promise<void> {
  await db.emailMailboxSecret
    .deleteMany({ where: { address: address.toLowerCase().trim() } })
    .catch(() => {})
}

/**
 * The plaintext password for a mailbox, or null when the panel does not hold
 * one (created outside the panel, or changed directly in mailcow).
 */
export async function getMailboxPassword(
  address: string
): Promise<string | null> {
  const row = await db.emailMailboxSecret
    .findUnique({ where: { address: address.toLowerCase().trim() } })
    .catch(() => null)
  if (!row) return null
  try {
    const plain = decrypt(row.passwordEnc)
    return plain || null
  } catch (err) {
    // A rotated ENCRYPTION_KEY makes old ciphertext undecryptable. Treat it as
    // "no credential" so the customer falls back to normal login.
    console.error('[webmail-sso] could not decrypt credential for', address, err)
    return null
  }
}

export async function hasStoredPassword(address: string): Promise<boolean> {
  const row = await db.emailMailboxSecret
    .findUnique({
      where: { address: address.toLowerCase().trim() },
      select: { id: true },
    })
    .catch(() => null)
  return Boolean(row)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * An HTML page that posts the credential straight into mailcow's login form
 * and lands the customer in webmail.
 *
 * The form targets the mail host's front page because that is what issues the
 * session; mailcow then redirects onward. `referrerPolicy=no-referrer` keeps
 * the panel URL out of the mail server's logs, and the form is submitted on
 * load so nothing is left on screen if scripting is slow.
 */
export function buildSsoPage(opts: {
  address: string
  password: string
}): string {
  const host = mailServerHost()
  const action = `https://${host}/`
  const user = escapeHtml(opts.address)
  const pass = escapeHtml(opts.password)

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Signing you in…</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;
       align-items:center;justify-content:center;height:100vh;margin:0;
       background:#0b0a1f;color:#e8e8f0}
  .box{text-align:center}
  .spin{width:34px;height:34px;margin:0 auto 14px;border:3px solid #3a3760;
        border-top-color:#8888ff;border-radius:50%;animation:r .8s linear infinite}
  @keyframes r{to{transform:rotate(360deg)}}
  .sub{opacity:.65;font-size:13px;margin-top:6px}
  button{margin-top:16px;padding:8px 16px;border-radius:6px;border:0;
         background:#706FD3;color:#fff;font-size:14px;cursor:pointer}
</style>
</head>
<body>
  <div class="box">
    <div class="spin"></div>
    <div>Signing you in to webmail…</div>
    <div class="sub">${user}</div>
    <form id="f" method="POST" action="${action}">
      <input type="hidden" name="login_user" value="${user}">
      <input type="hidden" name="pass_user" value="${pass}">
      <noscript><button type="submit">Continue to webmail</button></noscript>
    </form>
  </div>
<script>document.getElementById('f').submit();</script>
</body>
</html>`
}

/**
 * Apsamo Mail inbox (SnappyMail on its own host, deploy/webmail) — used when
 * installed, otherwise the caller falls back to the Mailcow form (SOGo).
 *
 * The panel hands the credential to the inbox's SSO bridge server to server,
 * over loopback, signed with WEBMAIL_SSO_SECRET (HMAC-SHA256, timestamp and
 * single-use nonce). The bridge first checks the password against IMAP, then
 * answers with SnappyMail's single-use SSO hash (valid 10 seconds) and a
 * go_token that binds that hash to the panel. The browser only ever carries
 * the hash and token, never the password, and the inbox accepts them only
 * from a page on the panel's origin.
 *
 * Addresses must be ASCII: the bridge refuses anything else
 * ("non_ascii_address"), so both sides always sign exactly the same bytes.
 */
export interface InboxHandoff {
  hash: string
  ts: number
  goToken: string
  /** https://<inbox host>/apsamo-sso.php?go */
  action: string
}

/** Origin of WEBMAIL_INBOX_URL (https only), or null when unset or invalid. */
function inboxOrigin(): string | null {
  const raw = process.env.WEBMAIL_INBOX_URL || ''
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && u.hostname ? u.origin : null
  } catch {
    return null
  }
}

export async function requestInboxSsoHash(opts: {
  address: string
  password: string
}): Promise<InboxHandoff | null> {
  const url = process.env.WEBMAIL_SSO_INTERNAL_URL || ''
  const secret = process.env.WEBMAIL_SSO_SECRET || ''
  const origin = inboxOrigin()
  if (!url || secret.length < 32 || !origin) return null

  // Loopback only: the credential must never cross a network.
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return null
  }
  if (
    target.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  ) {
    console.error('[webmail-sso] WEBMAIL_SSO_INTERNAL_URL must be a loopback http URL')
    return null
  }

  // Canonical form, signed byte for byte as sent. Non-ASCII addresses are
  // not handed to the inbox (the bridge would refuse them).
  const email = opts.address.trim().toLowerCase()
  if (/[^\x20-\x7e]/.test(email)) {
    console.error('[webmail-sso] inbox hand-off skipped: non-ASCII address')
    return null
  }
  const ts = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomBytes(24).toString('base64url')
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`apsamo-webmail-sso-v1\n${ts}\n${nonce}\n${email}\n${opts.password}`)
    .digest('hex')

  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Apsamo-Panel': '1' },
      body: JSON.stringify({ email, password: opts.password, ts, nonce, sig }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) {
      console.error('[webmail-sso] inbox bridge answered', res.status)
      return null
    }
    const data = (await res.json()) as {
      hash?: unknown
      ts?: unknown
      go_token?: unknown
    }
    if (
      typeof data.hash !== 'string' ||
      !/^[a-f0-9]{40}$/.test(data.hash) ||
      typeof data.go_token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(data.go_token) ||
      typeof data.ts !== 'number' ||
      !Number.isInteger(data.ts)
    ) {
      return null
    }
    return {
      hash: data.hash,
      ts: data.ts,
      goToken: data.go_token,
      action: `${origin}/apsamo-sso.php?go`,
    }
  } catch (err) {
    // Never log the error object itself: it can carry the request body.
    console.error(
      '[webmail-sso] inbox bridge unreachable:',
      err instanceof Error ? err.name : 'unknown'
    )
    return null
  }
}

/**
 * Page that posts the hand-off to the inbox host's ?go hop, which redeems it
 * from the inbox origin (SnappyMail refuses ?Sso opened from another origin).
 * It must be served with a referrer policy that keeps the Origin header
 * (strict-origin): with no-referrer browsers send "Origin: null", and the
 * inbox refuses the hop. The password is not in this page.
 */
export function buildInboxSsoPage(opts: {
  address: string
  handoff: InboxHandoff
}): string {
  const action = escapeHtml(opts.handoff.action)
  const user = escapeHtml(opts.address)
  const hash = escapeHtml(opts.handoff.hash)
  const ts = escapeHtml(String(opts.handoff.ts))
  const token = escapeHtml(opts.handoff.goToken)

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="strict-origin">
<title>Opening Apsamo Mail…</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;
       align-items:center;justify-content:center;height:100vh;margin:0;
       background:#0B1020;color:#e8e8f0}
  .box{text-align:center;padding:0 16px}
  .spin{width:34px;height:34px;margin:0 auto 14px;border:3px solid #3a3760;
        border-top-color:#8888ff;border-radius:50%;animation:r .8s linear infinite}
  @keyframes r{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){.spin{animation:none}}
  .sub{opacity:.65;font-size:13px;margin-top:6px}
  button{margin-top:16px;min-height:44px;padding:0 18px;border-radius:12px;border:0;
         background:#5B57D6;color:#fff;font-size:14px;cursor:pointer}
</style>
</head>
<body>
  <div class="box" role="status">
    <div class="spin" aria-hidden="true"></div>
    <div>Opening your inbox…</div>
    <div class="sub">${user}</div>
    <form id="f" method="POST" action="${action}">
      <input type="hidden" name="mode" value="panel">
      <input type="hidden" name="hash" value="${hash}">
      <input type="hidden" name="ts" value="${ts}">
      <input type="hidden" name="go_token" value="${token}">
      <noscript><button type="submit">Continue to your inbox</button></noscript>
    </form>
  </div>
<script>document.getElementById('f').submit();</script>
</body>
</html>`
}
