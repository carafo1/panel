/**
 * Developer sections (Deployments, GitHub, Pipelines, Webhooks) appear only
 * for customers with a website built from source, or with data in them; the
 * WordPress wording of the Advanced tools; and the customer label for where a
 * site is hosted.
 */
import { describe, it, expect } from 'bun:test'
import {
  DEVELOPER_SECTIONS,
  hasPipelineSites,
  isDeveloperSection,
  showsDeveloperSection,
  visibleNavItems,
  type DeveloperToolsSummary,
} from '../../src/lib/developer-sections'
import { hostingLocationLabel, DEFAULT_HOSTING_LOCATION } from '../../src/lib/hosting-location'
import {
  WORDPRESS_CRON_TEMPLATE,
  WORDPRESS_TERMINAL_EXAMPLES,
  isWordPressCronTemplate,
} from '../../src/lib/wordpress-tools'
import { validateCronCommand, validateCronDescription, validateCronScheduleInput } from '../../src/lib/vps/cron'
import {
  advancedSectionsFor,
  defaultAdvanced,
  resolveHash,
  showsEnvironment,
} from '../../src/components/hosting/site/site-areas'

const none: DeveloperToolsSummary = { pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 0, analyticsEvents: 0 }
const NAV = ['overview', 'hosting', 'deployments', 'github', 'pipelines', 'billing', 'webhooks', 'settings'].map((id) => ({ id }))
const ids = (s: DeveloperToolsSummary | null | undefined) => visibleNavItems(NAV, s).map((i) => i.id)

describe('developer sections in the menu', () => {
  it('a WordPress-only customer with no developer data sees none of them', () => {
    for (const section of DEVELOPER_SECTIONS) expect(showsDeveloperSection(section, none)).toBe(false)
    expect(ids(none)).toEqual(['overview', 'hosting', 'billing', 'settings'])
    expect(hasPipelineSites(none)).toBe(false)
  })

  it('one website that uses the deploy pipeline shows all four (a mixed customer)', () => {
    const mixed = { ...none, pipelineSites: 1 }
    for (const section of DEVELOPER_SECTIONS.filter((s) => s !== 'analytics')) expect(showsDeveloperSection(section, mixed)).toBe(true)
    expect(ids(mixed)).toEqual(NAV.map((n) => n.id))
    expect(hasPipelineSites(mixed)).toBe(true)
  })

  it('existing data keeps its own section visible, and only that one', () => {
    expect(ids({ ...none, pipelines: 2 })).toEqual(['overview', 'hosting', 'pipelines', 'billing', 'settings'])
    expect(ids({ ...none, githubConnections: 1 })).toEqual(['overview', 'hosting', 'github', 'billing', 'settings'])
    expect(ids({ ...none, webhooks: 1 })).toEqual(['overview', 'hosting', 'billing', 'webhooks', 'settings'])
    // Deploy history belongs to pipeline websites only.
    expect(showsDeveloperSection('deployments', { ...none, pipelines: 3, githubConnections: 1, webhooks: 1 })).toBe(false)
  })

  it('an unknown summary (older API, not loaded) hides nothing', () => {
    expect(ids(undefined)).toEqual(NAV.map((n) => n.id))
    expect(ids(null)).toEqual(NAV.map((n) => n.id))
    expect(hasPipelineSites(null)).toBe(true)
  })

  it('knows which tabs are developer sections', () => {
    expect(isDeveloperSection('pipelines')).toBe(true)
    expect(isDeveloperSection('hosting')).toBe(false)
    expect(isDeveloperSection(null)).toBe(false)
  })
})

describe('where a site is hosted, in customer words', () => {
  it('names a known region and never an internal server name', () => {
    expect(hostingLocationLabel({ region: 'eu-central' })).toBe('Europe (Central)')
    expect(hostingLocationLabel({ region: 'EU-West ' })).toBe('Europe (West)')
    for (const internal of ['local', 'localhost', '127.0.0.1', 'netcup-2', '', null]) {
      expect(hostingLocationLabel({ region: internal })).toBe(DEFAULT_HOSTING_LOCATION)
    }
    expect(hostingLocationLabel(null)).toBe('Apsamo cloud')
  })
})

describe('WordPress Advanced tools', () => {
  it('hides Environment for WordPress unless the site already has variables', () => {
    const wp = (o: { hasEnvVars?: boolean; current?: 'environment' } = {}) =>
      advancedSectionsFor(false, { wordpress: true, ...o }).map((s) => s.id)
    expect(wp()).not.toContain('environment')
    expect(wp({ hasEnvVars: true })).toContain('environment')
    // Opened by a deep link: shown so the page has a tab for it.
    expect(wp({ current: 'environment' })).toContain('environment')
    expect(showsEnvironment({ wordpress: true })).toBe(false)
    // Other sites keep it, and so does a call without options.
    expect(advancedSectionsFor(true, { wordpress: false }).map((s) => s.id)).toContain('environment')
    expect(advancedSectionsFor(false).map((s) => s.id)).toContain('environment')
  })

  it('opens Status & logs first on a WordPress site without variables', () => {
    expect(defaultAdvanced(false, { wordpress: true })).toBe('container')
    expect(defaultAdvanced(false, { wordpress: true, hasEnvVars: true })).toBe('environment')
    expect(defaultAdvanced(true, { wordpress: true })).toBe('deployments')
    expect(resolveHash('', 'wordpress', false, { wordpress: true }).advanced).toBe('container')
    // #environment still opens the tool (with its WordPress note).
    expect(resolveHash('#environment', 'wordpress', false, { wordpress: true })).toEqual({
      area: 'advanced',
      advanced: 'environment',
      section: null,
    })
  })

  it('describes Terminal and Cron jobs in WordPress words', () => {
    const wp = advancedSectionsFor(false, { wordpress: true })
    expect(wp.find((s) => s.id === 'terminal')?.description).toMatch(/files/i)
    expect(wp.find((s) => s.id === 'cron')?.description).toMatch(/WordPress/)
  })

  it('the cron template passes the same validation as the API, every 15 minutes', () => {
    expect(validateCronScheduleInput(WORDPRESS_CRON_TEMPLATE.expression)).toBe('*/15 * * * *')
    expect(validateCronCommand(WORDPRESS_CRON_TEMPLATE.command)).toBe(WORDPRESS_CRON_TEMPLATE.command)
    expect(validateCronDescription(WORDPRESS_CRON_TEMPLATE.description)).toBe('Run due WordPress tasks')
    expect(WORDPRESS_CRON_TEMPLATE.command).toContain('wp-cron.php')
    // Runs as the web server user, so files it writes keep their owner.
    expect(WORDPRESS_CRON_TEMPLATE.command).toContain('www-data')
    expect(isWordPressCronTemplate({ command: ` ${WORDPRESS_CRON_TEMPLATE.command} ` })).toBe(true)
  })

  it('terminal examples use WP-CLI (copied into the container by lib/vps/wp-cli) or PHP', () => {
    expect(WORDPRESS_TERMINAL_EXAMPLES.length).toBeGreaterThanOrEqual(3)
    expect(WORDPRESS_TERMINAL_EXAMPLES.length).toBeLessThanOrEqual(4)
    for (const ex of WORDPRESS_TERMINAL_EXAMPLES) expect(ex.command).toMatch(/^(wp|php)\s/)
    expect(WORDPRESS_TERMINAL_EXAMPLES.some((ex) => ex.command === 'wp plugin list')).toBe(true)
  })
})
