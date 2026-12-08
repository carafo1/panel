/**
 * DELETE /api/domains/:id/dns/:recordId
 *
 * Remove one record: published to the domain's live DNS first (registrar or
 * our nameservers), then deleted from the panel. Same rules as the editor's
 * replace-set save (lib/domain-dns): nothing is removed here that is still
 * live, and unverified / not-hosted domains are refused with the reason.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { saveDomainDnsRecords } from '@/lib/domain-dns'
import type { NormalizedDnsRecord } from '@/lib/dns-records'

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; recordId: string }> }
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

    const { id, recordId } = await params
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

    const all = await db.dnsRecord.findMany({ where: { domainId: domain.id }, orderBy: { createdAt: 'asc' } })
    if (!all.some((r) => r.id === recordId)) {
      return NextResponse.json({ error: 'DNS record not found' }, { status: 404 })
    }

    // Everything except this record (by id, so an identical twin stays).
    const keep: NormalizedDnsRecord[] = []
    let skipped = false
    for (const r of all) {
      if (r.id === recordId && !skipped) {
        skipped = true
        continue
      }
      keep.push({
        type: r.type.toUpperCase() as NormalizedDnsRecord['type'],
        name: r.name, value: r.value, ttl: r.ttl, priority: r.priority, proxied: r.proxied,
      })
    }

    const result = await saveDomainDnsRecords(domain, keep)

    await logAudit({
      userId: decoded.userId,
      action: 'domain.dns.delete',
      resource: 'domain',
      resourceId: domain.id,
      req: request,
      status: result.ok ? 'success' : 'failure',
      metadata: { recordId, target: result.target, published: result.published, code: result.code },
    })

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code, target: result.target, published: false },
        { status: result.status ?? 502 }
      )
    }
    return NextResponse.json({
      message: 'DNS record deleted successfully',
      recordId,
      published: result.published,
      target: result.target,
    })
  } catch (error) {
    console.error('Delete DNS record error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
