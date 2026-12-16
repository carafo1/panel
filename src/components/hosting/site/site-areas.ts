/**
 * Information architecture of the website page.
 *
 * The page used to stack ~20 management sections on one scrolling page. It is
 * now a handful of areas (top-level tabs). Only the active area is rendered.
 * Every old section id still resolves, so links such as `#files`, `#cron` or
 * `#redirects` open the area that now holds that section.
 *
 * Pure module (no React) so the mapping is unit-tested.
 */

export type SiteKind = 'wordpress' | 'apptools' | null

export type AreaId =
  | 'overview'
  | 'wordpress'
  | 'apptools'
  | 'files'
  | 'domains'
  | 'email'
  | 'databases'
  | 'backups'
  | 'advanced'

/** Sub-sections of the Advanced area (rendered one at a time). */
export type AdvancedId =
  | 'deployments'
  | 'environment'
  | 'php'
  | 'container'
  | 'terminal'
  | 'cron'
  | 'resources'
  | 'security'
  | 'settings'

export interface AreaDef {
  id: AreaId
  label: string
}

export interface AdvancedDef {
  id: AdvancedId
  label: string
  description: string
}

export const ADVANCED_SECTIONS: AdvancedDef[] = [
  { id: 'deployments', label: 'Deployments', description: 'Deploy history, build logs and GitHub' },
  { id: 'environment', label: 'Environment', description: 'Environment variables' },
  { id: 'php', label: 'PHP', description: 'Version, limits, protected folders, error log' },
  { id: 'container', label: 'Status & logs', description: 'Restart, stop and live logs' },
  { id: 'terminal', label: 'Terminal', description: 'Run commands on the site' },
  { id: 'cron', label: 'Cron jobs', description: 'Scheduled tasks' },
  { id: 'resources', label: 'Resource usage', description: 'CPU, memory and storage' },
  { id: 'security', label: 'IP blocker', description: 'Allow or block visitors by IP' },
  { id: 'settings', label: 'Settings', description: 'Auto-deploy, delete website' },
]

/** What else, besides the deploy pipeline, decides the Advanced tools. */
export interface AdvancedOptions {
  /** A WordPress site (siteKind 'wordpress'). */
  wordpress?: boolean
  /** The site already has environment variables. */
  hasEnvVars?: boolean
  /** The site runs PHP the panel configures (lib/php-settings phpSiteKind). */
  php?: boolean
  /** Shown even when it would be left out (the tool the address bar names). */
  current?: AdvancedId
}

/**
 * Environment variables for a WordPress site: WordPress reads its settings
 * from wp-config.php, not from variables, so the tool is left out unless the
 * site already has some (then it shows, with a note).
 */
export function showsEnvironment(opts: AdvancedOptions = {}): boolean {
  return !opts.wordpress || !!opts.hasEnvVars
}

/**
 * Advanced tools for a site. A managed WordPress site that is not built from
 * Git has no deploy history, build logs, GitHub or auto-deploy (lib/site-type
 * usesDeployPipeline): its runs are installs and settings changes, and its
 * updates live in the WordPress tab.
 */
export function advancedSectionsFor(pipeline: boolean, opts: AdvancedOptions = {}): AdvancedDef[] {
  const env = showsEnvironment(opts) || opts.current === 'environment'
  return ADVANCED_SECTIONS.filter((s) => {
    if (s.id === 'deployments') return pipeline
    if (s.id === 'environment') return env
    if (s.id === 'php') return !!opts.php
    return true
  }).map((s) => {
    if (s.id === 'settings' && !pipeline) return { ...s, description: 'Delete website' }
    if (opts.wordpress && s.id === 'terminal') return { ...s, description: 'Files and PHP on the command line' }
    if (opts.wordpress && s.id === 'cron') return { ...s, description: 'Run WordPress tasks on time' }
    return s
  })
}

/** The Advanced tool opened when none is named. */
export function defaultAdvanced(pipeline: boolean, opts: AdvancedOptions = {}): AdvancedId {
  if (pipeline) return 'deployments'
  return showsEnvironment(opts) ? 'environment' : 'container'
}

/**
 * Old section ids (and a few aliases) → where they live now. Sections inside a
 * stacked area keep their element id so the page can scroll to them.
 */
const SECTION_TO_AREA: Record<string, { area: AreaId; advanced?: AdvancedId }> = {
  overview: { area: 'overview' },
  wordpress: { area: 'wordpress' },
  apptools: { area: 'apptools' },
  files: { area: 'files' },
  sftp: { area: 'files' },
  databases: { area: 'databases' },
  domains: { area: 'domains' },
  ssl: { area: 'domains' },
  redirects: { area: 'domains' },
  cdn: { area: 'domains' },
  email: { area: 'email' },
  backups: { area: 'backups' },
  staging: { area: 'backups' },
  import: { area: 'backups' },
  advanced: { area: 'advanced' },
  deployments: { area: 'advanced', advanced: 'deployments' },
  github: { area: 'advanced', advanced: 'deployments' },
  environment: { area: 'advanced', advanced: 'environment' },
  env: { area: 'advanced', advanced: 'environment' },
  php: { area: 'advanced', advanced: 'php' },
  'php-settings': { area: 'advanced', advanced: 'php' },
  'protected-folders': { area: 'advanced', advanced: 'php' },
  'php-error-log': { area: 'advanced', advanced: 'php' },
  container: { area: 'advanced', advanced: 'container' },
  logs: { area: 'advanced', advanced: 'container' },
  terminal: { area: 'advanced', advanced: 'terminal' },
  cron: { area: 'advanced', advanced: 'cron' },
  resources: { area: 'advanced', advanced: 'resources' },
  security: { area: 'advanced', advanced: 'security' },
  settings: { area: 'advanced', advanced: 'settings' },
}

/** Areas in tab order for a site of the given kind. */
export function areasFor(kind: SiteKind): AreaDef[] {
  const areas: AreaDef[] = [{ id: 'overview', label: 'Overview' }]
  if (kind === 'wordpress') areas.push({ id: 'wordpress', label: 'WordPress' })
  if (kind === 'apptools') areas.push({ id: 'apptools', label: 'App tools' })
  areas.push(
    { id: 'files', label: 'Files' },
    { id: 'domains', label: 'Domains & SSL' },
    { id: 'email', label: 'Email' },
    { id: 'databases', label: 'Databases' },
    { id: 'backups', label: 'Backups' },
    { id: 'advanced', label: 'Advanced' }
  )
  return areas
}

export interface AreaLocation {
  area: AreaId
  advanced: AdvancedId
  /** Element id inside the area to scroll to, when the hash named one. */
  section: string | null
}

/**
 * Resolve a location hash (`#files`, `files`, `#cron`) for a site. Unknown or
 * unavailable ids (e.g. `#wordpress` on a static site) fall back to Overview.
 */
export function resolveHash(
  hash: string | null | undefined,
  kind: SiteKind,
  /** False for a managed site without deploy history (see advancedSectionsFor). */
  pipeline = true,
  /** Decides the default tool (see defaultAdvanced). */
  opts: AdvancedOptions = {}
): AreaLocation {
  const id = (hash || '').replace(/^#/, '').trim().toLowerCase()
  const hit = SECTION_TO_AREA[id]
  const fallback: AreaLocation = { area: 'overview', advanced: defaultAdvanced(pipeline, opts), section: null }
  if (!hit) return fallback
  const available = areasFor(kind).some((a) => a.id === hit.area)
  if (!available) return fallback
  // A deep link to a tool that is left out for this site but harmless to
  // open (#environment on WordPress) still opens it: the page explains it.
  if (hit.advanced && !advancedSectionsFor(pipeline, { ...opts, current: hit.advanced }).some((s) => s.id === hit.advanced)) {
    return fallback
  }
  const isStackedSection = hit.area !== 'advanced' && id !== hit.area
  return {
    area: hit.area,
    advanced: hit.advanced ?? defaultAdvanced(pipeline, opts),
    section: isStackedSection ? id : null,
  }
}

/** The hash that represents a location (Advanced sub-sections get their own). */
export function hashFor(area: AreaId, advanced: AdvancedId): string {
  return area === 'advanced' ? advanced : area
}

/** Same rule hosting-panel.tsx used to choose stack-specific tools. */
export function siteKind(p: {
  deploymentMethod?: string | null
  stack?: string | null
  framework?: string | null
}): SiteKind {
  if (p.deploymentMethod === 'wordpress' || p.stack === 'wordpress' || p.framework === 'wordpress') return 'wordpress'
  const m = p.deploymentMethod || ''
  if (['laravel', 'nodejs', 'python', 'php'].includes(m)) return 'apptools'
  if (['nodejs', 'python', 'php'].includes(p.stack || '')) return 'apptools'
  if (['laravel', 'django', 'flask', 'fastapi'].includes(p.framework || '')) return 'apptools'
  return null
}
