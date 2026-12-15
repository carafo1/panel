import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { accessibleProjectsWhere } from '@/lib/project-access'
import { publicUrlOrNull } from '@/lib/site-address'
import { runPurpose, withReplacedRuns } from '@/lib/site-type'

export async function GET(request: Request) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const rows = await db.deployment.findMany({
      // Deployments of every project the caller can see — their own and those
      // of every team they belong to.
      where: { project: accessibleProjectsWhere(decoded.userId) },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            customDomain: true,
            framework: true,
            stack: true,
            deploymentMethod: true,
            deploymentSource: true,
            sourceProvider: true,
            repoUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    })
    // Only the newest successful run of each site is "live"; older ones read
    // as replaced, even if written before the deployer marked them so.
    const deployments = withReplacedRuns(rows)

    // Each project's first run: a managed WordPress site's install. Every
    // deployment of every visible project is in this list, so the oldest one
    // per project is its first.
    const firstRun = new Map<string, { id: string; at: number }>()
    for (const d of deployments) {
      const at = d.createdAt.getTime()
      const cur = firstRun.get(d.projectId)
      if (!cur || at < cur.at) firstRun.set(d.projectId, { id: d.id, at })
    }

    return NextResponse.json({
      deployments: deployments.map((d) => ({
        id: d.id,
        projectId: d.projectId,
        commit: d.commit,
        branch: d.branch,
        status: d.status,
        deployUrl: publicUrlOrNull(d.deployUrl),
        duration: d.duration,
        triggeredBy: d.triggeredBy,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        // install | apply (managed WordPress) | deploy (coded app or Git).
        purpose: runPurpose(d.project, firstRun.get(d.projectId)?.id === d.id),
        project: { id: d.project.id, name: d.project.name, customDomain: d.project.customDomain, framework: d.project.framework },
      })),
    })
  } catch (error) {
    console.error('List deployments error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
