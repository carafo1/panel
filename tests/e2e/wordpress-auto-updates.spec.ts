/**
 * WordPress → Automatic updates on the seeded WordPress site: off by default,
 * turned on and saved, "Update now" backs up and updates (demo WordPress),
 * and the run history shows what changed. Turned off again at the end, so
 * the shared site is left as it was configured.
 */
import type { Page } from '@playwright/test'
import { test, expect, sidebar } from './support'
import { SITE } from './fixtures'

const siteTabs = (page: Page) => page.getByRole('tablist', { name: 'Website management' })

test.beforeEach(({ health }) => {
  health.allow(/^http: 503 GET \/api\/hosting\/[^/]+\/email\//, 'no mail server in the e2e environment')
  health.allow(/^toast: Email hosting is not configured/, 'covered by website.spec')
})

test('automatic updates: turn on, choose, update now, see the run', async ({ page, health }) => {
  await page.goto('/')
  await sidebar(page).getByRole('navigation').getByRole('button', { name: 'Hosting', exact: true }).click()
  await page.getByText(SITE.name).click()
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  await siteTabs(page).getByRole('tab', { name: 'WordPress', exact: true }).click()

  const card = page.locator('#wordpress-auto-updates')
  await card.scrollIntoViewIfNeeded()
  await expect(card.getByRole('heading', { name: /Automatic updates/ })).toBeVisible()
  await expect(card.getByText('Off', { exact: true })).toBeVisible()
  await expect(card.getByText('No runs yet.')).toBeVisible()
  await expect(card.getByText(/Major WordPress versions are never installed automatically/)).toBeVisible()

  // Choosing plugins one by one needs at least one.
  await card.getByRole('switch', { name: 'Update automatically' }).click()
  await card.getByRole('radio', { name: 'Only the plugins I choose' }).click()
  await expect(card.getByText('Choose at least one plugin.')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await card.getByRole('checkbox', { name: 'Akismet Anti-spam' }).click()
  await card.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Automatic updates are on.')).toBeVisible()
  await expect(card.getByText('On', { exact: true })).toBeVisible()

  await card.getByRole('button', { name: 'Update now' }).click()
  await page.getByRole('alertdialog', { name: 'Update now?' }).getByRole('button', { name: 'Back up and update' }).click()

  const runs = card.getByRole('list', { name: 'Automatic update runs' })
  await expect(runs.getByText('Updated', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(runs.getByText('Akismet Anti-spam 5.3.3 → 5.3.5')).toBeVisible()
  await expect(runs.getByText(/Started from the panel/)).toBeVisible()

  // Leave the shared site's setting as it was.
  await card.getByRole('switch', { name: 'Update automatically' }).click()
  await card.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Automatic updates are off.')).toBeVisible()
  health.expectClean('after automatic updates ran')
})
