/**
 * WordPress → Users on the seeded WordPress site: the only administrator can
 * have their name and email changed (the username cannot, and the dialog says
 * how to replace it), and removing them is refused. The name is changed back
 * at the end, so the shared site is left as it was.
 */
import type { Page } from '@playwright/test'
import { test, expect, sidebar } from './support'
import { SITE } from './fixtures'

const siteTabs = (page: Page) => page.getByRole('tablist', { name: 'Website management' })

test.beforeEach(({ health }) => {
  health.allow(/^http: 503 GET \/api\/hosting\/[^/]+\/email\//, 'no mail server in the e2e environment')
  health.allow(/^toast: Email hosting is not configured/, 'covered by website.spec')
})

test('the only administrator: edit name and email, cannot be removed', async ({ page, health }) => {
  await page.goto('/')
  await sidebar(page).getByRole('navigation').getByRole('button', { name: 'Hosting', exact: true }).click()
  await page.getByText(SITE.name).click()
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  await siteTabs(page).getByRole('tab', { name: 'WordPress', exact: true }).click()

  await page.getByRole('button', { name: 'Manage users' }).click()
  const actions = page.getByRole('button', { name: /^Actions for / }).first()
  await expect(actions).toBeVisible()
  const login = ((await actions.getAttribute('aria-label')) || '').replace('Actions for ', '')

  await actions.click()
  await expect(page.getByRole('menuitem', { name: 'Only administrator — cannot remove' })).toBeDisabled()
  await page.getByRole('menuitem', { name: 'Edit name & email' }).click()

  const dialog = page.getByRole('dialog', { name: `Edit ${login}` })
  await expect(dialog).toContainText('cannot be changed in WordPress')
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled() // nothing changed yet
  const name = dialog.getByLabel('Display name')
  const before = await name.inputValue()
  await name.fill('Shop Owner')
  await dialog.getByLabel('Email address').fill('owner-e2e@example.test')
  await save.click()
  await expect(page.getByText(`Details of ${login} saved.`).first()).toBeVisible()
  await expect(page.getByText('owner-e2e@example.test').first()).toBeVisible()

  // Put the name back for the other tests.
  await page.getByRole('button', { name: `Actions for ${login}` }).click()
  await page.getByRole('menuitem', { name: 'Edit name & email' }).click()
  await page.getByRole('dialog', { name: `Edit ${login}` }).getByLabel('Display name').fill(before || login)
  await page.getByRole('dialog', { name: `Edit ${login}` }).getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(`Details of ${login} saved.`).first()).toBeVisible()
  health.expectClean('after editing the administrator')
})
