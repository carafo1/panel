/**
 * The deployer threw instead of returning a result: something failed before
 * it could record the outcome itself (loading the project, connecting to the
 * server, a bug). Record the failure on the Deployment row so the UI stops
 * showing 'building', and leave the website's status alone when it was
 * serving: nothing was replaced, so the previous version is still up.
 *
 * It used to set the project to 'error' unconditionally, so one failed
 * redeploy of a live site showed "Deploy failed — not running" (and dropped it
 * from the proxy on the next regeneration) although it never stopped serving.
 *
 * Shared by the customer deploy route and the operator console's redeploy.
 */
import { db } from '@/lib/db'
import { scrubInternals } from '@/lib/customer-text'

export async function recordDeployCrash(input: {
  projectId: string
  deploymentId: string
  previousStatus: string
  error: unknown
}): Promise<void> {
  const { projectId, deploymentId, previousStatus, error } = input
  console.error(`[deploy ${deploymentId}] Deploy failed:`, error)
  const errMsg = scrubInternals(error instanceof Error ? error.message : String(error))
  try {
    const row = await db.deployment.findUnique({
      where: { id: deploymentId },
      select: { status: true, buildLog: true },
    })
    // The deployer may already have recorded its own outcome before
    // something after it threw; never overwrite a finished row.
    if (row && row.status !== 'failed' && row.status !== 'live') {
      await db.deployment.update({
        where: { id: deploymentId },
        data: {
          status: 'failed',
          buildLog: `${row.buildLog ? `${row.buildLog}
` : ''}❌ Deploy failed before the site was changed: ${errMsg}`,
          duration: 0,
        },
      })
    }
    // Only a site that was not serving becomes 'error'. A running or
    // stopped site keeps its state: the failure happened before anything
    // was touched.
    if (previousStatus !== 'running' && previousStatus !== 'stopped') {
      await db.project.updateMany({
        where: { id: projectId, status: { in: ['creating', 'building', 'deploying', 'error'] } },
        data: { status: 'error' },
      })
    }
  } catch (persistErr) {
    console.error(`[deploy ${deploymentId}] Failed to persist failure state:`, persistErr)
  }
}
