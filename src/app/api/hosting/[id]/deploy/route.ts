import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { createMonitor } from '@/lib/monitor'
import { deployProject } from '@/lib/vps'
import { claimDeploySlot } from '@/lib/deploy-guard'
import { siteUrl } from '@/lib/site-address'
import { scrubInternals } from '@/lib/customer-text'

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
 */
async function recordDeployCrash(input: {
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

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const { id } = await params

    const access = await requireProjectAccess(decoded, id, 'deploy')
    if (!access.ok) return access.response

    const project = await db.project.findUnique({
      where: { id },
    })

    if (!project) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      )
    }

    // Concurrency is enforced on the Deployment row (see lib/deploy-guard),
    // not here. This check used to gate on project.status, which meant a panel
    // restart mid-build left the project on 'building' and permanently
    // undeployable — and it could not stop two simultaneous clicks anyway,
    // since both read the status before either wrote it.
    //
    // 'building' and 'deploying' stay in the list on purpose: the row lock
    // below decides, and it expires, so a crashed run recovers on its own.
    const DEPLOYABLE = [
      'running',
      'stopped',
      'error',
      'creating',
      'building',
      'deploying',
    ]
    if (project.status === 'suspended') {
      return NextResponse.json(
        {
          error:
            'This website is suspended because the plan has an unpaid invoice or has ended. Pay the invoice from Billing and it comes back automatically.',
        },
        { status: 402 }
      )
    }
    if (!DEPLOYABLE.includes(project.status)) {
      return NextResponse.json(
        { error: `Project cannot be deployed while its status is "${project.status}".` },
        { status: 400 }
      )
    }

    // Nothing to deploy to: refuse up front with a clear answer instead of
    // starting a deployment that can only fail.
    if (!project.serverId) {
      return NextResponse.json(
        { error: 'This website has no server yet.', code: 'NO_SERVER' },
        { status: 409 }
      )
    }

    // Parse optional body for branch/commit override.
    let branch = 'main'
    let commit: string | undefined
    try {
      // branch and commit are both optional, so there is nothing a body is
      // required FOR. Demanding one meant the panel's own Deploy button — which
      // sends headers and no body — got 400 "A JSON body is required" every
      // time, while the same request with `{}` deployed fine.
      const body = await request.json().catch(() => null)
      if (body && typeof body.branch === 'string') branch = body.branch
      if (body && typeof body.commit === 'string') commit = body.commit
    } catch {
      // No body or invalid JSON - that's fine, defaults are used.
    }

    // Create the Deployment row first so we have a record of the deploy.
    // We start it in 'building' (rather than 'queued') because we trigger
    // the real VPS deployer immediately below — the deployer streams its
    // progress into this row's buildLog + transitions status to 'live' or
    // 'failed' as it runs.
    // Check-and-create in one transaction, so a double click cannot produce
    // two builds of the same image. Docker would happily run both; BuildKit
    // dedupes the layers, so the second finishes suspiciously fast and its
    // recorded stage timings disagree with its own build log.
    const claim = await claimDeploySlot({
      projectId: project.id,
      // Deployment.userId is read as the project OWNER (deployment lists,
      // failed-deploy counts, reinstatement), so it is the owner even when a
      // team member clicked Deploy; the actor is in the audit log below.
      userId: access.ownerId,
      branch,
      commit,
      triggeredBy: 'user',
      buildLog: `🚀 Deployment triggered by ${decoded.email}\nBranch: ${branch}\nProject: ${project.name} (${project.framework})\n\nConnecting to VPS…`,
    })
    if (!claim.ok) {
      const mins = Math.round(claim.existing.ageMs / 60000)
      return NextResponse.json(
        {
          error:
            `A deployment is already running for this project (started ${mins} ` +
            `minute${mins === 1 ? '' : 's'} ago). Wait for it to finish, or ` +
            `open it to watch the progress.`,
          code: 'deploy_in_progress',
          deploymentId: claim.existing.id,
          startedAt: claim.existing.createdAt,
        },
        { status: 409 }
      )
    }
    const deployment = { id: claim.deploymentId, createdAt: claim.createdAt }

    // Fire-and-forget the real deploy so the HTTP response returns
    // immediately. The deployer updates the Deployment row's status + buildLog
    // as it progresses, so the UI can poll /api/deployments/[id]/status for
    // live progress. On failure the deployer marks the Deployment 'failed'
    // and decides the Project status itself (it keeps a running site's
    // status when the failure happened before the container was replaced).
    void deployProject({
      projectId: project.id,
      deploymentId: deployment.id,
      onLog: (msg) => console.log(`[deploy ${deployment.id.slice(0, 8)}] ${msg}`),
    }).catch((err) =>
      recordDeployCrash({
        projectId: project.id,
        deploymentId: deployment.id,
        previousStatus: project.status,
        error: err,
      })
    )

    // Audit project deploy
    await logAudit({
      userId: decoded.userId,
      action: 'project.deploy',
      resource: 'project',
      resourceId: project.id,
      req: request,
      metadata: {
        name: project.name,
        framework: project.framework,
        deploymentId: deployment.id,
        branch,
      },
    })

    // Auto-provision an uptime monitor for the deployed URL so the user gets
    // visibility into the new deployment without manual setup. Skip if one
    // already exists for this project + URL (e.g. on redeploy).
    // Only for a site with a real domain: there is no platform address.
    const monitorUrl = siteUrl(project)
    if (monitorUrl) try {
      const existing = await db.uptimeMonitor.findFirst({
        where: { projectId: project.id, url: monitorUrl },
        select: { id: true },
      })
      if (!existing) {
        await createMonitor(project.id, monitorUrl, 60)
      }
    } catch (err) {
      // Monitoring is best-effort - never fail a deploy because of it.
      console.error('[deploy] Auto-create monitor failed:', err)
    }

    return NextResponse.json(
      {
        deployment: {
          id: deployment.id,
          projectId: project.id,
          status: 'building',
          deployUrl: siteUrl(project),
          triggeredBy: 'user',
          branch,
          createdAt: deployment.createdAt,
        },
        message: 'Deployment started',
      },
      { status: 201 }
    )
  } catch (error) {
    console.error('Deploy error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
