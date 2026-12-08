/**
 * Admin → Email centre.
 *
 * The e2e build has no Mailcow, so:
 *  - one test checks the honest "not configured" state from the real API;
 *  - the rest answer /api/admin/mail-server* with realistic fixtures (shapes
 *    from src/lib/mail-admin.ts) to exercise the screens and their actions.
 */
import type { Page, Route } from '@playwright/test'
import { test, expect, signIn, sidebar, SIGNED_OUT_ALLOW } from './support'
import { ADMIN } from './fixtures'
import { generateTokenAt } from '../../src/lib/totp'

test.use({ storageState: { cookies: [], origins: [] } })

// Each test starts signed out, so the first session check is a 401 by design.
test.beforeEach(({ health }) => {
  for (const a of SIGNED_OUT_ALLOW) health.allow(a.pattern, a.reason)
})

const NOW = Date.now()
const iso = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString()

const OVERVIEW = {
  health: {
    version: '2026-11',
    runningCount: 3,
    disk: { used: '40G', total: '67G', usedPercent: 63 },
    services: [
      { name: 'sogo', state: 'exited', running: false, startedAt: iso(600), image: 'sogo:1' },
      { name: 'postfix', state: 'running', running: true, startedAt: iso(900), image: 'postfix:1' },
      { name: 'dovecot', state: 'running', running: true, startedAt: iso(900), image: 'dovecot:2' },
      { name: 'rspamd', state: 'running', running: true, startedAt: iso(900), image: 'rspamd:2' },
    ],
  },
  queued: 2,
  deferred: 1,
  quarantined: 1,
  activeBans: 1,
}

const MAILBOXES = [
  {
    address: 'info@shop.example',
    domain: 'shop.example',
    name: 'Shop Info',
    active: true,
    quotaBytes: 2 * 1024 ** 3,
    usedBytes: 1.8 * 1024 ** 3,
    percentUsed: 90,
    messages: 1200,
    lastLogin: iso(30),
    mustChangePassword: false,
    createdAt: '2026-11-01 10:00:00',
    owner: { id: 'u1', email: 'owner@shop.example', name: 'Shop Owner', source: 'email-hosting' },
  },
  {
    address: 'sales@other.example',
    domain: 'other.example',
    name: 'Sales',
    active: false,
    quotaBytes: 1024 ** 3,
    usedBytes: 0,
    percentUsed: 0,
    messages: 0,
    lastLogin: '',
    mustChangePassword: true,
    createdAt: '2026-11-02 10:00:00',
    owner: null,
  },
]

const QUEUE = [
  {
    id: 'ABC123DEF4',
    queue: 'deferred',
    arrivedAt: iso(15),
    size: 4096,
    sender: 'info@shop.example',
    recipients: ['someone@gmail.test (connection timed out)'],
  },
  {
    id: 'FED987CBA6',
    queue: 'active',
    arrivedAt: iso(1),
    size: 2048,
    sender: 'sales@other.example',
    recipients: ['buyer@outlook.test'],
  },
]

/** Answers the mail-server API and records every action posted. */
async function mockMailServer(page: Page) {
  const actions: Record<string, unknown>[] = []
  await page.route('**/api/admin/mail-server**', async (route: Route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/actions')) {
      const body = route.request().postDataJSON() as Record<string, unknown>
      actions.push(body)
      const json =
        body.type === 'mailbox' && body.action === 'reset-password'
          ? { success: true, temporaryPassword: 'Tmp7kQx9Rz2mWp4Hn8' }
          : { success: true }
      return route.fulfill({ json })
    }
    const view = url.searchParams.get('view') || 'overview'
    const json =
      view === 'overview'
        ? OVERVIEW
        : view === 'mailboxes'
          ? { items: MAILBOXES }
          : view === 'queue'
            ? { items: QUEUE }
            : view === 'quarantine'
              ? {
                  items: [
                    {
                      id: 7,
                      subject: 'You won a prize',
                      sender: 'spam@bad.test',
                      recipient: 'info@shop.example',
                      score: 15.2,
                      action: 'reject',
                      createdAt: iso(45),
                    },
                  ],
                }
              : view === 'security'
                ? {
                    banTimeSeconds: 1800,
                    maxAttempts: 10,
                    retryWindowSeconds: 600,
                    activeBans: [
                      { network: '203.0.113.9/32', ip: '203.0.113.9', remaining: '00h 25m 10s', queuedForUnban: false },
                    ],
                    permanentBans: [],
                  }
                : {
                    kind: url.searchParams.get('kind') || 'postfix',
                    entries: [
                      { time: iso(2), program: 'postfix/smtp', priority: 'info', message: 'status=sent (250 OK) to buyer@outlook.test' },
                      { time: iso(3), program: 'postfix/smtp', priority: 'warning', message: 'status=deferred (connection timed out)' },
                    ],
                  }
    return route.fulfill({ json })
  })
  return actions
}

/**
 * A code from a 30-second step the server has not accepted yet. TOTP codes
 * are single-use (replay protection), and the server accepts one step of
 * drift either way, so each sign-in takes the next unused step and waits only
 * when that would be more than one step ahead.
 */
let lastTotpStep = 0
async function freshTotp(): Promise<string> {
  const step = () => Math.floor(Date.now() / 30_000)
  const target = Math.max(step(), lastTotpStep + 1)
  while (target > step() + 1) await new Promise((r) => setTimeout(r, 1000))
  lastTotpStep = target
  return generateTokenAt(ADMIN.totpSecret, target * 30)
}

async function openEmailCenter(page: Page) {
  await signIn(page, ADMIN.email, ADMIN.password)
  // Admins complete a 2FA step; without it the account is served as a user.
  const code = page.getByLabel('Authentication code')
  await expect(code).toBeVisible()
  await code.click()
  await page.keyboard.type(await freshTotp())
  await page.getByRole('button', { name: 'Verify & Sign In' }).click()
  await sidebar(page).getByRole('navigation').getByRole('button', { name: 'Admin', exact: true }).click()
  await page.getByRole('tab', { name: 'Email', exact: true }).click()
  await expect(page.locator('#email-center-title')).toBeVisible()
}

test('without a mail server the centre says so instead of showing zeros', async ({ page, health }) => {
  health.allow(/^http: 503 GET \/api\/admin\/mail-server/, 'Mailcow is not configured in the e2e build')
  health.allow(/503/, 'the browser logs the failed mail-server request')
  await openEmailCenter(page)
  await expect(page.getByText('The mail server is not configured').first()).toBeVisible()
  await expect(page.getByRole('button', { name: /try again/i }).first()).toBeVisible()
})

test('status strip shows real figures and flags the stopped service', async ({ page }) => {
  await mockMailServer(page)
  await openEmailCenter(page)
  const main = page.getByRole('main')
  await expect(main.getByText('Mailcow 2026-11')).toBeVisible()
  await expect(main.getByText('3/4').first()).toBeVisible()
  await expect(main.getByText('1 non-core stopped')).toBeVisible()
  await expect(main.getByText('63%').first()).toBeVisible()
  await page.screenshot({ path: 'test-results/admin-email-strip.png', fullPage: true })
})

test('mailboxes: search, suspend with confirmation, reset shows the password once', async ({ page }) => {
  const actions = await mockMailServer(page)
  await openEmailCenter(page)
  await page.getByRole('tab', { name: 'Mailboxes' }).click()

  await expect(page.getByText('info@shop.example')).toBeVisible()
  await expect(page.getByText('sales@other.example')).toBeVisible()

  await page.getByLabel('Search mailboxes').fill('shop')
  await expect(page.getByText('sales@other.example')).toHaveCount(0)

  const row = page.getByRole('row').filter({ hasText: 'info@shop.example' })
  await row.getByRole('button', { name: /suspend/i }).click()
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: /suspend/i }).click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0]).toEqual({ type: 'mailbox', action: 'suspend', address: 'info@shop.example' })

  await row.getByRole('button', { name: /reset/i }).click()
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: /reset/i }).click()
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue('Tmp7kQx9Rz2mWp4Hn8')
  await expect(page.getByRole('dialog')).toContainText(/won.t be shown again|will not be shown again/i)
  await page.screenshot({ path: 'test-results/admin-email-reset.png' })
  expect(actions[1]).toEqual({ type: 'mailbox', action: 'reset-password', address: 'info@shop.example' })
})

test('queue: retry all and delete selected', async ({ page }) => {
  const actions = await mockMailServer(page)
  await openEmailCenter(page)
  await page.getByRole('tab', { name: /^Queue/ }).click()
  await expect(page.getByText('someone@gmail.test (connection timed out)')).toBeVisible()

  await page.getByRole('button', { name: /retry all/i }).click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0]).toMatchObject({ type: 'queue', action: 'flush' })

  await page.getByRole('row').filter({ hasText: 'ABC123DEF4' }).getByRole('checkbox').check()
  await page.getByRole('button', { name: /^delete/i }).click()
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: /delete/i }).click()
  await expect.poll(() => actions.length).toBe(2)
  expect(actions[1]).toEqual({ type: 'queue', action: 'delete', ids: ['ABC123DEF4'] })
})

test('security, quarantine and logs tabs render their data', async ({ page }) => {
  const actions = await mockMailServer(page)
  await openEmailCenter(page)

  await page.getByRole('tab', { name: /^Security/ }).click()
  await expect(page.getByText('203.0.113.9').first()).toBeVisible()
  await page.getByRole('row').filter({ hasText: '203.0.113.9' }).getByRole('button', { name: /unban/i }).click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0]).toMatchObject({ type: 'unban', networks: ['203.0.113.9/32'] })

  await page.getByRole('tab', { name: /^Quarantine/ }).click()
  await expect(page.getByText('You won a prize')).toBeVisible()

  await page.getByRole('tab', { name: /^Logs/ }).click()
  await expect(page.getByText(/status=sent \(250 OK\)/)).toBeVisible()
})

test('mobile: the centre fits without page-wide horizontal scroll', async ({ page }) => {
  await mockMailServer(page)
  await openEmailCenter(page)
  await page.getByRole('tab', { name: 'Mailboxes' }).click()
  await expect(page.getByText('info@shop.example')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  await page.screenshot({ path: 'test-results/admin-email-mobile.png', fullPage: true })
})
