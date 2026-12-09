/**
 * Operator console: a super admin gets the console (not the customer
 * dashboard), the dashboard, the customer list and Customer 360 work against
 * the real API, and the place survives a reload.
 */
import { test, expect, signInOperator, consoleNav, SIGNED_OUT_ALLOW } from './support'
import { ADMIN, CUSTOMER } from './fixtures'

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
