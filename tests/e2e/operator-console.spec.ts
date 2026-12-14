/**
 * Operator console: a super admin gets the console (not the customer
 * dashboard), the dashboard, the customer list and Customer 360 work against
 * the real API, and the place survives a reload.
 */
import { test, expect, signInOperator, consoleNav, SIGNED_OUT_ALLOW } from './support'
import { ADMIN, CUSTOMER, PLAIN_ADMIN, SITE } from './fixtures'

test.use({ storageState: { cookies: [], origins: [] } })

test.beforeEach(({ health }) => {
  for (const a of SIGNED_OUT_ALLOW) health.allow(a.pattern, a.reason)
})

test('super admin gets the operator console, not their own customer pages', async ({ page }) => {
  await signInOperator(page, ADMIN)
  const aside = page.getByRole('complementary', { name: 'Operator console' })
  for (const label of ['Dashboard', 'Customers', 'Websites', 'Domains', 'Email', 'Billing', 'Infrastructure', 'Support', 'Content', 'Security & audit', 'Admin team', 'Settings']) {
    await expect(aside.getByRole('button', { name: label, exact: true })).toBeVisible()
  }
  // No customer-only sections.
  await expect(aside.getByRole('button', { name: 'Hosting', exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Needs attention' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Business' })).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-dashboard.png', fullPage: true })
})

test('customers list → Customer 360 → add a note; the URL keeps the place', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await consoleNav(page, 'Customers').click()
  await page.getByLabel('Search').fill(CUSTOMER.email)
  const row = page.getByRole('row').filter({ hasText: CUSTOMER.email })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: CUSTOMER.name }).click()

  await expect(page.getByRole('heading', { level: 1, name: CUSTOMER.name })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`tab=customers.*customer=${CUSTOMER.id}`))

  await page.getByRole('tab', { name: /^Notes/ }).click()
  await page.getByLabel('New internal note').fill('E2E: prefers email contact.')
  await page.getByRole('button', { name: 'Add note' }).click()
  await expect(page.getByText('E2E: prefers email contact.').first()).toBeVisible()
  await expect(page).toHaveURL(/ctab=notes/)

  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: CUSTOMER.name })).toBeVisible()
  await expect(page.getByRole('tab', { name: /^Notes/ })).toHaveAttribute('aria-selected', 'true')
  await page.screenshot({ path: 'test-results/operator-customer-360.png', fullPage: true })

  await page.getByRole('button', { name: 'All customers' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Customers' })).toBeVisible()
})

test('mobile: console fits 390 px with the bottom bar', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await page.setViewportSize({ width: 390, height: 844 })
  const bar = page.getByRole('navigation', { name: 'Console quick navigation' })
  await bar.getByRole('button', { name: 'Customers' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Customers' })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  await page.screenshot({ path: 'test-results/operator-mobile.png', fullPage: true })
})

test('websites: list → website page (deep link survives a reload) → owner', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await consoleNav(page, 'Websites').click()
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible()
  await page.getByLabel('Search').fill(SITE.name)
  const row = page.getByRole('row').filter({ hasText: SITE.name })
  await expect(row).toBeVisible()
  await expect(row.getByRole('button', { name: CUSTOMER.email })).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-websites.png', fullPage: true })

  await row.getByRole('button', { name: SITE.name }).click()
  await expect(page.getByRole('heading', { level: 1, name: SITE.name })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`tab=websites.*site=${SITE.id}`))
  await expect(page.getByRole('heading', { name: 'Container' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Website actions' })).toBeVisible()
  await page.getByRole('tab', { name: /^Domains & SSL/ }).click()
  await expect(page.getByText(SITE.customDomain).first()).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-website-detail.png', fullPage: true })

  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: SITE.name })).toBeVisible()

  // Every action asks for a reason before anything happens.
  await page.getByRole('button', { name: 'Website actions' }).click()
  await page.getByRole('menuitem', { name: 'Create backup' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByRole('button', { name: 'Create backup' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  await page.getByRole('tab', { name: 'Overview' }).click()
  await page.getByRole('button', { name: new RegExp(CUSTOMER.email) }).click()
  await expect(page.getByRole('heading', { level: 1, name: CUSTOMER.name })).toBeVisible()
})

test('domains: all domains list → domain page; Customer 360 links to it', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await consoleNav(page, 'Domains').click()
  await expect(page.getByRole('tab', { name: 'All domains' })).toHaveAttribute('aria-selected', 'true')
  await page.getByLabel('Search').fill(SITE.customDomain)
  const row = page.getByRole('row').filter({ hasText: SITE.customDomain })
  await expect(row).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-domains.png', fullPage: true })
  await row.getByRole('button', { name: SITE.customDomain }).click()
  await expect(page.getByRole('heading', { level: 1, name: SITE.customDomain })).toBeVisible()
  await expect(page).toHaveURL(/tab=domains.*domain=/)
  await expect(page.getByRole('heading', { name: 'Ownership verification' })).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-domain-detail.png', fullPage: true })

  // Customer 360 → Domains tab → the same page.
  await page.goto(`/?tab=customers&customer=${CUSTOMER.id}&ctab=domains`)
  await page.getByRole('button', { name: SITE.customDomain }).click()
  await expect(page.getByRole('heading', { level: 1, name: SITE.customDomain })).toBeVisible()
})

test('mobile: websites and domains lists fit 390 px as cards', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?tab=websites')
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible()
  await expect(page.getByRole('button', { name: new RegExp(SITE.name) }).first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: 'test-results/operator-websites-mobile.png', fullPage: true })
  await page.goto('/?tab=domains')
  await expect(page.getByRole('button', { name: new RegExp(SITE.customDomain) }).first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: 'test-results/operator-domains-mobile.png', fullPage: true })
})

test('security & audit: filter the audit log, open an entry, other tabs load', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await consoleNav(page, 'Security & audit').click()
  await expect(page.getByRole('heading', { level: 1, name: 'Security & audit' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Audit log' })).toHaveAttribute('aria-selected', 'true')

  // The operator's own two-factor sign-in is in the log.
  const listed = page.waitForResponse((r) => r.url().includes('/api/admin/audit?') && r.url().includes('action=user.login'))
  await page.getByLabel('Action', { exact: true }).selectOption('user.login')
  expect((await listed).status()).toBe(200)
  await page.getByLabel('Actor', { exact: true }).fill(ADMIN.email)
  const row = page.getByRole('row').filter({ hasText: ADMIN.email }).first()
  await expect(row).toBeVisible()
  await expect(row.getByRole('button', { name: /^user\.login/ })).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-audit-log.png', fullPage: true })

  await row.getByRole('button', { name: /^user\.login/ }).click()
  const detail = page.getByRole('dialog')
  await expect(detail.getByRole('heading', { name: /^user\.login/ })).toBeVisible()
  await expect(detail.getByText('Passwords, tokens and keys are never shown.')).toBeVisible()
  await page.keyboard.press('Escape')

  // A filter nothing matches shows the empty state, not an error.
  await page.getByLabel('Search details').fill('no-such-entry-e2e-zz')
  await expect(page.getByText('No entries match these filters')).toBeVisible()

  // The super admin can export; the link carries the filters.
  await expect(page.getByRole('link', { name: 'Export CSV' })).toHaveAttribute('href', /\/api\/admin\/audit\/export\?.*action=user\.login/)

  for (const [tab, check] of [
    ['Sign-ins', 'Failed sign-ins'],
    ['Operator sessions', ADMIN.email],
    ['Support access', 'Support access lasts at most one hour'],
    ['API keys', 'Keys have no scopes'],
  ] as const) {
    await page.getByRole('tab', { name: tab }).click()
    await expect(page.getByText(check).first()).toBeVisible()
  }
  await page.getByRole('tab', { name: 'Sign-ins' }).click()
  await page.screenshot({ path: 'test-results/operator-sign-ins.png', fullPage: true })
})

test('admin team: operators with role and 2FA; the invite dialog validates', async ({ page, health }) => {
  health.allow(/^http: 409 POST \/api\/admin\/team\/actions$/,'inviting an address that already has an account is refused')
  await signInOperator(page, ADMIN)
  await consoleNav(page, 'Admin team').click()
  await expect(page.getByRole('heading', { level: 1, name: 'Admin team' })).toBeVisible()
  const me = page.getByRole('row').filter({ hasText: ADMIN.email })
  await expect(me).toContainText('Super admin')
  await expect(me).toContainText('2FA on')
  await expect(me).toContainText('Use Settings')
  const plain = page.getByRole('row').filter({ hasText: PLAIN_ADMIN.email })
  await expect(plain).toContainText('Admin')
  await expect(plain.getByRole('button', { name: `Actions for ${PLAIN_ADMIN.email}` })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: CUSTOMER.email })).toHaveCount(0)
  await page.screenshot({ path: 'test-results/operator-team.png', fullPage: true })

  // The manage menu opens the reason dialog; cancelling changes nothing.
  await plain.getByRole('button', { name: `Actions for ${PLAIN_ADMIN.email}` }).click()
  await page.getByRole('menuitem', { name: 'Make super admin…' }).click()
  const reason = page.getByRole('alertdialog')
  await expect(reason.getByRole('button', { name: 'Make super admin' })).toBeDisabled()
  await reason.getByRole('button', { name: 'Cancel' }).click()
  await expect(plain).toContainText('Admin')

  await page.getByRole('button', { name: 'Invite operator' }).click()
  const dialog = page.getByRole('dialog', { name: 'Invite an operator' })
  await dialog.getByLabel('Email address').fill('not-an-email')
  await dialog.getByRole('button', { name: 'Send invitation' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('Enter a valid email address.')
  await dialog.getByLabel('Email address').fill(CUSTOMER.email)
  await dialog.getByRole('button', { name: 'Send invitation' }).click()
  await expect(dialog.getByRole('alert')).toContainText('already has an account')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})

test('settings → platform: identity, maintenance banner on and off, integrations', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await page.goto('/?tab=settings&sub=platform')
  await expect(page.getByRole('tab', { name: 'Platform' })).toHaveAttribute('aria-selected', 'true')
  for (const h of ['Maintenance mode', 'Platform identity', 'Integrations', 'Feature flags', 'Set by the environment']) {
    await expect(page.getByText(h, { exact: true }).first()).toBeVisible()
  }
  await expect(page.getByLabel('Billing email (on invoices)')).toHaveAttribute('placeholder', 'Default: billing@apsamo.test')
  await expect(page.getByText('Domain registrar (Dynadot)')).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-platform-settings.png', fullPage: true })

  // Banner only (no blocking), then off again.
  await page.getByLabel(/^Maintenance mode/).check()
  await page.getByLabel('Message for customers').fill('E2E maintenance window')
  await page.getByRole('button', { name: 'Save maintenance settings' }).click()
  const ask = page.getByRole('alertdialog')
  await ask.getByRole('textbox').fill('E2E check of the banner')
  await ask.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Maintenance mode is on.').first()).toBeVisible()
  await page.reload()
  await expect(page.getByRole('status').filter({ hasText: 'E2E maintenance window' })).toBeVisible()

  await page.getByLabel(/^Maintenance mode/).uncheck()
  await page.getByRole('button', { name: 'Save maintenance settings' }).click()
  await page.getByRole('alertdialog').getByRole('textbox').fill('E2E done')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Maintenance mode is off.').first()).toBeVisible()
})

test('mobile: security, team and platform settings fit 390 px', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [url, heading] of [
    ['/?tab=security', 'Security & audit'],
    ['/?tab=team', 'Admin team'],
  ] as const) {
    await page.goto(url)
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
    await expect(page.getByRole('status', { name: /^Loading/ })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  }
  await page.screenshot({ path: 'test-results/operator-team-mobile.png', fullPage: true })
  await page.goto('/?tab=security')
  await expect(page.getByText(ADMIN.email).first()).toBeVisible()
  await page.screenshot({ path: 'test-results/operator-audit-mobile.png', fullPage: true })
  await page.goto('/?tab=settings&sub=platform')
  await expect(page.getByText('Integrations', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: 'test-results/operator-platform-mobile.png', fullPage: true })
})

test('infrastructure → backups shows the Bunny off-site state of every archive', async ({ page }) => {
  await signInOperator(page, ADMIN)
  await page.goto('/?tab=infrastructure&sub=backups')
  const bunny = page.getByTestId('bunny-offsite')
  await expect(bunny).toBeVisible()
  await expect(bunny.getByText('Bunny Storage', { exact: true })).toBeVisible()
  // e2e runs without Bunny credentials: the page says so instead of pretending.
  await expect(bunny.getByText('Not configured: every backup exists only on this server.')).toBeVisible()
  for (const h of ['System backups', 'Mail backups', 'Website backups (newest 50)']) {
    await expect(bunny.getByRole('heading', { name: h })).toBeVisible()
  }
  await page.screenshot({ path: 'test-results/operator-backups-bunny.png', fullPage: true })
})
