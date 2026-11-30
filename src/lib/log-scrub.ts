import { db } from '@/lib/db'
import { scrubInternals } from '@/lib/customer-text'

/**
 * A function that makes log text safe for whoever is reading it: platform
 * admins get the raw text (container names, host paths are what they debug
 * with); everyone else gets `scrubInternals` with this project's own names.
 */
export async function logScrubberFor(
  projectId: string,
  viewerIsAdmin: boolean
): Promise<(text: string | null | undefined) => string | null> {
  if (viewerIsAdmin) return (text) => (text == null ? null : text)
  const names = await db.project.findUnique({
    where: { id: projectId },
    select: { slug: true, subdomain: true, containerName: true, deployPath: true },
  })
  return (text) => (text == null ? null : scrubInternals(text, names ?? {}))
}
