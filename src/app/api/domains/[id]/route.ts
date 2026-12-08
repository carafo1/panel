import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { isAdmin } from '@/lib/security'
import { domainMode, isRegistrarManaged } from '@/lib/domain-ownership'
import { externalDomainStatus, externalDomainSetup } from '@/lib/connect-external-domain'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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
    const userIsAdmin = isAdmin(decoded.role)

    const { id } = await params

    const domain = await db.domain.findFirst({
      where: { id, userId: decoded.userId },
      include: {
        dnsRecords: {
          orderBy: { createdAt: 'asc' },
        },
        project: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
        verification: true,
      },
    })

    if (!domain) {
      return NextResponse.json(
        { error: 'Domain not found' },
        { status: 404 }
      )
    }

    const managed = isRegistrarManaged(domain)

    // The real connection state, observed by the worker from live DNS. For an
    // external domain this is the only trustworthy status we have — the stored
    // `status` column was written once at creation and never revalidated.
    const conn = await db.websiteDomain.findUnique({
      where: { domain: domain.name },
      select: {
        verified: true,
        sslStatus: true,
        zoneCreated: true,
        connectionMethod: true,
        lastCheckError: true,
        lastCheckedAt: true,
      },
    })

    // Next steps for a domain registered elsewhere: delegate to our
    // nameservers (or point an A record) and the TXT challenge.
    const setup = managed ? null : await externalDomainSetup(decoded.userId, domain.name)

    return NextResponse.json({
      domain: {
        id: domain.id,
        name: domain.name,
        status: managed ? domain.status : externalDomainStatus(domain, conn),
        connection: conn
          ? {
              verified: conn.verified,
              sslStatus: conn.sslStatus,
              zoneCreated: conn.zoneCreated,
              method: conn.connectionMethod,
              lastError: conn.lastCheckError,
              lastCheckedAt: conn.lastCheckedAt,
            }
          : null,
        // Whether we hold this at the registrar, or it is registered elsewhere
        // and merely pointed here. Gates every registrar-only control.
        mode: domainMode(domain),
        // SECURITY: hide Dynadot brand + external ID from non-admin customers.
        // Only claim to be the registrar for domains we genuinely hold.
        registrar: userIsAdmin ? domain.registrar : managed ? 'apsamo' : 'external',
        provider: userIsAdmin ? domain.provider : managed ? 'apsamo' : 'external',
        ...(userIsAdmin ? { externalId: domain.externalId } : {}),
        registeredAt: domain.registeredAt,
        // Registrar-held facts — null for external domains, where these columns
        // are schema defaults rather than anything we observed.
        expiresAt: managed ? domain.expiresAt : null,
        autoRenew: managed ? domain.autoRenew : null,
        whoisPrivacy: managed ? domain.whoisPrivacy : null,
        locked: managed ? domain.locked : null,
        nameservers: domain.nameservers ? JSON.parse(domain.nameservers) : [],
        project: domain.project,
        dnsRecords: domain.dnsRecords,
        verification: domain.verification
          ? {
              verified: domain.verification.verified,
              verifiedAt: domain.verification.verifiedAt,
              code: domain.verification.verificationCode,
              createdAt: domain.verification.createdAt,
            }
          : null,
        setup,
        createdAt: domain.createdAt,
        updatedAt: domain.updatedAt,
      },
    })
  } catch (error) {
    console.error('Get domain error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

    const { id } = await params

    // Find the domain and verify ownership
    const domain = await db.domain.findFirst({
      where: { id, userId: decoded.userId },
    })

    if (!domain) {
      return NextResponse.json(
        { error: 'Domain not found' },
        { status: 404 }
      )
    }

    const domainName = domain.name
    const domainStatus = domain.status

    // A domain registered through us is a paid registration with a renewal
    // cycle: removing its row would orphan it at the registrar. It leaves by
    // transfer (Security tab → auth code), never by deletion here.
    if (isRegistrarManaged(domain)) {
      return NextResponse.json(
        {
          error: 'This domain is registered through us and cannot be removed. To move it elsewhere, unlock it and transfer it with its auth code.',
          code: 'registrar_managed',
        },
        { status: 409 }
      )
    }

    // A website still serving the name (or a subdomain of it) would keep
    // using it; detach it there first so nothing goes offline by surprise.
    const inUse = await db.websiteDomain.findFirst({
      where: {
        OR: [{ domain: domainName }, { domain: { endsWith: `.${domainName}` } }],
        project: { userId: decoded.userId },
      },
      select: { domain: true, project: { select: { name: true } } },
    })
    const legacyUse = inUse
      ? null
      : await db.project.findFirst({
          where: {
            userId: decoded.userId,
            OR: [{ customDomain: domainName }, { customDomain: { endsWith: `.${domainName}` } }],
          },
          select: { name: true, customDomain: true },
        })
    if (inUse || legacyUse) {
      const site = inUse?.project.name ?? legacyUse?.name
      const host = inUse?.domain ?? legacyUse?.customDomain
      return NextResponse.json(
        {
          error: `${host} is used by your website ${site}. Remove it from that website's Domains & SSL page first.`,
          code: 'domain_in_use',
        },
        { status: 409 }
      )
    }
    const mailboxes = await db.emailMailbox.count({ where: { domainId: id } })
    if (domain.emailHosted || mailboxes > 0) {
      return NextResponse.json(
        { error: 'This domain has email hosted on it. Remove its email service first.', code: 'email_hosted' },
        { status: 409 }
      )
    }

    // DNS drafts, the challenge and nameserver rows cascade with the row.
    await db.domain.delete({ where: { id } })

    // Audit domain deletion
    await logAudit({
      userId: decoded.userId,
      action: 'domain.delete',
      resource: 'domain',
      resourceId: id,
      req: request,
      metadata: {
        name: domainName,
        previousStatus: domainStatus,
        projectId: domain.projectId,
      },
    })

    return NextResponse.json({
      message: 'Domain deleted successfully',
      domain: { id, name: domainName },
    })
  } catch (error) {
    console.error('Delete domain error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
