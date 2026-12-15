import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { isAdmin } from '@/lib/security'
import { accessibleProjectsWhere } from '@/lib/project-access'
import { siteHostname, publicUrlOrNull } from '@/lib/site-address'
import { hostingLocationLabel } from '@/lib/hosting-location'

export async function GET(request: Request) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    // ── Parse query params: search, status, framework, sort ────────────
    const { searchParams } = new URL(request.url)
    const search = (searchParams.get('search') || '').trim().toLowerCase()
    const status = (searchParams.get('status') || 'all').toLowerCase()
    const framework = (searchParams.get('framework') || 'all').toLowerCase()
    const sort = (searchParams.get('sort') || 'created').toLowerCase()

    // Build the Prisma `where` clause
    // Own projects plus those shared with any team the user belongs to.
    const where: {
      AND: Array<Record<string, unknown>>
    } = {
      // Staging copies are managed from their live site's Staging tab.
      AND: [accessibleProjectsWhere(decoded.userId), { environment: 'production' }],
    }

    if (search) {
      // SQLite doesn't support mode: 'insensitive' so we use contains with
      // a case-normalized comparison. We OR across name / slug / domains /
      // framework (never the internal subdomain, which is not an address).
      where.AND.push({
        OR: [
          { name: { contains: search } },
          { slug: { contains: search } },
          { customDomain: { contains: search } },
          { websiteDomains: { some: { domain: { contains: search } } } },
          { description: { contains: search } },
          { framework: { contains: search } },
        ],
      })
    }

    if (status && status !== 'all') {
      where.AND.push({ status })
    }

    if (framework && framework !== 'all') {
      where.AND.push({ framework })
    }

    // Build the orderBy clause
    let orderBy: Record<string, 'asc' | 'desc'> = { createdAt: 'desc' }
    if (sort === 'name') {
      orderBy = { name: 'asc' }
    } else if (sort === 'created') {
      orderBy = { createdAt: 'desc' }
    } else if (sort === 'updated') {
      orderBy = { updatedAt: 'desc' }
    } else if (sort === 'deployed') {
      // Sort by most recent deployment — we'll post-process this in JS
      // because Prisma can't easily order by a relation aggregate.
      orderBy = { createdAt: 'desc' }
    }

    const projects = await db.project.findMany({
      where,
      include: {
        server: true,
        deployments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        // Never the transfer (EPP) code or registrar internals: this list goes to
        // everyone with view access, team members included.
        domains: { select: { id: true, name: true, status: true, expiresAt: true, autoRenew: true, emailHosted: true } },
        websiteDomains: { select: { domain: true, isPrimary: true, verified: true } },
        team: { select: { id: true, name: true } },
        _count: { select: { deployments: true } },
        // The newest backup that finished, so the dashboard can drop a failed
        // backup from Recent activity once a later one succeeded.
        websiteBackups: {
          where: { status: 'completed' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
      orderBy,
    })

    // ── Optional client-side sort by last deployed date ───────────────
    const userIsAdmin = isAdmin(decoded.role)
    let result = projects.map((p) => ({
      id: p.id,
      name: p.name,
      // The slug and the internal site key (`subdomain`) name nothing the
      // customer owns — admins only.
      ...(userIsAdmin ? { slug: p.slug, subdomain: p.subdomain } : {}),
      description: p.description,
      framework: p.framework,
      stack: p.stack,
      // What kind of site this is (lib/site-type): a managed WordPress site
      // is installed and has its settings applied; a coded app is deployed.
      deploymentMethod: p.deploymentMethod,
      deploymentSource: p.deploymentSource,
      sourceProvider: p.sourceProvider,
      repoUrl: p.repoUrl,
      status: p.status,
      customDomain: p.customDomain,
      // The public address: the site's real domain, or null ("No domain
      // connected"). Clients must use this, never `subdomain`.
      address: siteHostname(p),
      // A domain attached but still waiting for DNS verification.
      pendingDomain: siteHostname(p)
        ? null
        : p.websiteDomains.find((d) => !d.verified && d.isPrimary)?.domain ??
          p.websiteDomains.find((d) => !d.verified)?.domain ??
          null,
      sslEnabled: p.sslEnabled,
      autoDeploy: p.autoDeploy,
      // SECURITY: hide Docker container internals from non-admin customers.
      // These fields aid attackers if a customer account is compromised.
      ...(userIsAdmin
        ? {
            containerId: p.containerId,
            containerName: p.containerName,
            externalPort: p.externalPort,
          }
        : {}),
      sslCertStatus: p.sslCertStatus,
      lastDeployedAt: p.lastDeployedAt?.toISOString() ?? null,
      // SECURITY: customers get neither the server IP nor its internal name
      // ("local", "netcup-2"): only the region and a friendly label.
      server: p.server
        ? {
            id: p.server.id,
            ...(userIsAdmin ? { name: p.server.name, ip: p.server.ip } : {}),
            region: p.server.region,
            label: hostingLocationLabel(p.server),
          }
        : null,
      lastBackupAt: p.websiteBackups[0]?.createdAt.toISOString() ?? null,
      // A summary only — the full row carried the raw build log (container
      // names, server paths) into every customer's website list.
      lastDeployment: p.deployments[0]
        ? {
            id: p.deployments[0].id,
            status: p.deployments[0].status,
            branch: p.deployments[0].branch,
            commit: p.deployments[0].commit,
            triggeredBy: p.deployments[0].triggeredBy,
            duration: p.deployments[0].duration,
            createdAt: p.deployments[0].createdAt,
            updatedAt: p.deployments[0].updatedAt,
            deployUrl: publicUrlOrNull(p.deployments[0].deployUrl),
            // The site's only run so far: a managed site's install.
            isFirstRun: p._count.deployments === 1,
          }
        : null,
      domains: p.domains,
      // Shared projects are labelled so members can tell them from their own.
      team: p.team ? { id: p.team.id, name: p.team.name } : null,
      ownedByMe: p.userId === decoded.userId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    }))

    if (sort === 'deployed') {
      result = result.sort((a, b) => {
        const aTime = a.lastDeployment
          ? new Date(a.lastDeployment.createdAt).getTime()
          : 0
        const bTime = b.lastDeployment
          ? new Date(b.lastDeployment.createdAt).getTime()
          : 0
        return bTime - aTime
      })
    }

    return NextResponse.json({
      projects: result,
      total: result.length,
      filters: { search, status, framework, sort },
    })
  } catch (error) {
    console.error('List hosting error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
