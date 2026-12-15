/**
 * Which deployment of a project is "Live", and which were replaced.
 *
 * Only one run serves a site at a time. When a deployment goes live the
 * earlier live ones are marked 'superseded' (shown as "Replaced"); history
 * written before this rule is corrected at read time (withReplacedRuns in
 * lib/site-type, and effectiveRunStatus below for a single row), so existing
 * data displays correctly without a migration.
 *
 * Successful-deploy counts must use isSuccessfulRun (live + superseded), never
 * status === 'live', or every replaced run would stop counting as a success.
 */
import { db } from './db'

/**
 * Mark every other live deployment of the project as replaced. Call right
 * after `liveDeploymentId` has gone live. Never throws: the deploy itself
 * succeeded, and the read-time fallback still shows history correctly.
 */
export async function supersedePreviousLive(projectId: string, liveDeploymentId: string): Promise<number> {
  try {
    const res = await db.deployment.updateMany({
      where: { projectId, status: 'live', id: { not: liveDeploymentId } },
      data: { status: 'superseded' },
    })
    return res.count
  } catch (err) {
    console.error('[deploy-history] could not mark earlier deployments replaced:', err)
    return 0
  }
}

/**
 * A single deployment's status as people should see it: a 'live' row with a
 * newer live run of the same project is really replaced.
 */
export async function effectiveRunStatus(d: {
  id: string
  projectId: string
  status: string
  createdAt: Date
}): Promise<string> {
  if (d.status !== 'live') return d.status
  const newer = await db.deployment.findFirst({
    where: {
      projectId: d.projectId,
      status: 'live',
      id: { not: d.id },
      OR: [{ createdAt: { gt: d.createdAt } }, { createdAt: d.createdAt, id: { gt: d.id } }],
    },
    select: { id: true },
  })
  return newer ? 'superseded' : 'live'
}
