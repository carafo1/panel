import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { updateLinkedProject } from '@/lib/github-deploy-link'

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization')
    const token = extractTokenFromHeader(authHeader)
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const payload = await verifyTokenFresh(token)
    if (!payload) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { projectId } = body

    if (typeof projectId !== 'string' || !projectId) {
      return NextResponse.json({ error: 'Project ID is required' }, { status: 400 })
    }

    // Find integration for the project
    const integration = await db.githubIntegration.findUnique({
      where: { projectId },
    })

    if (!integration) {
      return NextResponse.json({ error: 'No GitHub integration found for this project' }, { status: 404 })
    }

    if (integration.userId !== payload.userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })
    }

    await db.githubIntegration.delete({
      where: { id: integration.id },
    })
    // Stop the auto-deploy sweep for a website that followed this repository.
    // Its repo URL and token stay, so a manual redeploy still works.
    await updateLinkedProject({
      projectId,
      repoFullName: integration.repoFullName,
      autoDeploy: false,
    }).catch(() => false)

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('GitHub disconnect error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
