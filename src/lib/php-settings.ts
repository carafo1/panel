/**
 * PHP settings a customer can change on a website
 * ===============================================
 *
 * Which sites have them, which PHP versions each can run, the limits the
 * website's plan allows, the values used when the customer changed nothing,
 * and validation of what they send. Pure and dependency-free (client
 * components show the same limits the server enforces), unit-tested in
 * tests/unit/php-settings.test.ts.
 *
 * Where the values go (lib/vps/deployer.ts, applied by "Apply settings" for a
 * WordPress site and by "Redeploy" for a coded PHP site):
 *
 *   - WordPress   php.ini written next to docker-compose.yml and mounted
 *                 read-only (php-sizing sitePhpIni); the image tag
 *                 wordpress:php<version>-apache carries the version.
 *   - PHP, Laravel  baked into the image by the generated Dockerfile
 *                 (phpIniBlock); FROM php:<version>-… carries the version.
 *
 * Storage: the version stays in Project.runtimeVersion (what the deployer has
 * always read); the php.ini values and the version to go back to live under
 * `php` in Project.installSettings. Nothing new in the schema.
 */
import { DEPLOYMENT_METHODS } from './deployment-methods'
import { isWordPressSite, type SiteTypeInput } from './site-type'

/** Sites with PHP settings: WordPress, a plain PHP site, a Laravel app. */
export type PhpSiteKind = 'wordpress' | 'php' | 'laravel'

/**
 * Decided by Project.deploymentMethod, like the deployer: only sites built by
 * the method pipeline get the generated php.ini and image tag. Older rows
 * with a stack but no method use the legacy compose, which writes neither, so
 * a setting there would be one nothing obeys.
 */
export function phpSiteKind(p: SiteTypeInput | null | undefined): PhpSiteKind | null {
  if (!p) return null
  const method = (p.deploymentMethod || '').toLowerCase()
  if (method === 'wordpress' && isWordPressSite(p)) return 'wordpress'
  if (method === 'php') return 'php'
  if (method === 'laravel') return 'laravel'
  return null
}

/**
 * PHP versions per site type, newest first.
 *
 * WordPress runs the official `wordpress:php<v>-apache` image; these are tags
 * that image publishes. Before this setting existed every WordPress site ran
 * 8.2, which stays the default. Plain PHP and Laravel offer what the
 * new-website wizard offers (lib/deployment-methods), since that is what their
 * Dockerfiles (`php:<v>-apache`, `php:<v>-fpm-alpine`) are built from.
 */
export const WORDPRESS_PHP_VERSIONS: readonly string[] = ['8.4', '8.3', '8.2']
export const DEFAULT_PHP_VERSION = '8.2'

function wizardVersions(methodId: string): string[] {
  const field = DEPLOYMENT_METHODS.find((m) => m.id === methodId)?.fields.find((f) => f.id === 'runtimeVersion')
  return (field?.options || []).map((o) => o.value)
}

export function phpVersionsFor(kind: PhpSiteKind): readonly string[] {
  if (kind === 'wordpress') return WORDPRESS_PHP_VERSIONS
  const list = wizardVersions(kind)
  return list.length ? list : [DEFAULT_PHP_VERSION]
}

const VERSION_RE = /^\d\.\d$/

/** The version a site runs: its recorded one when valid, else the default. */
export function currentPhpVersion(runtimeVersion: string | null | undefined): string {
  const v = (runtimeVersion || '').trim()
  return VERSION_RE.test(v) ? v : DEFAULT_PHP_VERSION
}

/**
 * The tag of the WordPress image for a version. Anything that is not a
 * version the image publishes falls back to the default, so a bad value in
 * the database can never reach docker-compose.yml.
 */
export function wordpressImage(runtimeVersion: string | null | undefined): string {
  const v = currentPhpVersion(runtimeVersion)
  return `wordpress:php${WORDPRESS_PHP_VERSIONS.includes(v) ? v : DEFAULT_PHP_VERSION}-apache`
}

// ── php.ini values ─────────────────────────────────────────────────────────

export interface PhpIniValues {
  /** upload_max_filesize, MB. post_max_size follows it (postMaxMB). */
  uploadMaxMB: number
  /** memory_limit per request, MB. */
  memoryLimitMB: number
  /** max_execution_time (and max_input_time), seconds. */
  maxExecutionTime: number
  maxInputVars: number
}

export type PhpIniField = 'uploadMaxMB' | 'memoryLimitMB' | 'maxExecutionTime' | 'maxInputVars'
export const PHP_INI_FIELDS: readonly PhpIniField[] = ['uploadMaxMB', 'memoryLimitMB', 'maxExecutionTime', 'maxInputVars']

/** post_max_size must exceed upload_max_filesize, or uploads arrive with an empty $_FILES. */
export function postMaxMB(uploadMaxMB: number): number {
  return uploadMaxMB + 16
}

/** Container RAM assumed when the plan records none (same as php-sizing). */
const DEFAULT_RAM_MB = 1024

function ramOf(ramMB: number | null | undefined): number {
  return ramMB && ramMB > 0 ? ramMB : DEFAULT_RAM_MB
}

/** Per-request memory_limit the platform picks for a container (php-sizing phpMemoryLimitMB). */
export function defaultMemoryLimitMB(ramMB: number | null | undefined): number {
  const ram = ramOf(ramMB)
  if (ram < 1024) return 192
  if (ram <= 3072) return 256
  if (ram <= 6144) return 384
  return 512
}

export interface Range {
  min: number
  max: number
}

export type PhpLimits = Record<PhpIniField, Range>

/**
 * What the website's plan allows, from the container's memory.
 *
 *   memory_limit       64 MB up to half the container (at least 128 and the
 *                      default, at most 2048): one request must never be allowed the whole
 *                      container, or the kernel kills the site instead of
 *                      failing the request.
 *   upload size        2 MB up to 256 MB; 512 MB from 2 GB of memory.
 *   max_execution_time 30 s up to 300 s; 600 s from 2 GB.
 *   max_input_vars     1000 up to 10000; 20000 from 2 GB.
 */
export function phpLimits(ramMB: number | null | undefined): PhpLimits {
  const ram = ramOf(ramMB)
  const big = ram >= 2048
  return {
    // Never below the default the platform already gives this container.
    memoryLimitMB: { min: 64, max: Math.max(defaultMemoryLimitMB(ram), Math.min(2048, Math.max(128, Math.floor(ram / 2)))) },
    uploadMaxMB: { min: 2, max: big ? 512 : 256 },
    maxExecutionTime: { min: 30, max: big ? 600 : 300 },
    maxInputVars: { min: 1000, max: big ? 20000 : 10000 },
  }
}

/**
 * The values a site runs with when the customer changed nothing, exactly as
 * the platform has always written them: WordPress 256 MB uploads, 300 s and
 * 5000 input variables (php-sizing sitePhpIni); PHP and Laravel images half
 * the memory limit for uploads, 120 s and 3000 (deployer phpIniBlock).
 */
export function phpDefaults(kind: PhpSiteKind, ramMB: number | null | undefined): PhpIniValues {
  const memoryLimitMB = defaultMemoryLimitMB(ramMB)
  if (kind === 'wordpress') {
    return { uploadMaxMB: 256, memoryLimitMB, maxExecutionTime: 300, maxInputVars: 5000 }
  }
  return {
    uploadMaxMB: Math.min(256, Math.max(8, Math.round(memoryLimitMB / 2))),
    memoryLimitMB,
    maxExecutionTime: 120,
    maxInputVars: 3000,
  }
}

/** What is kept under `php` in Project.installSettings. */
export interface StoredPhpSettings extends Partial<PhpIniValues> {
  /** The version the site ran before the last version change (the way back). */
  previousVersion?: string
  /** When the customer last saved PHP settings (ISO). */
  updatedAt?: string
}

/** Hard bounds any stored value is clamped to before it is written to a file. */
const ABSOLUTE: PhpLimits = {
  memoryLimitMB: { min: 32, max: 4096 },
  uploadMaxMB: { min: 1, max: 2048 },
  maxExecutionTime: { min: 1, max: 3600 },
  maxInputVars: { min: 100, max: 100000 },
}

/**
 * The customer's saved php.ini values from installSettings, or {} when none.
 * Defensive: only integers survive, clamped to absolute bounds, because these
 * end up in a Dockerfile RUN line and in php.ini.
 */
export function storedPhpOverrides(settings: Record<string, unknown> | null | undefined): Partial<PhpIniValues> {
  const php = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).php : null
  if (!php || typeof php !== 'object') return {}
  const out: Partial<PhpIniValues> = {}
  for (const f of PHP_INI_FIELDS) {
    const v = (php as Record<string, unknown>)[f]
    if (typeof v === 'number' && Number.isInteger(v)) {
      out[f] = Math.min(ABSOLUTE[f].max, Math.max(ABSOLUTE[f].min, v))
    }
  }
  return out
}

/** Stored settings (php key) read from installSettings, sanitized. */
export function storedPhpSettings(settings: Record<string, unknown> | null | undefined): StoredPhpSettings {
  const php = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).php : null
  const out: StoredPhpSettings = { ...storedPhpOverrides(settings) }
  if (php && typeof php === 'object') {
    const prev = (php as Record<string, unknown>).previousVersion
    if (typeof prev === 'string' && VERSION_RE.test(prev)) out.previousVersion = prev
    const at = (php as Record<string, unknown>).updatedAt
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) out.updatedAt = at
  }
  return out
}

/** The values in effect: defaults, then the customer's saved values. */
export function effectivePhpValues(
  kind: PhpSiteKind,
  ramMB: number | null | undefined,
  overrides: Partial<PhpIniValues>
): PhpIniValues {
  return { ...phpDefaults(kind, ramMB), ...overrides }
}

/**
 * php.ini directives for these values (the part a customer controls). The
 * renderers in php-sizing and the deployer add OPcache and the rest.
 */
export function phpIniDirectives(v: PhpIniValues): string[] {
  return [
    `memory_limit = ${Math.trunc(v.memoryLimitMB)}M`,
    `upload_max_filesize = ${Math.trunc(v.uploadMaxMB)}M`,
    `post_max_size = ${postMaxMB(Math.trunc(v.uploadMaxMB))}M`,
    `max_execution_time = ${Math.trunc(v.maxExecutionTime)}`,
    `max_input_time = ${Math.trunc(v.maxExecutionTime)}`,
    `max_input_vars = ${Math.trunc(v.maxInputVars)}`,
  ]
}

// ── Validation ─────────────────────────────────────────────────────────────

export interface PhpFieldError {
  field: PhpIniField | 'version' | 'body'
  message: string
}

export interface PhpSettingsUpdate {
  version: string
  values: PhpIniValues
}

const LABEL: Record<PhpIniField, string> = {
  uploadMaxMB: 'Upload size',
  memoryLimitMB: 'Memory limit',
  maxExecutionTime: 'Maximum execution time',
  maxInputVars: 'Maximum input variables',
}

const UNIT: Record<PhpIniField, string> = {
  uploadMaxMB: ' MB',
  memoryLimitMB: ' MB',
  maxExecutionTime: ' seconds',
  maxInputVars: '',
}

function toInt(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null
  if (typeof v === 'string' && /^\s*\d{1,7}\s*$/.test(v)) return parseInt(v, 10)
  return null
}

/**
 * Check a save request against the site type and the plan. Every field is
 * required (the form always sends all of them). The current version is
 * always accepted, so a site on a version the list no longer offers can
 * still save its other settings.
 */
export function validatePhpSettings(
  body: unknown,
  ctx: { kind: PhpSiteKind; ramMB: number | null | undefined; currentVersion: string }
): { ok: true; value: PhpSettingsUpdate } | { ok: false; errors: PhpFieldError[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: [{ field: 'body', message: 'A JSON body is required.' }] }
  }
  const b = body as Record<string, unknown>
  const errors: PhpFieldError[] = []
  const limits = phpLimits(ctx.ramMB)

  const versions = phpVersionsFor(ctx.kind)
  const version = typeof b.version === 'string' ? b.version.trim() : ''
  if (!version) errors.push({ field: 'version', message: 'Choose a PHP version.' })
  else if (version !== ctx.currentVersion && !versions.includes(version)) {
    errors.push({ field: 'version', message: `PHP ${version.slice(0, 10)} is not available for this website. Choose ${versions.join(', ')}.` })
  }

  const values = {} as PhpIniValues
  for (const f of PHP_INI_FIELDS) {
    const n = toInt(b[f])
    const { min, max } = limits[f]
    if (n === null) errors.push({ field: f, message: `${LABEL[f]} must be a whole number.` })
    else if (n < min || n > max) {
      errors.push({ field: f, message: `${LABEL[f]} must be between ${min} and ${max}${UNIT[f]} on this plan.` })
    } else values[f] = n
  }
  if (errors.length) return { ok: false, errors }
  return { ok: true, value: { version, values } }
}

/** Does a version change between these two need a plugin-compatibility warning? */
export function isVersionChange(from: string, to: string): boolean {
  return from !== to
}
