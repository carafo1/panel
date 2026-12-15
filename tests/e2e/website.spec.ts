/**
 * The website page: every management area (tab) loads without errors, the WordPress lists are filled,
 * the domain is listed once, and the file manager uploads.
 */
import type { Page } from '@playwright/test'
import { test, expect, sidebar, type Health } from './support'
import { SITE } from './fixtures'

/**
 * The e2e panel has no mail server (MAILCOW_* blank), so the mail endpoints
 * answer 503 "Email hosting is not configured" — the honest API answer.
 * How the PAGE shows that is still checked: no error toast is allowed in the
 * all-sections test below.
 */
function allowNoMailServer(health: Health) {
  health.allow(
    /^http: 503 GET \/api\/hosting\/[^/]+\/email\//,
    'no mail server in the e2e environment; the API reports 503 honestly'
  )
}

/** For tests about one other section: the email section's toast is covered by the all-sections test. */
function allowMailToast(health: Health) {
  health.allow(/^toast: Email hosting is not configured/, 'asserted by the all-sections test, not this one')
}

/**
 * Every management area (tab) and, inside it, the section ids it renders
 * (src/components/hosting/site/site-view.tsx). Advanced tools are tabs of
 * their own inside the Advanced area.
 */
const AREAS: Array<{ tab: string; sections: string[]; advanced?: string[] }> = [
  { tab: 'Overview', sections: [] },
  { tab: 'WordPress', sections: ['wordpress'] },
  { tab: 'Files', sections: ['files', 'sftp'] },
  { tab: 'Domains & SSL', sections: ['domains', 'ssl', 'redirects'] }, // CDN is hidden while it is off
  { tab: 'Email', sections: ['email'] },
  { tab: 'Databases', sections: ['databases'] },
  { tab: 'Backups', sections: ['backups', 'staging', 'import'] },
  {
    tab: 'Advanced',
    sections: [],
    // A WordPress site is installed, not deployed: no Deployments tool (lib/site-type).
    // WordPress without environment variables: no Environment tool.
    // A WordPress site has PHP settings (lib/php-settings phpSiteKind).
    advanced: ['Status & logs', 'Terminal', 'Cron jobs', 'Resource usage', 'IP blocker', 'PHP', 'Settings'],
  },
]

async function openWebsite(page: Page, hash = '') {
  await page.goto('/' + hash)
  await sidebar(page).getByRole('navigation').getByRole('button', { name: 'Hosting', exact: true }).click()
  await page.getByText(SITE.name).click()
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  await page.waitForLoadState('networkidle')
}

const siteTabs = (page: Page) => page.getByRole('tablist', { name: 'Website management' })

/** Open an area tab and wait until its sections have mounted and loaded. */
async function openArea(page: Page, tab: string) {
  await siteTabs(page).getByRole('tab', { name: tab, exact: true }).click()
  await expect(siteTabs(page).getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.waitForLoadState('networkidle')
  return page.getByRole('tabpanel', { name: tab, exact: true })
}

/** A (possibly lazily mounted) section inside the open area. */
async function reveal(page: Page, id: string) {
  const section = page.locator(`#${id}`)
  await section.scrollIntoViewIfNeeded()
  await expect(section).not.toHaveAttribute('aria-busy', 'true')
  await page.waitForLoadState('networkidle')
  return section
}

test.beforeEach(({ health }) => allowNoMailServer(health))

test('every management area on the website page loads without errors', async ({ page, health }) => {
  await openWebsite(page)
  health.expectClean('when the website page opened')

  for (const area of AREAS) {
    await test.step(area.tab, async () => {
      const panel = await openArea(page, area.tab)
      await expect(panel).not.toBeEmpty()
      for (const id of area.sections) {
        const section = await reveal(page, id)
        await expect(section).not.toBeEmpty()
      }
      for (const tool of area.advanced ?? []) {
        // Tool tabs are named by label then description; match the label at the start.
        await panel.getByRole('tab', { name: new RegExp('^' + tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click()
        await page.waitForLoadState('networkidle')
      }
      await expect(page.getByText('Something went wrong')).toHaveCount(0)
      health.expectClean(`after the ${area.tab} area loaded`)
    })
  }

  expect(health.errorToasts(), 'error toasts while opening the website areas').toEqual([])
})

test('old section links open the area that holds them', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  await openArea(page, 'Files')
  await expect(page).toHaveURL(/#files$/)
  await page.evaluate(() => (window.location.hash = '#cron'))
  await expect(siteTabs(page).getByRole('tab', { name: 'Advanced', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator("#cron")).toBeVisible()
})

test('the WordPress section lists plugins and themes', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  await openArea(page, 'WordPress')
  const wp = await reveal(page, 'wordpress')
  await expect(wp.getByText('Plugins (3)')).toBeVisible()
  await expect(wp.getByText('Akismet Anti-spam')).toBeVisible()
  await wp.getByText('Themes (2)').click()
  await expect(wp.getByText('Twenty Twenty-Four')).toBeVisible()
})

test('the WordPress users section adds, changes and removes a user', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  await openArea(page, 'WordPress')
  const wp = await reveal(page, 'wordpress')
  const notice = (text: string | RegExp) => page.getByRole('region', { name: /Notifications/ }).getByText(text)

  // Loaded on demand, not with the WordPress overview.
  await wp.getByRole('button', { name: 'Manage users' }).click()
  const list = wp.getByRole('list', { name: 'WordPress users' })
  const userRow = (login: string) => list.getByRole('listitem').filter({ hasText: login })
  await expect(userRow('erin')).toHaveCount(1)
  await expect(userRow('erin').getByText('Administrator')).toBeVisible()

  // The only administrator cannot be removed.
  await wp.getByRole('button', { name: 'Actions for erin' }).click()
  await expect(page.getByRole('menuitem', { name: /Only administrator/ })).toBeDisabled()
  await page.keyboard.press('Escape')

  // One-click sign-in: the demo server makes the link but does not open it.
  await userRow('erin').getByRole('button', { name: 'Sign in to wp-admin as erin' }).click()
  await expect(notice(/single-use sign-in link for erin/)).toBeVisible()

  // Add a user with a generated password, shown once.
  await wp.getByRole('button', { name: 'Add user' }).click()
  const add = page.getByRole('dialog', { name: 'Add a WordPress user' })
  await add.getByLabel('Username', { exact: true }).fill('e2e-writer')
  await add.getByLabel('Email', { exact: true }).fill('writer@example.com')
  await add.getByRole('combobox', { name: 'Role' }).click()
  await page.getByRole('option', { name: 'Editor' }).click()
  await add.getByRole('button', { name: 'Add user' }).click()
  const shown = page.getByRole('dialog', { name: 'Password for e2e-writer' })
  await expect(shown.getByRole('textbox', { name: 'Generated password' })).toHaveValue(/^[A-Za-z0-9_-]{24}$/)
  await shown.getByRole('button', { name: 'Done' }).click()
  await expect(userRow('e2e-writer').getByText('Editor')).toBeVisible()

  // Change the role.
  await wp.getByRole('button', { name: 'Actions for e2e-writer' }).click()
  await page.getByRole('menuitem', { name: 'Change role' }).click()
  const roleDialog = page.getByRole('dialog', { name: 'Change role of e2e-writer' })
  await roleDialog.getByRole('combobox', { name: 'Role' }).click()
  await page.getByRole('option', { name: 'Author' }).click()
  await roleDialog.getByRole('button', { name: 'Change role' }).click()
  await expect(notice('e2e-writer is now author. (demo)')).toBeVisible()
  await expect(userRow('e2e-writer').getByText('Author')).toBeVisible()

  // Remove, giving the content to the administrator.
  await wp.getByRole('button', { name: 'Actions for e2e-writer' }).click()
  await page.getByRole('menuitem', { name: 'Remove user' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Remove e2e-writer?' })
  await expect(confirm.getByRole('combobox', { name: 'Give their content to' })).toContainText('erin')
  await confirm.getByRole('button', { name: 'Remove user' }).click()
  await expect(notice(/e2e-writer removed/)).toBeVisible()
  await expect(userRow('e2e-writer')).toHaveCount(0)
})

test('a domain stored as both primary and domain row is listed once', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  await openArea(page, 'Domains & SSL')
  const domains = await reveal(page, 'domains')
  // The domains are a list (one item per domain, stacked on phones), not a table.
  await expect(
    domains.getByRole('list', { name: 'Domains for this website' }).getByRole('listitem').filter({ hasText: SITE.customDomain })
  ).toHaveCount(1)
})

test('the file manager uploads a small file and one over 10 MB', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  await openArea(page, 'Files')
  const files = await reveal(page, 'files')

  const upload = async (name: string, buffer: Buffer, mimeType: string) => {
    const chooser = page.waitForEvent('filechooser')
    await files.getByRole('button', { name: 'Upload', exact: true }).click()
    await (await chooser).setFiles({ name, mimeType, buffer })
    // The success toast (the file manager also announces it to screen readers).
    await expect(
      page.getByRole('region', { name: /Notifications/ }).getByText(`Uploaded ${name}`)
    ).toBeVisible({ timeout: 30_000 })
  }

  await upload('hello-e2e.txt', Buffer.from('hello from the e2e suite\n'), 'text/plain')
  // Uploads over 10 MB once died in the request proxy (silent 10 MB cap).
  await upload('big-e2e.bin', Buffer.alloc(11 * 1024 * 1024, 7), 'application/octet-stream')
})

// ─── File manager: server-side actions (demo-mode file tree) ─────────────

/** The file manager, opened in the website folder (site/). */
async function openFiles(page: Page) {
  await openWebsite(page)
  await openArea(page, 'Files')
  const files = await reveal(page, 'files')
  await expect(files.getByRole('navigation', { name: 'Folder path' }).getByText('Website root')).toBeVisible()
  return files
}

type Section = Awaited<ReturnType<typeof reveal>>

const actions = (files: Section, name: string) => files.getByRole('button', { name: `Actions for ${name}`, exact: true })
// `has` is evaluated inside each row, so it must not start from #files again.
const row = (files: Section, name: string) =>
  files.getByRole('row').filter({ has: files.page().getByRole('button', { name: `Actions for ${name}`, exact: true }) })
const toast = (page: Page, text: string | RegExp) => page.getByRole('region', { name: /Notifications/ }).getByText(text)

async function openFolder(page: Page, files: Section, name: string) {
  await actions(files, name).click()
  await page.getByRole('menuitem', { name: 'Open', exact: true }).click()
  await expect(files.getByRole('navigation', { name: 'Folder path' }).getByRole('button', { name, exact: true })).toBeVisible()
}

test('the permissions dialog changes a mode and returns focus to the row menu', async ({ page, health }) => {
  allowMailToast(health)
  const files = await openFiles(page)
  const menu = actions(files, 'readme.html')

  await menu.click()
  await page.getByRole('menuitem', { name: 'Permissions…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Change permissions' })
  const mode = dialog.getByRole('textbox', { name: 'Mode' })
  await expect(mode).toHaveValue('644')

  // The checkbox grid and the octal field stay in sync.
  await dialog.getByRole('checkbox', { name: 'Group: write (mode)' }).check()
  await expect(mode).toHaveValue('664')
  // setuid is refused before anything is sent.
  await mode.fill('4755')
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Setuid')
  await mode.fill('600')
  await dialog.getByRole('button', { name: 'Apply' }).click()

  await expect(toast(page, 'Permissions set to 600')).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect(menu).toBeFocused()
  await expect(row(files, 'readme.html')).toContainText('rw-------')
})

test('compress a folder to .zip and extract it back into a new folder', async ({ page, health }) => {
  allowMailToast(health)
  const files = await openFiles(page)
  const stamp = Date.now().toString(36)
  const zip = `themes-${stamp}.zip`

  await openFolder(page, files, 'wp-content')
  await actions(files, 'themes').click()
  await page.getByRole('menuitem', { name: 'Compress to .zip…' }).click()
  const compress = page.getByRole('dialog', { name: 'Compress to .zip' })
  await expect(compress.getByLabel('Archive name')).toHaveValue('themes.zip')
  await compress.getByLabel('Archive name').fill(zip)
  await compress.getByRole('button', { name: 'Compress' }).click()
  await expect(toast(page, `Created ${zip}`)).toBeVisible()
  await expect(row(files, zip)).toBeVisible()

  await actions(files, zip).click()
  await page.getByRole('menuitem', { name: 'Extract…' }).click()
  const extract = page.getByRole('dialog', { name: `Extract ${zip}` })
  await extract.getByRole('checkbox', { name: 'Put the files in a new folder' }).check()
  await expect(extract.getByLabel('Folder name')).toHaveValue(`themes-${stamp}`)
  await extract.getByLabel('Folder name').fill(`restored-${stamp}`)
  await extract.getByRole('button', { name: 'Extract', exact: true }).click()
  await expect(toast(page, `Extracted 1 file into site/wp-content/restored-${stamp}/`)).toBeVisible()

  // The archive held themes/twentytwentyfour/style.css.
  await openFolder(page, files, `restored-${stamp}`)
  await openFolder(page, files, 'themes')
  await openFolder(page, files, 'twentytwentyfour')
  await expect(row(files, 'style.css')).toBeVisible()
})

test('copy a file with the folder picker, and preview an image', async ({ page, health }) => {
  allowMailToast(health)
  const files = await openFiles(page)

  await actions(files, 'license.txt').click()
  await page.getByRole('menuitem', { name: 'Copy to…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Copy license.txt' })
  await expect(dialog.getByRole('button', { name: 'Already in this folder' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'wp-admin', exact: true }).click()
  await expect(dialog.getByText('/site/wp-admin', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy here' }).click()
  await expect(toast(page, 'Copied 1 item to site/wp-admin/')).toBeVisible()
  await expect(dialog).toBeHidden()
  await openFolder(page, files, 'wp-admin')
  await expect(row(files, 'license.txt')).toBeVisible()

  await files.getByRole('navigation', { name: 'Folder path' }).getByRole('button', { name: 'site', exact: true }).click()
  for (const dir of ['wp-content', 'uploads', '2026', '11']) await openFolder(page, files, dir)
  await files.getByRole('button', { name: 'garden-logo.png', exact: true }).click()
  const preview = page.getByRole('dialog', { name: 'garden-logo.png' })
  const img = preview.getByRole('img', { name: 'Preview of garden-logo.png' })
  await expect(img).toBeVisible()
  expect(await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const res = await page.request.get(`/api/hosting/${SITE.id}/files/site/wp-content/uploads/2026/11/garden-logo.png?action=preview`)
  expect(res.headers()['content-type']).toBe('image/png')
  expect(res.headers()['content-security-policy']).toContain('sandbox')
})

test('a deep link opens the website on its area, and a reload keeps it there', async ({ page, health }) => {
  allowMailToast(health)
  await page.goto(`/?tab=hosting&project=${SITE.id}#files`)
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  await expect(siteTabs(page).getByRole('tab', { name: 'Files', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(new RegExp(`\\?tab=hosting&project=${SITE.id}#files$`))

  await openArea(page, 'Domains & SSL')
  await expect(page).toHaveURL(new RegExp(`project=${SITE.id}#domains$`))
  await page.reload()
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  await expect(siteTabs(page).getByRole('tab', { name: 'Domains & SSL', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(new RegExp(`project=${SITE.id}#domains$`))

  // Closing the website takes it out of the address bar.
  await page.getByRole('button', { name: 'All websites' }).click()
  await expect(page.getByText(SITE.name).first()).toBeVisible()
  await expect(page).not.toHaveURL(/project=|#/)
})

test('the new website flow requires a real domain and offers no free platform address', async ({ page }) => {
  await page.goto('/')
  await sidebar(page).getByRole('navigation').getByRole('button', { name: 'Hosting', exact: true }).click()
  await page.getByRole('button', { name: 'New website', exact: true }).click()
  await page.getByText('Start a new WordPress site').click()

  // Only real domains: one in the account or one owned elsewhere.
  await expect(page.getByRole('radio', { name: /A domain in my account/ })).toHaveCount(1)
  await expect(page.getByRole('radio', { name: /A domain I own elsewhere/ })).toHaveCount(1)
  await expect(page.getByText('Free address')).toHaveCount(0)
  await expect(page.getByText(/\.apsamo\.(com|test)/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Buy or transfer one in Domains' })).toBeVisible()

  // Continuing without a domain shows the error inline, like the rest of the flow.
  await page.getByLabel('Website name').fill('Domainless Bakery')
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText('Choose a domain for this website — buy one or connect a domain you own.')).toBeVisible()

  // Picking a domain owned elsewhere clears that error.
  await page.getByRole('radio', { name: /A domain I own elsewhere/ }).check({ force: true })
  await page.locator('#nw-external').fill('domainless-bakery.example.org')
  await expect(page.getByText('Choose a domain for this website — buy one or connect a domain you own.')).toHaveCount(0)
})

test('the website header shows only the real domain, never a platform address', async ({ page }) => {
  await openWebsite(page)
  const header = page.locator('header').filter({ has: page.getByRole('heading', { name: SITE.name }) })
  await expect(header.getByRole('link', { name: new RegExp(SITE.customDomain.replace(/\./g, '\.')) })).toBeVisible()
  await expect(header.getByText(SITE.subdomain)).toHaveCount(0)
  await expect(page.getByText(SITE.subdomain)).toHaveCount(0)
})

test('WordPress terminal explains what it is for, with example commands', async ({ page, health }) => {
  allowMailToast(health)
  await page.goto(`/?tab=hosting&project=${SITE.id}#terminal`)
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  const hint = page.getByTestId('wordpress-terminal-hint')
  await expect(hint).toContainText('WordPress folder')
  await expect(hint.getByRole('listitem')).toHaveCount(4)
  await expect(hint).toContainText('ls wp-content/plugins')

  // During a session the examples fill the command line (never run on their own).
  await page.getByRole('button', { name: 'Start session' }).click()
  const examples = page.getByRole('group', { name: 'Example commands' })
  await examples.getByRole('button', { name: 'php -v' }).click()
  await expect(page.getByRole('textbox', { name: 'Command' })).toHaveValue('php -v')
  health.expectClean('in the WordPress terminal')
})

test('WordPress cron jobs: the empty state explains WP-Cron and adds the 15-minute job in one click', async ({ page, health }) => {
  allowMailToast(health)
  await page.goto(`/?tab=hosting&project=${SITE.id}#cron`)
  await expect(page.getByRole('heading', { name: SITE.name })).toBeVisible()
  const empty = page.getByTestId('wordpress-cron-empty')
  await expect(empty).toContainText('WordPress has its own scheduler')

  await empty.getByRole('button', { name: 'Run WordPress tasks every 15 minutes' }).click()
  const cron = page.locator('#cron')
  const row = cron.getByRole('row').filter({ hasText: '*/15 * * * *' })
  await expect(row).toContainText('Run due WordPress tasks')

  // The job was created through the real cron API.
  const jobs = (await (await page.request.get(`/api/hosting/${SITE.id}/cron`)).json()).jobs as Array<{ id: string; command: string }>
  const job = jobs.find((j) => j.command.includes('wp-cron.php'))
  expect(job, 'the WordPress job').toBeTruthy()

  // Leave the shared site as it was.
  await row.getByRole('button', { name: /^Delete job/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(empty).toBeVisible()
  health.expectClean('after adding and removing the WordPress cron job')
})

test('PHP settings: a version change asks first, saves, and offers Apply settings and the way back', async ({ page, health }) => {
  allowMailToast(health)
  await openWebsite(page)
  // WordPress owners find PHP from the WordPress area too.
  await openArea(page, 'WordPress')
  await page.getByRole('button', { name: 'Open PHP settings' }).click()
  await expect(page).toHaveURL(/#php$/)
  const card = await reveal(page, 'php-settings')
  await expect(card.locator('[data-slot="badge"]')).toHaveText('PHP 8.2')

  // Out of the plan: refused before anything is sent.
  const memory = card.getByRole('textbox', { name: 'Memory per request' })
  await memory.fill('99999')
  await expect(card.getByText(/Between 64 and \d+ on this plan/)).toBeVisible()
  await expect(card.getByRole('button', { name: 'Save PHP settings' })).toBeDisabled()
  await memory.fill('384')

  await card.getByRole('combobox', { name: 'PHP version' }).click()
  await page.getByRole('option', { name: 'PHP 8.3' }).click()
  await expect(card.getByText(/support PHP 8\.3, and take a backup first/)).toBeVisible()
  await card.getByRole('button', { name: 'Save PHP settings' }).click()
  const ask = page.getByRole('alertdialog', { name: 'Switch to PHP 8.3?' })
  await ask.getByRole('button', { name: 'Save PHP 8.3' }).click()
  await expect(toast(page, 'PHP settings saved')).toBeVisible()

  await expect(card.getByText('Saved, not applied yet.')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Apply settings now' })).toBeVisible()
  await expect(card.locator('[data-slot="badge"]')).toHaveText('PHP 8.3')

  // The way back: the previous version is one click away.
  await card.getByRole('button', { name: 'Switch back to PHP 8.2' }).click()
  await card.getByRole('button', { name: 'Save PHP settings' }).click()
  await page.getByRole('alertdialog', { name: 'Switch to PHP 8.2?' }).getByRole('button', { name: 'Save PHP 8.2' }).click()
  await expect(card.locator('[data-slot="badge"]')).toHaveText('PHP 8.2')
  health.expectClean('after saving PHP settings')
})

test('a folder is password-protected and unprotected; the PHP error log searches', async ({ page, health }) => {
  allowMailToast(health)
  health.allow(/^http: 409 POST \/api\/hosting\/[^/]+\/php\/protected-folders$/, 'wp-admin asks for a confirmation first (409 CONFIRM_REQUIRED), asserted below')
  await openWebsite(page, '#protected-folders')
  const folders = await reveal(page, 'protected-folders')
  await expect(folders.getByText('No folders are password-protected')).toBeVisible()

  await folders.getByRole('button', { name: 'Protect a folder' }).click()
  const dialog = page.getByRole('dialog', { name: 'Protect a folder' })
  await dialog.getByRole('textbox', { name: 'Folder' }).fill('../etc')
  await expect(dialog.getByText(/must be inside your website/)).toBeVisible()
  await dialog.getByRole('textbox', { name: 'Folder' }).fill('wp-admin')
  await dialog.getByRole('textbox', { name: 'Username' }).fill('e2e-client')
  await dialog.getByRole('button', { name: 'Generate' }).click()
  await dialog.getByRole('button', { name: 'Protect folder' }).click()
  // wp-admin asks for a confirmation first (admin-ajax.php stays open).
  await expect(dialog.getByRole('alert')).toContainText('admin-ajax.php')
  await dialog.getByRole('checkbox', { name: 'I understand, protect it anyway' }).check()
  await dialog.getByRole('button', { name: 'Protect folder' }).click()
  await expect(toast(page, 'Folder protected')).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect(folders.getByText('/wp-admin', { exact: true })).toBeVisible()

  await folders.getByRole('button', { name: 'Remove e2e-client from /wp-admin' }).click()
  await page.getByRole('alertdialog', { name: 'Remove the password from /wp-admin?' }).getByRole('button', { name: 'Remove password' }).click()
  await expect(toast(page, 'Password removed')).toBeVisible()
  await expect(folders.getByText('No folders are password-protected')).toBeVisible()

  const log = await reveal(page, 'php-error-log')
  await expect(log.getByRole('log', { name: 'PHP error log lines' })).toContainText('PHP Fatal error')
  await log.getByRole('textbox', { name: 'Search the log' }).fill('Deprecated')
  await log.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(log.getByRole('log', { name: 'PHP error log lines' })).not.toContainText('PHP Fatal error')
  await expect(log.locator('mark').first()).toHaveText(/Deprecated/i)
  await expect(log.getByRole('link', { name: 'Download' })).toHaveAttribute('href', /download=1&q=Deprecated/)
  health.expectClean('after using protected folders and the error log')
})
