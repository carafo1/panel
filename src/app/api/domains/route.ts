import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { isAdmin } from '@/lib/security'
import { domainMode, isRegistrarManaged } from '@/lib/domain-ownership'
import { logAudit } from '@/lib/audit'
import { rateLimit } from '@/lib/rate-limit'
import { connectExternalDomain, hostnameUseForNewSite, websiteOnlyZones, externalDomainStatus } from '@/lib/connect-external-domain'

export async function GET(request: Request) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }
    const userIsAdmin = isAdmin(decoded.role)

    // GET /api/domains?check=<hostname>: can a new website use it? Lets the
    // website wizard report "already in use" at the address step.
    const check = new URL(request.url).searchParams.get('check')
    if (check !== null) {
      const limited = rateLimit({ key: `domains-check:${decoded.userId}`, limit: 60, windowMs: 60_000 })
      if (!limited.success) {
        return NextResponse.json({ error: 'Too many checks. Wait a moment and try again.' }, { status: 429 })
      }
      return NextResponse.json(await hostnameUseForNewSite(decoded.userId, check))
    }

    const domains = await db.domain.findMany({
      where: { userId: decoded.userId },
      include: {
        dnsRecords: {
          orderBy: { createdAt: 'asc' },
        },
        project: {
          select: {
            id: true,
            name: true,
          },
        },
        verification: true,
      },
      orderBy: { createdAt: 'desc' },
    })

    // For an external domain, `Domain.status` is not evidence of anything — it
    // is whatever was written when the row was created, and nothing ever
    // revalidates it. The real connection state lives in WebsiteDomain, which
    // the worker updates every couple of minutes from actual DNS. Join it so we
    // can report what is true rather than what was once typed.
    const connections = await db.websiteDomain.findMany({
      where: { domain: { in: domains.map((d) => d.name) } },
      select: {
        domain: true,
        verified: true,
        sslStatus: true,
        zoneCreated: true,
        connectionMethod: true,
        lastCheckError: true,
        lastCheckedAt: true,
      },
    })
    const connectionByDomain = new Map(connections.map((c) => [c.domain, c]))

    // Domains the customer's own websites use that are not rows here yet (a
    // domain owned elsewhere, connected from a website). Listed so My Domains
    // shows every domain in use; "Manage DNS" turns one into a row via POST.
    const websiteZones = await websiteOnlyZones(decoded.userId, domains.map((d) => d.name))

    return NextResponse.json({
      domains: domains.map((d) => {
        const managed = isRegistrarManaged(d)
        const conn = connectionByDomain.get(d.name)
        return {
        id: d.id,
        name: d.name,
        // Managed domains carry a real registrar lifecycle. External ones do
        // not, so report their connection state instead of a stored string
        // that claims "active" for a domain still pointing somewhere else.
        status: managed ? d.status : externalDomainStatus(d, conn),
        // What the worker last observed, so the UI can explain the state
        // instead of asserting one.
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
        // Whether we actually hold this domain at the registrar, or the
        // customer registered it elsewhere and merely pointed it here. The UI
        // keys every registrar-only control off this.
        mode: domainMode(d),
        // SECURITY: hide the Dynadot brand from non-admin customers — show
        // "apsamo" as the registrar/provider instead. Admins see the real
        // values for debugging + support.
        //
        // Only claim to be the registrar for domains we genuinely hold.
        // Labelling an external domain "apsamo" is what made the panel look
        // like it owned domains registered at other providers.
        registrar: userIsAdmin ? d.registrar : managed ? 'apsamo' : 'external',
        provider: userIsAdmin ? d.provider : managed ? 'apsamo' : 'external',
        // SECURITY: hide the external/registrar order ID from non-admins
        ...(userIsAdmin ? { externalId: d.externalId } : {}),
        registeredAt: d.registeredAt,
        // Registrar-only facts. For an external domain these columns hold
        // schema defaults nobody ever validated — `autoRenew` and
        // `whoisPrivacy` default to true, so the UI cheerfully reported
        // "Privacy: On" for a domain at a registrar we cannot even query.
        // Send null so the UI shows nothing rather than a confident lie.
        expiresAt: managed ? d.expiresAt : null,
        autoRenew: managed ? d.autoRenew : null,
        whoisPrivacy: managed ? d.whoisPrivacy : null,
        // `locked` and `premium` were never sent at all, so `d.locked` was
        // undefined in the client and rendered as a definite "Unlocked".
        locked: managed ? d.locked : null,
        premium: d.premium,
        nameservers: d.nameservers ? JSON.parse(d.nameservers) : [],
        project: d.project,
        dnsRecords: d.dnsRecords,
        verification: d.verification
          ? {
              verified: d.verification.verified,
              verifiedAt: d.verification.verifiedAt,
              code: d.verification.verificationCode,
            }
          : null,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        }
      }),
      websiteDomains: websiteZones.map((z) => ({
        name: z.name,
        status: z.verified ? 'connected' : 'pending_dns',
        mode: 'external' as const,
        sites: z.sites,
      })),
    })
  } catch (error) {
    console.error('List domains error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/domains  { domain: "example.com" }
 *
 * Connect a domain the customer already owns elsewhere to their account.
 * Creates (or returns, when already theirs) an EXTERNAL Domain row: no
 * registrar call and no registration claim. Validated like a website's custom
 * domain, including the platform-wide one-owner rule.
 */
export async function POST(request: Request) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }
    const limited = rateLimit({ key: `domains-connect:${decoded.userId}`, limit: 20, windowMs: 60_000 })
    if (!limited.success) {
      return NextResponse.json(
        { error: 'Too many attempts in a short time. Wait a minute and try again.', code: 'RATE_LIMITED' },
        { status: 429 }
      )
    }
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'A JSON body is required', code: 'BAD_REQUEST' }, { status: 400 })
    }

    const result = await connectExternalDomain({
      userId: decoded.userId,
      domain: (body as { domain?: unknown }).domain,
    })
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status })
    }

    if (result.created) {
      await logAudit({
        userId: decoded.userId,
        action: 'domain.connect_external',
        resource: 'domain',
        resourceId: result.domain.id,
        req: request,
        metadata: { name: result.domain.name, verified: result.verified, tookOver: !!result.tookOver },
      })
    }

    return NextResponse.json(
      {
        domain: result.domain,
        created: result.created,
        verified: result.verified,
        // Next steps: nameservers to delegate to, or an A record, plus the
        // TXT challenge that proves ownership.
        setup: result.setup,
      },
      { status: result.created ? 201 : 200 }
    )
  } catch (error) {
    console.error('Connect domain error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
