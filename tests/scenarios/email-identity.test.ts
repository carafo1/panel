/**
 * Transactional emails use Settings → Platform (platform.identity): brand
 * name in subjects, bodies and the From display name, support / billing
 * addresses, and legal name / address in the footer — each falling back to
 * the env value. The From ADDRESS stays env-driven (SPF/DKIM).
 */
import { describe, it, expect, beforeEach, afterAll, spyOn, setDefaultTimeout } from 'bun:test'
import { db } from '@/lib/db'
import { FROM_EMAIL } from '@/lib/brand-config'
import { brandEmail, brandFooter, emailIdentity, sendEmail, sendPasswordResetEmail } from '@/lib/email'
import { clearPlatformSettingsCache, identityDefaults, saveIdentity } from '@/lib/platform-settings'
import { broadcastEmailHtml } from '@/lib/broadcast'
import * as tickets from '@/app/api/support/tickets/route'
import * as messages from '@/app/api/support/tickets/[id]/messages/route'
import { makeUser, authed, params } from './helpers'

setDefaultTimeout(30_000)

const IDENTITY = {
  brandName: 'Nordlicht Hosting',
  supportEmail: 'help@nordlicht.test',
  billingEmail: 'accounts@nordlicht.test',
  legalName: 'Nordlicht Digital GmbH',
  legalAddress: 'Hafenstrasse 1\n20457 Hamburg\nGermany',
  taxId: 'DE123456789',
}

async function resetIdentity() {
  await db.appSetting.deleteMany({ where: { key: 'platform.identity' } })
  clearPlatformSettingsCache()
}

/** Capture what the demo transport prints (no provider is configured in tests). */
async function captureDemo(fn: () => Promise<unknown>): Promise<string> {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    await fn()
    return log.mock.calls.map((c) => c.join(' ')).join('\n')
  } finally {
    log.mockRestore()
  }
}

beforeEach(resetIdentity)
afterAll(resetIdentity)

describe('email identity', () => {
  it('falls back to the env values when nothing is saved', async () => {
    const env = identityDefaults()
    const id = await emailIdentity()
    expect(id).toEqual(env)
    const out = brandEmail({ to: 'a@x.test', subject: 'Welcome to {{brand}}', html: '<p>Write to {{supportEmail}} or {{billingEmail}}</p>' }, id)
    expect(out.subject).toBe(`Welcome to ${env.brandName}`)
    expect(out.html).toContain(`Write to ${env.supportEmail} or ${env.billingEmail}`)
    expect(out.fromName).toBe(env.brandName.replace(/["<>\\]/g, ''))
    // No legal block when no legal details are set.
    expect(brandFooter(id).html).not.toContain('undefined')
    expect(out.html).toContain(env.brandName)
  })

  it('uses the saved brand, addresses and legal details everywhere', async () => {
    const admin = await makeUser('ident-admin', 'super_admin')
    await saveIdentity(IDENTITY, admin.id)
    const id = await emailIdentity()
    const out = brandEmail(
      { to: 'a@x.test', subject: 'Reset your {{brand}} password', html: '<p>{{brand}} — {{billingEmail}}</p>', replyTo: 'billing' },
      id
    )
    expect(out.subject).toBe('Reset your Nordlicht Hosting password')
    expect(out.fromName).toBe('Nordlicht Hosting')
    expect(out.replyTo).toBe('accounts@nordlicht.test')
    expect(out.html).toContain('<p>Nordlicht Hosting — accounts@nordlicht.test</p>')
    // Footer: brand, legal name, one-line address, support address.
    expect(out.html).toContain('Nordlicht Digital GmbH')
    expect(out.html).toContain('Hafenstrasse 1, 20457 Hamburg, Germany')
    expect(out.html).toContain('mailto:help@nordlicht.test')
    expect(out.text).toContain('Nordlicht Digital GmbH')
    expect(out.text).toContain('Need help? help@nordlicht.test')
    expect(brandEmail({ to: 'a', subject: 's', html: 'h', replyTo: 'support' }, id).replyTo).toBe('help@nordlicht.test')
    expect(brandEmail({ to: 'a', subject: 's', html: 'h', footer: false }, id).html).toBe('h')
  })

  it('escapes the brand in HTML and keeps headers single-line', () => {
    const id = { ...identityDefaults(), brandName: 'Evil <script>"Co"</script>' }
    const out = brandEmail({ to: 'a', subject: 'Hi from {{brand}}\r\nBcc: x@y.test', html: '<p>{{brand}}</p>' }, id)
    expect(out.html).toContain('<p>Evil &lt;script&gt;&quot;Co&quot;&lt;/script&gt;</p>')
    expect(out.html).not.toContain('<script>')
    expect(out.subject).not.toMatch(/[\r\n]/)
    expect(out.fromName).not.toMatch(/["<>]/)
  })

  it('real templates (password reset, broadcast) carry the saved brand and no hard-coded name', async () => {
    const admin = await makeUser('ident-admin2', 'super_admin')
    await saveIdentity(IDENTITY, admin.id)
    const printed = await captureDemo(() => sendPasswordResetEmail('u@x.test', 'https://panel.test/reset?t=1'))
    expect(printed).toContain('Subject: Reset your Nordlicht Hosting password')
    expect(printed).toContain('reset your Nordlicht Hosting password')
    expect(printed).toContain('Nordlicht Digital GmbH')
    expect(printed).not.toContain('Apsamo Technology')
    expect(printed).not.toContain('{{')

    expect(broadcastEmailHtml('Sam', 'Maintenance tonight')).toContain('{{brand}}')
    const b = await captureDemo(() => sendEmail({ to: 'u@x.test', subject: 'Notice', html: broadcastEmailHtml('Sam', 'Maintenance tonight') }))
    expect(b).toContain('— Nordlicht Hosting')
  })

  it('support reply emails use the brand and set Reply-To to the support address', async () => {
    const admin = await makeUser('ident-staff', 'admin')
    await saveIdentity(IDENTITY, admin.id)
    const customer = await makeUser('ident-cust')
    const opened = await tickets.POST(
      authed(customer.token, '/api/support/tickets', {
        method: 'POST',
        body: JSON.stringify({ subject: 'Mail bounce', body: 'help', category: 'email' }),
        headers: { 'x-forwarded-for': '10.92.0.1' },
      })
    )
    const { ticket } = await opened.json()
    const printed = await captureDemo(() =>
      messages.POST(
        authed(admin.token, `/api/support/tickets/${ticket.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ body: 'We fixed the SPF record.' }),
          headers: { 'x-forwarded-for': '10.92.0.2' },
        }),
        params({ id: ticket.id })
      )
    )
    expect(printed).toContain(`Subject: [Nordlicht Hosting ${ticket.reference}] Mail bounce`)
    expect(printed).toContain('The Nordlicht Hosting support team replied')
    expect(printed).toContain('help@nordlicht.test')
  })

  it('keeps the From ADDRESS env-driven while the display name follows the brand', async () => {
    const admin = await makeUser('ident-from', 'super_admin')
    await saveIdentity(IDENTITY, admin.id)
    const saved = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, EMAIL_API_KEY: process.env.EMAIL_API_KEY }
    process.env.EMAIL_PROVIDER = 'resend'
    process.env.EMAIL_API_KEY = 'test-key-not-real'
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response(JSON.stringify({ id: 'm1' }), { status: 200 })
    }) as typeof fetch)
    try {
      const r = await sendEmail({ to: 'u@x.test', subject: 'Invoice from {{brand}}', html: '<p>x</p>', replyTo: 'billing' })
      expect(r.success).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toContain('api.resend.com')
      expect(calls[0].body.from).toBe(`Nordlicht Hosting <${FROM_EMAIL}>`)
      expect(calls[0].body.reply_to).toBe('accounts@nordlicht.test')
      expect(calls[0].body.subject).toBe('Invoice from Nordlicht Hosting')
    } finally {
      fetchSpy.mockRestore()
      process.env.EMAIL_PROVIDER = saved.EMAIL_PROVIDER ?? ''
      process.env.EMAIL_API_KEY = saved.EMAIL_API_KEY ?? ''
    }
  })
})
