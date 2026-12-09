/** Response shapes of the Security & audit endpoints (lib/operator-security). */
export interface AuditTarget {
  section: string
  customerId?: string
  siteId?: string
  domainId?: string
}

export interface AuditEntry {
  id: string
  at: string
  action: string
  status: string
  actor: { id: string; email: string; name: string; role: string; operator: boolean } | null
  impersonatedBy: { id: string; email: string | null; name: string | null } | null
  resource: string
  resourceId: string | null
  resourceLabel: string | null
  target: AuditTarget | null
  ip: string | null
  userAgent: string | null
  metadata: Record<string, unknown>
}

export interface AuditListResponse {
  total: number
  page: number
  pageSize: number
  pages: number
  entries: AuditEntry[]
}

export interface SignInSecurityResponse {
  days: number
  since: string
  totals: { failed: number; blocked: number; succeeded: number }
  topIps: Array<{ ip: string; failures: number; lastAt: string | null }>
  repeatedFailures: Array<{
    user: { id: string; email: string; name: string; role: string; status: string; twoFactorEnabled: boolean }
    failures: number
    lastAt: string | null
  }>
  recentFailures: AuditEntry[]
  twoFactorChanges: AuditEntry[]
}

export interface OperatorSessionRow {
  id: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  ip: string | null
  userAgent: string | null
  current: boolean
  user: { id: string; email: string; name: string; role: string; twoFactorEnabled: boolean }
}

export interface SupportSessionRow {
  id: string
  startedAt: string
  endedAt: string | null
  state: 'active' | 'ended' | 'expired'
  endedReason: string | null
  durationMinutes: number
  admin: { id: string; email: string | null; name: string | null }
  customer: { id: string; email: string; name: string }
  reason: string | null
  ip: string | null
}

export interface ApiKeyRow {
  id: string
  name: string
  prefix: string
  createdAt: string
  lastUsedAt: string | null
  owner: { id: string; email: string; name: string; role: string }
  scopes: string[] | null
}
