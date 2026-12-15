/**
 * A website's PHP settings: read and save (server side of lib/php-settings).
 *
 * Saving only records the choice; the deployer writes it into the site on the
 * next run ("Apply settings" for WordPress, "Redeploy" for a coded PHP site),
 * which is when the container restarts. `pending` tells the page that the
 * saved settings are newer than the site's last successful run.
 */
import { db } from '@/lib/db'
import { effectiveSiteRamMB } from '@/lib/vps/php-sizing'
import {
  currentPhpVersion,
  effectivePhpValues,
  phpDefaults,
  phpLimits,
  phpSiteKind,
  phpVersionsFor,
  postMaxMB,
  storedPhpOverrides,
  storedPhpSettings,
  validatePhpSettings,
  type PhpFieldError,
  type PhpIniValues,
  type PhpLimits,
  type PhpSiteKind,
  type StoredPhpSettings,
} from '@/lib/php-settings'

export class PhpSettingsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: PhpFieldError[] = []
  ) {
    super(message)
    this.name = 'PhpSettingsError'
  }
}

export interface PhpSettingsView {
  kind: PhpSiteKind
  version: {
    current: string
    /** The version before the last change: the way back. */
    previous: string | null
    available: string[]
  }
  values: PhpIniValues
  defaults: PhpIniValues
  limits: PhpLimits
  /** post_max_size that goes with values.uploadMaxMB. */
  postMaxMB: number
  /** The container memory the limits come from. */
  ramMB: number
  /** Saved settings the site does not run yet (saved after its last run). */
  pending: boolean
  updatedAt: string | null
  /** How saved settings reach the site. */
  appliesWith: 'apply-settings' | 'redeploy'
}

const PROJECT_SELECT = {
  id: true,
  deploymentMethod: true,
  stack: true,
  framework: true,
  runtimeVersion: true,
  installSettings: true,
  resourceRamMB: true,
  lastDeployedAt: true,
  server: { select: { ramGB: true } },
} as const

function parseSettings(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {}
  try {
    const v = JSON.parse(json)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

type ProjectRow = {
  deploymentMethod: string | null
  stack: string
  framework: string
  runtimeVersion: string | null
  installSettings: string | null
  resourceRamMB: number | null
  lastDeployedAt: Date | null
  server: { ramGB: number | null } | null
}

function view(project: ProjectRow, kind: PhpSiteKind): PhpSettingsView {
  const ramMB = effectiveSiteRamMB(project.resourceRamMB, project.server?.ramGB)
  const settings = parseSettings(project.installSettings)
  const stored = storedPhpSettings(settings)
  const current = currentPhpVersion(project.runtimeVersion)
  const available = [...phpVersionsFor(kind)]
  // Only the php.ini values: never previousVersion / updatedAt.
  const values = effectivePhpValues(kind, ramMB, storedPhpOverrides(settings))
  const updatedAt = stored.updatedAt ?? null
  return {
    kind,
    version: {
      current,
      previous: stored.previousVersion && stored.previousVersion !== current ? stored.previousVersion : null,
      available,
    },
    values,
    defaults: phpDefaults(kind, ramMB),
    limits: phpLimits(ramMB),
    postMaxMB: postMaxMB(values.uploadMaxMB),
    ramMB,
    pending: !!updatedAt && (!project.lastDeployedAt || Date.parse(updatedAt) > project.lastDeployedAt.getTime()),
    updatedAt,
    appliesWith: kind === 'wordpress' ? 'apply-settings' : 'redeploy',
  }
}

async function load(projectId: string): Promise<{ project: ProjectRow; kind: PhpSiteKind }> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: PROJECT_SELECT })
  if (!project) throw new PhpSettingsError('Website not found.', 404)
  const kind = phpSiteKind(project)
  if (!kind) {
    throw new PhpSettingsError('PHP settings are available for WordPress, PHP and Laravel websites.', 409)
  }
  return { project, kind }
}

export async function getPhpSettings(projectId: string): Promise<PhpSettingsView> {
  const { project, kind } = await load(projectId)
  return view(project, kind)
}

export interface PhpSettingsSaveResult {
  view: PhpSettingsView
  changed: boolean
  versionChanged: boolean
  before: { version: string; values: PhpIniValues }
  after: { version: string; values: PhpIniValues }
}

/**
 * Validate against the site type and plan, then store. The read and the
 * write of installSettings run in one transaction so a concurrent change to
 * another key (a Git token, say) is not lost.
 */
export async function savePhpSettings(projectId: string, body: unknown): Promise<PhpSettingsSaveResult> {
  return db.$transaction(async (tx) => {
    const project = await tx.project.findUnique({ where: { id: projectId }, select: PROJECT_SELECT })
    if (!project) throw new PhpSettingsError('Website not found.', 404)
    const kind = phpSiteKind(project)
    if (!kind) throw new PhpSettingsError('PHP settings are available for WordPress, PHP and Laravel websites.', 409)

    const before = view(project, kind)
    const checked = validatePhpSettings(body, { kind, ramMB: before.ramMB, currentVersion: before.version.current })
    if (!checked.ok) {
      throw new PhpSettingsError(checked.errors[0]?.message || 'Check the highlighted settings.', 400, checked.errors)
    }
    const { version, values } = checked.value
    const versionChanged = version !== before.version.current
    const valuesChanged = (Object.keys(values) as Array<keyof PhpIniValues>).some((k) => values[k] !== before.values[k])
    const beforeState = { version: before.version.current, values: before.values }
    if (!versionChanged && !valuesChanged) {
      return { view: before, changed: false, versionChanged: false, before: beforeState, after: beforeState }
    }

    const settings = parseSettings(project.installSettings)
    const prevStored = storedPhpSettings(settings)
    const php: StoredPhpSettings = {
      ...values,
      previousVersion: versionChanged ? before.version.current : prevStored.previousVersion,
      updatedAt: new Date().toISOString(),
    }
    const updated = await tx.project.update({
      where: { id: projectId },
      data: {
        runtimeVersion: version,
        installSettings: JSON.stringify({ ...settings, php }),
      },
      select: PROJECT_SELECT,
    })
    return {
      view: view(updated, kind),
      changed: true,
      versionChanged,
      before: beforeState,
      after: { version, values },
    }
  })
}
