import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { getBranches } from '@/lib/github'
import { isSafeGitBranch } from '@/lib/vps/deploy-safety'
import { githubTokenKind, readIntegrationToken, toSafeIntegration } from '@/lib/github-token'
import { updateLinkedProject } from '@/lib/github-deploy-link'

/**
 * PATCH /api/github/[id]
 *
 * Save the auto-deploy switch and the deploy branch of a repository
 * connection. Body: { autoDeploy?: boolean, branch?: string }.
 *
 * The change is mirrored onto the website (Project.autoDeploy and
 * Project.sourceBranch) when the website deploys from this repository, since
 * those are the fields the deployer and the auto-deploy sweep read.
 *
 * Only the owner of the connection may change it (404 otherwise, so ids of
 * other customers' connections are not confirmed).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const token = extractTokenFromHeader(req.headers.get('authorization'))
    if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const payload = await verifyTokenFresh(token)
    if (!payload) return NextResponse.json({ error: 'Invalid token' }, { status: 401 })

    const { id } = await params
    const integration = await db.githubIntegration.findUnique({ where: { id } })
    if (!integration || integration.userId !== payload.userId) {
      return NextResponse.json({ error: 'Integration not found' }, { status: 404 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A JSON body is required' }, { status: 400 })
    }
    const data: { autoDeploy?: boolean; branch?: string } = {}

    if ('autoDeploy' in body) {
      if (typeof body.autoDeploy !== 'boolean') {
        return NextResponse.json({ error: 'autoDeploy must be true or false' }, { status: 400 })
      }
      data.autoDeploy = body.autoDeploy
    }

    if ('branch' in body) {
      const branch = typeof body.branch === 'string' ? body.branch.trim() : ''
      if (!isSafeGitBranch(branch)) {
        return NextResponse.json({ error: 'That branch name is not valid.' }, { status: 400 })
      }
      // With a real token, confirm the branch exists so auto-deploy does not
      // silently watch a ref that is not there.
      const ghToken = await readIntegrationToken(integration)
      const [owner, repo] = (integration.repoFullName || '').split('/')
      if (githubTokenKind(ghToken) === 'real' && owner && repo) {
        let names: string[] | null = null
        try {
          names = (await getBranches(ghToken, owner, repo)).map((b) => b.name)
        } catch {
          return NextResponse.json(
            { error: 'Could not reach GitHub to check the branch. Try again shortly.' },
            { status: 502 }
          )
        }
        // The list is capped at 100 branches; past that, trust the name.
        if (names.length < 100 && !names.includes(branch)) {
          return NextResponse.json(
            { error: `Branch "${branch}" was not found in ${integration.repoFullName}.` },
            { status: 400 }
          )
        }
      }
      data.branch = branch
    }

    if (Object.keys(data).length === 0) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
    }

    const updated = await db.githubIntegration.update({ where: { id }, data })
    const websiteUpdated = updated.projectId
      ? await updateLinkedProject({
          projectId: updated.projectId,
          repoFullName: updated.repoFullName,
          branch: data.branch,
          autoDeploy: data.autoDeploy,
        })
      : false

    return NextResponse.json({ integration: toSafeIntegration(updated), websiteUpdated })
  } catch (error) {
    console.error('GitHub integration update error:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
