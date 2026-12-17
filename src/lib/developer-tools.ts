/**
 * Server side of lib/developer-sections: counts what decides whether the
 * customer's menu shows Deployments, GitHub, Pipelines and Webhooks.
 *
 * Four small queries, all scoped like the lists they stand for:
 *   - websites: every project the user can see (own + team), typed by
 *     lib/site-type usesDeployPipeline (only the few fields it reads)
 *   - pipelines: on those projects (as GET /api/pipelines lists them)
 *   - GitHub connections: the user's own, or on a project they can see
 *   - webhooks: the user's own (as GET /api/webhooks lists them)
 *   - traffic: whether any of those sites has recorded traffic (Analytics)
 */
import { db } from '@/lib/db'
import { accessibleProjectsWhere } from '@/lib/project-access'
import { usesDeployPipeline } from '@/lib/site-type'
import type { DeveloperToolsSummary } from '@/lib/developer-sections'

/**
 * The counts for a sign-in answer (password, 2FA code, backup code), so the
 * menu is right from the first render instead of showing every developer
 * section until /api/auth/me returns. Staff get null (they see everything),
 * as /api/auth/me does; so does a failed count, which the client reads as
 * "show everything".
 */
export async function signInDeveloperTools(user: { id: string; role: string | null }): Promise<DeveloperToolsSummary | null> {
  if (user.role === 'admin' || user.role === 'super_admin') return null
  return developerToolsSummary(user.id).catch(() => null)
}

export async function developerToolsSummary(userId: string): Promise<DeveloperToolsSummary> {
  const visible = accessibleProjectsWhere(userId)
  const [projects, pipelines, githubConnections, webhooks, traffic] = await Promise.all([
    db.project.findMany({
      where: visible,
      select: {
        deploymentMethod: true,
        stack: true,
        framework: true,
        deploymentSource: true,
        sourceProvider: true,
        repoUrl: true,
      },
    }),
    db.pipeline.count({ where: { project: visible } }),
    db.githubIntegration.count({ where: { OR: [{ userId }, { project: visible }] } }),
    db.webhook.count({ where: { userId } }),
    // Analytics shows once any of the sites has recorded traffic (access-log
    // totals, or events recorded through the API).
    db.siteTrafficHour
      .findFirst({ where: { project: visible }, select: { id: true } })
      .then((h) => h ?? db.analyticsEvent.findFirst({ where: { project: visible }, select: { id: true } })),
  ])
  return {
    pipelineSites: projects.filter((p) => usesDeployPipeline(p)).length,
    pipelines,
    githubConnections,
    webhooks,
    analyticsEvents: traffic ? 1 : 0,
  }
}
