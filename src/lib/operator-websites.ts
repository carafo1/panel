/**
 * Operator console: every customer's websites in one list, and the detail
 * aggregate behind the website page.
 *
 * Read-only. Actions live in lib/operator-website-actions.ts and go through
 * the same deployer / backup functions the customer's own buttons use.
 *
 * Only production sites are listed: a staging copy is a child of its live
 * site (lib/staging.ts) and shows on that site's page instead.
 */
import type { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { isBackupRunning } from '@/lib/vps/backups'
import { siteHostname } from '@/lib/site-address'
import { withReplacedRuns } from '@/lib/site-type'

export const WEBSITE_STATUSES = ['running', 'stopped', 'error', 'suspended', 'deploying', 'creating'] as const
export type WebsiteSort = 'created_desc' | 'created_asc' | 'name_asc' | 'deployed_desc' | 'owner_asc'
export const WEBSITE_SORTS: WebsiteSort[] = ['created_desc', 'created_asc', 'name_asc', 'deployed_desc', 'owner_asc']

/** Subscription statuses that still mean "this customer has a plan". */
const LIVE_SUB = ['active', 'trialing', 'past_due', 'suspended']

export interface WebsiteListQuery {
  q?: string
  status?: string
  framework?: string
  /** A server id, or 'none' for sites not placed on a server. */
  serverId?: string
  ownerId?: string
  sort?: WebsiteSort
  page?: number
  pageSize?: number
}

function orderBy(sort: WebsiteSort | undefined): Prisma.ProjectOrderByWithRelationInput[] {
  switch (sort) {
    case 'created_asc':
      return [{ createdAt: 'asc' }]
    case 'name_asc':
      return [{ name: 'asc' }, { createdAt: 'desc' }]
    case 'deployed_desc':
      return [{ lastDeployedAt: 'desc' }, { createdAt: 'desc' }]
    case 'owner_asc':
      return [{ user: { email: 'asc' } }, { createdAt: 'desc' }]
    default:
      return [{ createdAt: 'desc' }]
  }
}

export function websiteWhere(query: WebsiteListQuery): Prisma.ProjectWhereInput {
  const and: Prisma.ProjectWhereInput[] = [{ environment: 'production' }]
  const q = (query.q || '').trim().slice(0, 100)
  if (q) {
    const lower = q.toLowerCase()
    and.push({
      OR: [
        { name: { contains: q } },
        { slug: { contains: lower } },
        { subdomain: { contains: lower } },
        { customDomain: { contains: lower } },
        { websiteDomains: { some: { domain: { contains: lower } } } },
        { user: { email: { contains: lower } } },
      ],
    })
  }
  if (query.status && (WEBSITE_STATUSES as readonly string[]).includes(query.status)) {
    // "deploying" covers every in-progress build state.
    and.push(query.status === 'deploying' ? { status: { in: ['deploying', 'building'] } } : { status: query.status })
  }
  if (query.framework) and.push({ framework: query.framework.slice(0, 40) })
  if (query.serverId) and.push(query.serverId === 'none' ? { serverId: null } : { serverId: query.serverId })
  if (query.ownerId) and.push({ userId: query.ownerId })
  return { AND: and }
}

/** Live hosting plan names per owner (email-hosting plans left out). */
async function hostingPlansFor(userIds: string[]) {
  if (!userIds.length) return new Map<string, Array<{ name: string; status: string }>>()
  const subs = await db.subscription.findMany({
    where: { userId: { in: userIds }, status: { in: LIVE_SUB } },
    orderBy: { createdAt: 'desc' },
    select: { userId: true, status: true, plan: { select: { name: true, planType: true } } },
  })
  const map = new Map<string, Array<{ name: string; status: string }>>()
  for (const s of subs) {
    if (!s.plan || s.plan.planType === 'email') continue
    const list = map.get(s.userId) ?? []
    list.push({ name: s.plan.name, status: s.status })
    map.set(s.userId, list)
  }
  return map
}

export async function listWebsites(query: WebsiteListQuery) {
  const pageSize = Math.min(Math.max(query.pageSize || 25, 1), 100)
  const page = Math.max(query.page || 1, 1)
  const where = websiteWhere(query)

  const [total, rows] = await Promise.all([
    db.project.count({ where }),
    db.project.findMany({
      where,
      orderBy: orderBy(query.sort),
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        name: true,
        status: true,
        framework: true,
        stack: true,
        deploymentMethod: true,
        deploymentSource: true,
        sourceProvider: true,
        repoUrl: true,
        subdomain: true,
        customDomain: true,
        websiteDomains: { select: { domain: true, isPrimary: true, verified: true } },
        sslEnabled: true,
        sslCertStatus: true,
        sslCertExpiry: true,
        lastDeployedAt: true,
        resourceRamMB: true,
        resourceStorageGB: true,
        resourceCpuCores: true,
        createdAt: true,
        user: { select: { id: true, name: true, email: true, status: true } },
        server: { select: { id: true, name: true } },
      },
    }),
  ])

  const ids = rows.map((r) => r.id)
  const [deploys, backups, plans] = await Promise.all([
    Promise.all(
      ids.map((id) =>
        db.deployment.findFirst({
          where: { projectId: id },
          orderBy: { createdAt: 'desc' },
          select: { projectId: true, status: true, createdAt: true },
        })
      )
    ),
    Promise.all(
      ids.map((id) =>
        db.websiteBackup.findFirst({
          where: { projectId: id },
          orderBy: { createdAt: 'desc' },
          select: { projectId: true, status: true, createdAt: true },
        })
      )
    ),
    hostingPlansFor([...new Set(rows.map((r) => r.user.id))]),
  ])
  const lastDeploy = new Map(deploys.filter((d) => d).map((d) => [d!.projectId, d!]))
  const lastBackup = new Map(backups.filter((b) => b).map((b) => [b!.projectId, b!]))

  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    websites: rows.map((p) => {
      const d = lastDeploy.get(p.id)
      const b = lastBackup.get(p.id)
      return {
        id: p.id,
        name: p.name,
        // The real public domain, or null: `subdomain` is an internal key
        // that names nothing public (lib/site-address).
        address: siteHostname(p),
        customDomain: p.customDomain,
        status: p.status,
        framework: p.framework,
        stack: p.stack,
        deploymentMethod: p.deploymentMethod,
        deploymentSource: p.deploymentSource,
        sourceProvider: p.sourceProvider,
        repoUrl: p.repoUrl,
        owner: p.user,
        server: p.server,
        plans: plans.get(p.user.id) ?? [],
        resources: {
          ramMB: p.resourceRamMB,
          storageGB: p.resourceStorageGB,
          cpuCores: p.resourceCpuCores,
        },
        ssl: { enabled: p.sslEnabled, status: p.sslCertStatus, expiresAt: p.sslCertExpiry },
        lastDeploy: d ? { status: d.status, at: d.createdAt } : p.lastDeployedAt ? { status: 'live', at: p.lastDeployedAt } : null,
        lastBackup: b ? { status: b.status, at: b.createdAt, failed: b.status === 'failed' } : null,
        createdAt: p.createdAt,
      }
    }),
  }
}

/** Filter choices: frameworks in use and every server. */
export async function websiteFacets() {
  const [frameworks, servers] = await Promise.all([
    db.project.groupBy({ by: ['framework'], where: { environment: 'production' }, _count: { _all: true } }),
    db.server.findMany({ select: { id: true, name: true, status: true }, orderBy: { name: 'asc' } }),
  ])
  return {
    frameworks: frameworks.map((f) => ({ id: f.framework, count: f._count._all })).sort((a, b) => a.id.localeCompare(b.id)),
    servers,
  }
}

/** Audit metadata, parsed and trimmed for display (never the raw blob). */
export function safeAuditMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>).slice(0, 12)) {
      if (/password|secret|token|key/i.test(k)) continue
      out[k] = typeof v === 'string' ? v.slice(0, 200) : v
    }
    return out
  } catch {
    return null
  }
}

/**
 * Everything about one website for the operator's website page (no live
 * server calls: those are separate, see liveWebsiteState). Null when the
 * project does not exist.
 */
export async function websiteDetail(id: string) {
  const p = await db.project.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      framework: true,
      stack: true,
      runtime: true,
      runtimeVersion: true,
      deploymentMethod: true,
      deploymentSource: true,
      sourceProvider: true,
      repoUrl: true,
      sourceBranch: true,
      sourceCommit: true,
      subdomain: true,
      customDomain: true,
      sslEnabled: true,
      sslCertStatus: true,
      sslCertExpiry: true,
      containerName: true,
      deployPath: true,
      lastDeployedAt: true,
      resourceRamMB: true,
      resourceStorageGB: true,
      resourceCpuCores: true,
      environment: true,
      parentProjectId: true,
      createdAt: true,
      updatedAt: true,
      user: { select: { id: true, name: true, email: true, status: true, role: true } },
      server: { select: { id: true, name: true, ip: true, status: true, healthStatus: true, region: true } },
      deployments: {
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, status: true, branch: true, commit: true, triggeredBy: true, duration: true, createdAt: true },
      },
      websiteBackups: {
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true, filename: true, sizeBytes: true, status: true, type: true, note: true, createdAt: true,
          offsiteStatus: true, offsiteAt: true, offsiteBytes: true, offsiteError: true, localPresent: true,
        },
      },
      websiteDomains: {
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        select: {
          id: true, domain: true, isPrimary: true, verified: true, verifiedAt: true, sslEnabled: true, sslStatus: true,
          connectionMethod: true, lastCheckedAt: true, lastCheckError: true,
        },
      },
      domains: { select: { id: true, name: true, status: true, provider: true, expiresAt: true } },
      monitors: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, url: true, enabled: true, intervalSec: true, lastStatus: true, lastCheckedAt: true, uptimePct: true,
          checks: { orderBy: { checkedAt: 'desc' }, take: 20, select: { status: true, responseTime: true, statusCode: true, checkedAt: true } },
        },
      },
    },
  })
  if (!p) return null

  const [audit, plans, backupRunning, staging, firstDeployment] = await Promise.all([
    db.auditLog.findMany({
      where: { resource: 'project', resourceId: id },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: { id: true, action: true, status: true, metadata: true, createdAt: true, user: { select: { email: true, role: true } } },
    }),
    hostingPlansFor([p.user.id]),
    isBackupRunning(id).catch(() => false),
    db.project.findFirst({ where: { parentProjectId: id }, select: { id: true, name: true, status: true, subdomain: true } }),
    // The site's first run: a managed WordPress site's install (lib/site-type).
    db.deployment.findFirst({ where: { projectId: id }, orderBy: { createdAt: 'asc' }, select: { id: true } }),
  ])

  // Why is it suspended? The latest operator suspension, if that is how it
  // got there (an account or billing suspension has no per-site entry).
  const suspension =
    p.status === 'suspended'
      ? audit.find((a) => a.action === 'admin.website.suspend') ?? null
      : null

  const { websiteBackups, ...rest } = p
  return {
    website: {
      ...rest,
      // The real public domain, or null (never the internal subdomain key).
      address: siteHostname(p),
      plans: plans.get(p.user.id) ?? [],
      firstDeploymentId: firstDeployment?.id ?? null,
      // Only the newest successful run is live; older ones read as replaced.
      deployments: withReplacedRuns(p.deployments),
    },
    // sizeBytes is a BigInt column; JSON cannot carry a bigint.
    backups: websiteBackups.map((b) => ({ ...b, sizeBytes: Number(b.sizeBytes), offsiteBytes: b.offsiteBytes == null ? null : Number(b.offsiteBytes) })),
    backupRunning,
    staging,
    suspension: suspension
      ? { at: suspension.createdAt, by: suspension.user?.email ?? null, reason: (safeAuditMeta(suspension.metadata)?.reason as string) ?? null }
      : null,
    audit: audit.map((a) => ({
      id: a.id,
      action: a.action,
      status: a.status,
      actor: a.user?.email ?? null,
      actorIsOperator: a.user?.role === 'admin' || a.user?.role === 'super_admin',
      at: a.createdAt,
      metadata: safeAuditMeta(a.metadata),
    })),
  }
}
