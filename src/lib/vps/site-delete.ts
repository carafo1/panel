/**
 * Website deletion rules
 * ======================
 *
 * Shared by DELETE /api/hosting/[id] and the bulk "delete" action so the two
 * can no longer drift apart:
 *
 *   - Only the project's own owner may delete it (not team members of any
 *     role, and not platform admins through the customer API).
 *   - The customer must type the website's name to confirm.
 *   - The most recent usable backup is kept for a few days (see
 *     retainLatestBackupForDeletion) instead of being purged with the rest,
 *     and the customer is told so.
 */
import type { ProjectAccessRole } from '@/lib/project-access'
import { purgeProject } from '@/lib/project-teardown'
import { retainLatestBackupForDeletion, deletedSiteRetentionDays, type RetainedBackup } from './backups'

/** Only the project's owner may delete it. */
export function canDeleteWebsite(role: ProjectAccessRole | null | undefined): boolean {
  return role === 'owner'
}

/**
 * Does the typed confirmation match the website's name? Surrounding spaces
 * and letter case are ignored; everything else must match.
 */
export function deleteConfirmationMatches(projectName: string, typed: unknown): boolean {
  if (typeof typed !== 'string') return false
  const a = typed.trim().toLowerCase()
  return a.length > 0 && a === projectName.trim().toLowerCase()
}

export const DELETE_CONFIRM_REQUIRED =
  'To delete this website, type its name exactly as shown to confirm.'

function formatDay(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10)
}

/** What the customer is told about the kept backup. */
export function retainedBackupNotice(kept: RetainedBackup | null): string {
  if (!kept) {
    return deletedSiteRetentionDays() === 0
      ? 'No backup of this website was kept.'
      : 'This website had no completed backup, so none could be kept.'
  }
  return (
    `We kept your most recent backup (from ${formatDay(kept.createdAt)}) until ${formatDay(kept.expiresAt)}. ` +
    'Contact support before then if you need it restored.'
  )
}

/**
 * Keep the latest backup, then purge the website. Performs no authorization
 * or confirmation check: callers do both first.
 */
export async function deleteWebsite(
  projectId: string
): Promise<{ warnings: string[]; kept: RetainedBackup | null; notice: string }> {
  const kept = await retainLatestBackupForDeletion(projectId)
  const { warnings } = await purgeProject(projectId, { keepBackupIds: kept ? [kept.backupId] : [] })
  return { warnings, kept, notice: retainedBackupNotice(kept) }
}
