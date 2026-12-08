/**
 * PUT /api/domains/:id/dns   { records: [{ type, name, value, ttl?, priority?, proxied? }] }
 *
 * Replace-set save for the DNS editor: `records` is the COMPLETE desired set.
 * The server validates all of it (nothing is written when any record is
 * invalid), diffs it against what is stored, publishes the difference to
 * where the domain's DNS is served, and only then stores it — so deleted
 * records are deleted, edited records are replaced (never duplicated), and
 * saving twice changes nothing. See lib/domain-dns for the targets.
 *
 * Response: { message, records, published, target, changes }
 *   published  true only when the change reached a live DNS server
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { rateLimit } from '@/lib/rate-limit'
import { validateRecordSet } from '@/lib/dns-records'
import { saveDomainDnsRecords } from '@/lib/domain-dns'

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const token = extractTokenFromHeader(request.headers.get('Authorization'))
    if (!token) {
      return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
    }
    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    }

    const { id } = await params
    const domain = await db.domain.findFirst({
      where: { id, userId: decoded.userId },
      select: {
        id: true, userId: true, name: true, status: true, provider: true,
        registrar: true, externalId: true, nameservers: true,
      },
    })
    if (!domain) {
      return NextResponse.json({ error: 'Domain not found' }, { status: 404 })
    }

    const limited = rateLimit({ key: `dns-save:${decoded.userId}`, limit: 30, windowMs: 60_000 })
    if (!limited.success) {
      return NextResponse.json(
        { error: 'Too many DNS saves in a short time. Wait a minute and try again.', code: 'RATE_LIMITED' },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))) } }
      )
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || !Array.isArray((body as { records?: unknown }).records)) {
      return NextResponse.json({ error: 'A JSON body with a records array is required' }, { status: 400 })
    }

    const valid = validateRecordSet((body as { records: unknown[] }).records, domain.name)
    if (!valid.ok) {
      return NextResponse.json({ error: valid.error, code: 'invalid_record', index: valid.index ?? null }, { status: 400 })
    }

    const result = await saveDomainDnsRecords(domain, valid.records)

    await logAudit({
      userId: decoded.userId,
      action: 'domain.dns.save',
      resource: 'domain',
      resourceId: domain.id,
      req: request,
      status: result.ok ? 'success' : 'failure',
      metadata: { target: result.target, published: result.published, ...result.diff, code: result.code },
    })

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code, target: result.target, published: false },
        { status: result.status ?? 502 }
      )
    }
    if (result.published) {
      await db.domainLog
        .create({
          data: {
            domainId: domain.id,
            userId: decoded.userId,
            action: 'dns',
            status: 'success',
            message: `DNS updated: ${result.diff.created} added, ${result.diff.removed} removed, ${result.diff.updated} changed`,
            metadata: JSON.stringify({ target: result.target }),
          },
        })
        .catch(() => {})
    }

    const { created, removed, updated } = result.diff
    return NextResponse.json({
      message:
        created + removed + updated === 0
          ? 'No changes to save'
          : `${created} added, ${removed} removed, ${updated} changed`,
      records: result.records ?? [],
      published: result.published,
      target: result.target,
      changes: result.diff,
    })
  } catch (error) {
    console.error('Update DNS error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
