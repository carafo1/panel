/**
 * Deployments, GitHub, Pipelines and Webhooks appear only for customers with
 * a website built from source, or with data in them (lib/developer-sections).
 * A deep link to a hidden section still opens it, with an explanation. The
 * dashboard of a WordPress-only customer talks about WordPress activity.
 */
import type { Page } from '@playwright/test'
import { test, expect, sidebar, signIn, sectionTitle, SIGNED_OUT_ALLOW } from './support'
import { OTHER_TENANT, SITE, WEBHOOK_CUSTOMER } from './fixtures'

const DEV = ['Deployments', 'GitHub', 'Pipelines', 'Webhooks']
const nav = (page: Page) => sidebar(page).getByRole('navigation')

test.describe('WordPress-only customer (seeded session)', () => {
  test('the menu and the command palette leave out the developer sections', async ({ page }) => {
    await page.goto('/')
    await expect(nav(page).getByRole('button', { name: 'Hosting', exact: true })).toBeVisible()
    for (const label of DEV) await expect(nav(page).getByRole('button', { name: label, exact: true })).toHaveCount(0)

    // The same event the top bar's search button sends.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('deployhub:open-command-palette')))
    const palette = page.getByRole('dialog')
    await expect(palette.getByText('Go to Hosting')).toBeVisible()
    for (const label of DEV) await expect(palette.getByText(`Go to ${label}`, { exact: true })).toHaveCount(0)
    await expect(palette.getByText('Deploy Project')).toHaveCount(0)
    await page.keyboard.press('Escape')
  })

  test('a deep link to a hidden section opens it with an explanation', async ({ page, health }) => {
    await page.goto('/?tab=pipelines')
    await expect(sectionTitle(page)).toHaveText('Pipelines')
    const note = page.getByTestId('hidden-section-note')
    await expect(note).toContainText('Pipelines is not in your menu')
    await page.waitForLoadState('networkidle')
    // Still not added to the menu by opening it.
    await expect(nav(page).getByRole('button', { name: 'Pipelines', exact: true })).toHaveCount(0)
    await note.getByRole('button', { name: 'Go to your websites' }).click()
    await expect(sectionTitle(page)).toHaveText('Hosting')
    health.expectClean('after the hidden-section deep link')
  })

  test('the dashboard shows WordPress activity instead of deployments', async ({ page, health }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: /Welcome back/ })).toBeVisible()
    await page.waitForLoadState('networkidle')
    const main = page.getByRole('main')
    await expect(main.getByRole('button', { name: /WordPress activity/ })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'WordPress Activity' })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'Deployment Activity' })).toHaveCount(0)
    await expect(main.getByRole('button', { name: /^Deployments/ })).toHaveCount(0)
    await expect(main.getByRole('button', { name: /View Deployments/ })).toHaveCount(0)
    await expect(main.getByRole('button', { name: /All deployments/ })).toHaveCount(0)

    // "Plugins & updates" opens the one WordPress site on its WordPress tab.
    await main.getByRole('button', { name: /Plugins & updates/ }).click()
    await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
    await expect(page.getByRole('tablist', { name: 'Website management' }).getByRole('tab', { name: 'WordPress', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/#wordpress$/)
    await page.waitForLoadState('networkidle')
    health.expectClean('on the WordPress-only dashboard')
  })
})

test.describe('other customers (signed in through the form)', () => {
  test.use({ storageState: { cookies: [], origins: [] } })
  test.beforeEach(({ health }) => {
    for (const a of SIGNED_OUT_ALLOW) health.allow(a.pattern, a.reason)
  })

  test('a customer with a website built from source sees all four, and deployments on the dashboard', async ({ page }) => {
    await signIn(page, OTHER_TENANT.email, OTHER_TENANT.password)
    await expect(sidebar(page).getByText(OTHER_TENANT.name)).toBeVisible()
    for (const label of DEV) await expect(nav(page).getByRole('button', { name: label, exact: true })).toBeVisible()
    await expect(page.getByRole('main').getByRole('heading', { name: 'Deployment Activity' })).toBeVisible()
    await expect(page.getByTestId('hidden-section-note')).toHaveCount(0)
    await nav(page).getByRole('button', { name: 'Pipelines', exact: true }).click()
    await expect(sectionTitle(page)).toHaveText('Pipelines')
    await expect(page.getByTestId('hidden-section-note')).toHaveCount(0)
  })

  test('a WordPress-only customer with a webhook keeps Webhooks, and only that', async ({ page }) => {
    await signIn(page, WEBHOOK_CUSTOMER.email, WEBHOOK_CUSTOMER.password)
    await expect(sidebar(page).getByText(WEBHOOK_CUSTOMER.name)).toBeVisible()
    await expect(nav(page).getByRole('button', { name: 'Webhooks', exact: true })).toBeVisible()
    for (const label of ['Deployments', 'GitHub', 'Pipelines']) {
      await expect(nav(page).getByRole('button', { name: label, exact: true })).toHaveCount(0)
    }
    await nav(page).getByRole('button', { name: 'Webhooks', exact: true }).click()
    await expect(page.getByText('Order sync')).toBeVisible()
    await expect(page.getByTestId('hidden-section-note')).toHaveCount(0)
  })
})
