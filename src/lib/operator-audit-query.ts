/** Turn the audit explorer's query string into an AuditQuery (shared by list and CSV export). */
import type { AuditQuery } from '@/lib/operator-security'

function date(v: string | null, endOfDay = false): Date | undefined {
  if (!v) return undefined
  // A bare YYYY-MM-DD means the whole day (UTC).
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`) : new Date(v)
  return Number.isNaN(d.getTime()) ? undefined : d
}

export function auditQueryFrom(sp: URLSearchParams): AuditQuery {
  const status = sp.get('status')
  return {
    actor: sp.get('actor') || undefined,
    target: sp.get('target') || undefined,
    action: sp.get('action') || undefined,
    status: status === 'success' || status === 'failure' ? status : undefined,
    from: date(sp.get('from')),
    to: date(sp.get('to'), true),
    impersonated: sp.get('impersonated') === '1',
    q: sp.get('q') || undefined,
    page: Number(sp.get('page')) || 1,
    pageSize: Number(sp.get('pageSize')) || 50,
  }
}
