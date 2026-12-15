import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { accessibleProjectsWhere, requireProjectAccess } from '@/lib/project-access'
import { canDeployFromGit, PIPELINE_NOT_GIT_MESSAGE } from '@/lib/site-type'
import { PIPELINE_SITE_SELECT, projectCanRunPipelines } from '@/lib/pipeline-runner'

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const pipelines = await db.pipeline.findMany({
      // Pipelines of every project the caller can see (own + team projects).
      where: { project: accessibleProjectsWhere(decoded.userId) },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            slug: true,
            ...PIPELINE_SITE_SELECT,
          },
        },
        runs: {
          orderBy: { startedAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({
      pipelines: pipelines.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        projectId: p.projectId,
        stages: p.stages,
        status: p.status,
        triggerBranch: p.triggerBranch,
        triggerEvents: p.triggerEvents,
        lastRunAt: p.lastRunAt?.toISOString() || null,
        lastRunStatus: p.lastRunStatus,
        project: { id: p.project.id, name: p.project.name, slug: p.project.slug, framework: p.project.framework },
        // Existing pipelines on a site that is not deployed from Git stay
        // listed (nothing is deleted) but never run; the UI says why.
        canRun: canDeployFromGit(p.project),
        blockedReason: canDeployFromGit(p.project) ? null : PIPELINE_NOT_GIT_MESSAGE,
        lastRun: p.runs[0]
          ? {
              id: p.runs[0].id,
              status: p.runs[0].status,
              trigger: p.runs[0].trigger,
              startedAt: p.runs[0].startedAt.toISOString(),
              duration: p.runs[0].duration,
            }
          : null,
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
      })),
    })
  } catch (error) {
    console.error('List pipelines error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

export async function POST(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { name, projectId, description, stages, triggerBranch, triggerEvents } = body

    if (!name || !projectId) {
      return NextResponse.json(
        { error: 'Name and projectId are required' },
        { status: 400 }
      )
    }

    // Verify the user may configure the project (owner, team developer+, admin)
    const access = await requireProjectAccess(decoded, String(projectId), 'configure')
    if (!access.ok) return access.response

    // Same rule as the GitHub panel: only a site deployed from Git can have a
    // pipeline. Anywhere else it would be a setting nothing obeys.
    if (!(await projectCanRunPipelines(String(projectId)))) {
      return NextResponse.json(
        { error: PIPELINE_NOT_GIT_MESSAGE, code: 'pipeline_site_not_git' },
        { status: 409 }
      )
    }

    // Validate stages is a valid JSON array
    let stagesJson: string
    if (stages) {
      if (typeof stages === 'string') {
        try {
          const parsed = JSON.parse(stages)
          if (!Array.isArray(parsed)) {
            return NextResponse.json(
              { error: 'Stages must be a JSON array' },
              { status: 400 }
            )
          }
          stagesJson = stages
        } catch {
          return NextResponse.json(
            { error: 'Invalid stages JSON format' },
            { status: 400 }
          )
        }
      } else if (Array.isArray(stages)) {
        stagesJson = JSON.stringify(stages)
      } else {
        return NextResponse.json(
          { error: 'Stages must be a JSON array' },
          { status: 400 }
        )
      }
    } else {
      stagesJson = JSON.stringify([
        { name: 'Build', type: 'build', config: { command: 'npm run build' }, order: 0 },
        { name: 'Test', type: 'test', config: { command: 'npm test' }, order: 1 },
        { name: 'Deploy', type: 'deploy', config: { command: 'npm run deploy' }, order: 2 },
      ])
    }

    // Validate triggerEvents
    let triggerEventsJson: string
    if (triggerEvents) {
      if (typeof triggerEvents === 'string') {
        triggerEventsJson = triggerEvents
      } else if (Array.isArray(triggerEvents)) {
        triggerEventsJson = JSON.stringify(triggerEvents)
      } else {
        triggerEventsJson = JSON.stringify(['push'])
      }
    } else {
      triggerEventsJson = JSON.stringify(['push'])
    }

    const pipeline = await db.pipeline.create({
      data: {
        // Pipeline.userId is the project OWNER, not whoever created it.
        userId: access.ownerId,
        projectId,
        name,
        description: description || null,
        stages: stagesJson,
        status: 'draft',
        triggerBranch: triggerBranch || 'main',
        triggerEvents: triggerEventsJson,
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
    })

    return NextResponse.json({
      pipeline: {
        id: pipeline.id,
        name: pipeline.name,
        description: pipeline.description,
        projectId: pipeline.projectId,
        stages: pipeline.stages,
        status: pipeline.status,
        triggerBranch: pipeline.triggerBranch,
        triggerEvents: pipeline.triggerEvents,
        project: pipeline.project,
        createdAt: pipeline.createdAt.toISOString(),
        updatedAt: pipeline.updatedAt.toISOString(),
      },
    }, { status: 201 })
  } catch (error) {
    console.error('Create pipeline error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
