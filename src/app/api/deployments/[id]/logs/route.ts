import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { publicUrlOrNull } from '@/lib/site-address'
import { logScrubberFor } from '@/lib/log-scrub'
import { isAdmin } from '@/lib/security'
import { effectiveRunStatus } from '@/lib/deploy-history'

export async function GET(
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

    const deployment = await db.deployment.findUnique({
      where: { id },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            framework: true,
          },
        },
      },
    })

    if (!deployment) {
      return NextResponse.json(
        { error: 'Deployment not found' },
        { status: 404 }
      )
    }

    const access = await requireProjectAccess(decoded, deployment.projectId, 'view')
    if (!access.ok) return access.response
    const scrub = await logScrubberFor(deployment.projectId, isAdmin(decoded.role))
    // An older 'live' row with a newer live run of the same site was replaced.
    const status = await effectiveRunStatus(deployment)

    return NextResponse.json({
      deployment: {
        id: deployment.id,
        projectId: deployment.projectId,
        commit: deployment.commit,
        branch: deployment.branch,
        status,
        buildLog: scrub(deployment.buildLog),
        deployUrl: publicUrlOrNull(deployment.deployUrl),
        duration: deployment.duration,
        triggeredBy: deployment.triggeredBy,
        createdAt: deployment.createdAt,
        updatedAt: deployment.updatedAt,
        project: { id: deployment.project.id, name: deployment.project.name, framework: deployment.project.framework },
      },
      logs: scrub(deployment.buildLog) || 'No build logs available',
    })
  } catch (error) {
    console.error('Get deployment logs error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
