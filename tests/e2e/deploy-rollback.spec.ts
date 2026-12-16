/**
 * Rollback of a Git-deployed website from the Deployments section: the
 * button on a replaced deployment, the dialog that says what happens, the new
 * rollback deployment that goes live, and auto-deploy paused with a note.
 * The server is simulated (VPS_DEMO_MODE), so the build is too.
 */
import type { Page } from '@playwright/test'
import { test, expect, sidebar, signIn, sectionTitle, SIGNED_OUT_ALLOW } from './support'
import { GIT_CUSTOMER } from './fixtures'

const short = (sha: string) => sha.slice(0, 7)
const nav = (page: Page) => sidebar(page).getByRole('navigation')

test.use({ storageState: { cookies: [], origins: [] } })
test.beforeEach(({ health }) => {
  for (const a of SIGNED_OUT_ALLOW) health.allow(a.pattern, a.reason)
})

test('roll back to a replaced deployment: dialog, progress, live, auto-deploy paused', async ({ page, health }) => {
  await signIn(page, GIT_CUSTOMER.email, GIT_CUSTOMER.password)
  await nav(page).getByRole('button', { name: 'Deployments', exact: true }).click()
  await expect(sectionTitle(page)).toHaveText('Deployments')

  const rows = page.getByRole('main').getByRole('row')
  const oldRow = rows.filter({ hasText: short(GIT_CUSTOMER.oldCommit) })
  await expect(oldRow.getByText('Replaced')).toBeVisible()

  // The live deployment offers no rollback: it is what runs now.
  await rows.filter({ hasText: short(GIT_CUSTOMER.liveCommit) }).click()
  await expect(page.getByRole('button', { name: 'Back to deployments' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rollback', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Back to deployments' }).click()

  await oldRow.click()
  await page.getByRole('button', { name: 'Rollback', exact: true }).click()
  const dialog = page.getByRole('alertdialog', { name: `Roll back ${GIT_CUSTOMER.projectName}?` })
  await expect(dialog).toContainText(`commit ${short(GIT_CUSTOMER.oldCommit)}`)
  await expect(dialog).toContainText('if the build fails nothing changes')
  await expect(dialog).toContainText('Auto-deploy is paused afterwards')
  await expect(dialog).toContainText('database and uploaded files are not rolled back')
  await dialog.getByRole('button', { name: `Roll back to ${short(GIT_CUSTOMER.oldCommit)}` }).click()

  // The new rollback deployment opens with the usual progress view.
  // exact: the build log also says "↩️ Rollback started by …" once it streams in.
  await expect(page.getByText('Rollback started', { exact: true })).toBeVisible()
  const meta = page.getByRole('main')
  await expect(meta.getByText('Deployment Metadata')).toBeVisible()
  await expect(meta.getByText('Rollback', { exact: true }).first()).toBeVisible()

  // Back in the list it goes live and replaces what was live.
  await page.getByRole('button', { name: 'Back to deployments' }).click()
  const rollbackRow = rows.filter({ hasText: 'Rollback' }).filter({ hasText: short(GIT_CUSTOMER.oldCommit) })
  await expect(rollbackRow.getByText('Live')).toBeVisible({ timeout: 30_000 })
  await expect(rows.filter({ hasText: short(GIT_CUSTOMER.liveCommit) }).getByText('Replaced')).toBeVisible({ timeout: 15_000 })

  // Auto-deploy is pinned with an explanation; the API says the same.
  const site = await page.evaluate(async (id) => (await fetch(`/api/hosting/${id}`)).json(), GIT_CUSTOMER.projectId)
  const project = site.project ?? site
  expect(project.autoDeploy).toBe(false)
  expect(project.rollbackPin.commit).toBe(GIT_CUSTOMER.oldCommit)
  expect(project.rollbackPin.note).toContain('Turn auto-deploy back on')
  health.expectClean('after the rollback')
})
