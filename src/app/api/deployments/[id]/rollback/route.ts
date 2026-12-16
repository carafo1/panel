import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { logAudit } from '@/lib/audit'
import { startRollback } from '@/lib/deploy-rollback'
import { shortCommit } from '@/lib/site-type'

/**
 * POST /api/deployments/[id]/rollback
 *
 * Rebuilds and releases the exact commit of an earlier, replaced deployment
 * (lib/deploy-rollback). The work runs in the background through the normal
 * deployer with a commit override; the answer (202) names the new deployment
 * so the UI can show its progress like any other deploy.
 *
 * Refused for WordPress / managed sites, sites not deployed from Git, a
 * deployment without a commit or that is not a replaced one, a suspended site
 * and while another deployment of the site runs. Needs the 'deploy'
 * permission. Auto-deploy is paused (with a visible note) so the branch head
 * does not immediately replace the rollback.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    if (!token) return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
    const decoded = await verifyTokenFresh(token)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })

    const { id } = await params
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return NextResponse.json({ error: 'Deployment not found' }, { status: 404 })
    }

    const deployment = await db.deployment.findUnique({ where: { id }, select: { id: true, projectId: true } })
    if (!deployment) return NextResponse.json({ error: 'Deployment not found' }, { status: 404 })

    const access = await requireProjectAccess(decoded, deployment.projectId, 'deploy')
    if (!access.ok) return access.response

    const started = await startRollback({
      deploymentId: deployment.id,
      actorEmail: decoded.email,
      ownerId: access.ownerId,
      onFinished: async (ok) => {
        await logAudit({
          userId: decoded.userId,
          action: 'project.deployment.rollback_result',
          resource: 'project',
          resourceId: deployment.projectId,
          status: ok ? 'success' : 'failure',
          impersonatedBy: decoded.impersonatedBy ?? null,
          metadata: { targetDeploymentId: deployment.id },
        }).catch(() => {})
      },
    })

    if (!started.ok) {
      // Refusals are recorded too: someone tried to change what is live.
      await logAudit({
        userId: decoded.userId,
        action: 'project.deployment.rollback',
        resource: 'project',
        resourceId: deployment.projectId,
        req: request,
        status: 'failure',
        metadata: { targetDeploymentId: deployment.id, code: started.code },
      }).catch(() => {})
      return NextResponse.json({ error: started.error, code: started.code }, { status: started.status })
    }

    await logAudit({
      userId: decoded.userId,
      action: 'project.deployment.rollback',
      resource: 'project',
      resourceId: deployment.projectId,
      req: request,
      metadata: {
        targetDeploymentId: started.targetDeploymentId,
        deploymentId: started.deploymentId,
        commit: started.commit,
        branch: started.branch,
        autoDeployPaused: started.autoDeployPaused,
      },
    }).catch(() => {})

    const short = shortCommit(started.commit)
    return NextResponse.json(
      {
        deployment: {
          id: started.deploymentId,
          projectId: deployment.projectId,
          status: 'building',
          commit: started.commit,
          branch: started.branch,
          triggeredBy: 'rollback',
          createdAt: started.createdAt,
        },
        autoDeployPaused: started.autoDeployPaused,
        message: started.autoDeployPaused
          ? `Rolling back to ${short}. Auto-deploy is paused so new commits do not replace it; turn it back on in the website's settings when you are ready.`
          : `Rolling back to ${short}.`,
      },
      { status: 202 }
    )
  } catch (error) {
    console.error('Rollback deployment error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
