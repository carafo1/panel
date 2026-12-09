/**
 * Operator console: a super admin gets the console (not the customer
 * dashboard), the dashboard, the customer list and Customer 360 work against
 * the real API, and the place survives a reload.
 */
import { test, expect, signInOperator, consoleNav, SIGNED_OUT_ALLOW } from './support'
import { ADMIN, CUSTOMER, SITE } from './fixtures'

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
