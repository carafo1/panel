/**
 * Which developer sections a customer's menu shows.
 * ================================================
 *
 * Deployments, GitHub, Pipelines and Webhooks only mean something for a
 * website that is built and released from its source (lib/site-type
 * usesDeployPipeline). A customer whose websites are all managed WordPress
 * installs has nothing to deploy, no repository to connect and no pipeline
 * that would run, so the sections are left out of their menu, command
 * palette and quick actions.
 *
 * Existing data is never hidden: a section stays visible while the customer
 * has something in it (a pipeline, a GitHub connection, a webhook), whatever
 * their websites are.
 *
 * A deep link to a hidden section (?tab=pipelines, an old bookmark) still
 * opens it, with a short explanation (components/dashboard/hidden-section-note).
 *
 * The counts come from /api/auth/me (`developerTools`, see
 * developerToolsSummary in app/api/auth/me). Pure and dependency-free so the
 * rule is unit-tested (tests/unit/developer-sections.test.ts).
 */

/**
 * Analytics follows the same rule for a different reason: websites do not
 * record traffic yet (no access logs), so the section is shown only to an
 * account that has traffic recorded (events sent to its API).
 */
export type DeveloperSection = 'deployments' | 'github' | 'pipelines' | 'webhooks' | 'analytics'

export const DEVELOPER_SECTIONS: readonly DeveloperSection[] = ['deployments', 'github', 'pipelines', 'webhooks', 'analytics']

/** What the account has, counted on the server. */
export interface DeveloperToolsSummary {
  /** Websites the customer can see that use the deploy pipeline. */
  pipelineSites: number
  /** Pipelines on websites the customer can see. */
  pipelines: number
  /** GitHub connections (account-level or on a visible website). */
  githubConnections: number
  /** Webhooks the customer created. */
  webhooks: number
  /** 1 when any visible website has recorded traffic, else 0. Missing (older server): shown. */
  analyticsEvents?: number
}

export function isDeveloperSection(tab: string | null | undefined): tab is DeveloperSection {
  return DEVELOPER_SECTIONS.includes((tab || '') as DeveloperSection)
}

/**
 * Is this section in the customer's menu?
 *
 * Unknown summary (an older API response, or not loaded yet): shown. Hiding
 * a section the customer may be using is worse than showing one they do not
 * need.
 */
export function showsDeveloperSection(
  section: DeveloperSection,
  summary: DeveloperToolsSummary | null | undefined
): boolean {
  if (!summary) return true
  // Traffic data does not depend on how a site is built.
  if (section === 'analytics') return summary.analyticsEvents === undefined || summary.analyticsEvents > 0
  if (summary.pipelineSites > 0) return true
  switch (section) {
    case 'pipelines':
      return summary.pipelines > 0
    case 'github':
      return summary.githubConnections > 0
    case 'webhooks':
      return summary.webhooks > 0
    case 'deployments':
      // Deploy history exists only for pipeline sites; a WordPress site's
      // installs and settings changes are shown on the site itself.
      return false
  }
}

/**
 * Keep the items of a navigation list that the customer should see. Items
 * that are not developer sections always stay.
 */
export function visibleNavItems<T extends { id: string }>(
  items: readonly T[],
  summary: DeveloperToolsSummary | null | undefined
): T[] {
  return items.filter((item) => !isDeveloperSection(item.id) || showsDeveloperSection(item.id, summary))
}

/**
 * The menu's version of showsDeveloperSection, which also knows "not loaded
 * yet". `undefined` (a user object without counts, e.g. right after a
 * sign-in answer from an older server, until /api/auth/me returns) hides the
 * developer sections for that moment, so a WordPress-only customer never sees
 * them flash in and disappear. `null` (the server could not count) still
 * shows them, as showsDeveloperSection does.
 */
export function menuShowsDeveloperSection(
  section: DeveloperSection,
  summary: DeveloperToolsSummary | null | undefined
): boolean {
  if (summary === undefined) return false
  return showsDeveloperSection(section, summary)
}

/** visibleNavItems for the menu and command palette (see menuShowsDeveloperSection). */
export function menuNavItems<T extends { id: string }>(
  items: readonly T[],
  summary: DeveloperToolsSummary | null | undefined
): T[] {
  return items.filter((item) => !isDeveloperSection(item.id) || menuShowsDeveloperSection(item.id, summary))
}

/**
 * True when the account has no pipeline websites at all: the dashboard then
 * talks about WordPress activity instead of deployments.
 */
export function hasPipelineSites(summary: DeveloperToolsSummary | null | undefined): boolean {
  return !summary || summary.pipelineSites > 0
}

/** Why a hidden section is not in the menu, for the deep-link note. */
export const HIDDEN_SECTION_NOTE: Record<DeveloperSection, { title: string; body: string }> = {
  deployments: {
    title: 'Deployments is not in your menu',
    body: 'Your websites are managed WordPress sites. They are not built from source code, so there is no deploy history. Installs, settings changes and WordPress updates are shown on each website.',
  },
  github: {
    title: 'GitHub is not in your menu',
    body: 'Your websites are managed WordPress sites, which are not deployed from a Git repository. GitHub becomes useful when you add a website built from your own code.',
  },
  pipelines: {
    title: 'Pipelines is not in your menu',
    body: 'Pipelines run only for websites deployed from a Git repository. Your websites are managed WordPress sites, so a pipeline would have nothing to run.',
  },
  analytics: {
    title: 'Analytics is not in your menu',
    body: 'Traffic figures (visits, pages, errors) are not collected for websites yet, so this page would stay empty. Whether your websites are up, and how fast they answer, is under Monitoring.',
  },
  webhooks: {
    title: 'Webhooks is not in your menu',
    body: 'Webhooks send events (deploys, domains, new websites) to another service you run. They are a developer tool, so they stay out of the menu while all your websites are managed WordPress sites. You can still add one here.',
  },
}
