'use client'

/**
 * Sign-in security: failed and blocked sign-ins over a period, the IP
 * addresses behind them, accounts with repeated failures (each opens in
 * Customer 360) and recent two-factor changes. All from the audit log.
 */
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/store/auth-store'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { EmptyState, ErrorState, FilterSelect, LoadingRows, RoleBadge, StatusBadge, ToneBadge, fmtDateTime, relTime, useOperatorNav } from '../ui'
import { ActorLine, AuditDetailDialog, uaSummary } from './audit-parts'
import type { AuditEntry, SignInSecurityResponse } from './types'

const PERIODS = [
  { value: '1', label: 'Last 24 hours' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
]

const REASONS: Record<string, string> = {
  user_not_found: 'Unknown email',
  invalid_password: 'Wrong password',
  invalid_2fa: 'Wrong two-factor code',
  account_suspended: 'Account suspended',
  account_fraud: 'Account under review',
  account_closed: 'Account closed',
}

function failureReason(e: AuditEntry): string {
  const r = typeof e.metadata.reason === 'string' ? e.metadata.reason : ''
  if (e.action === 'user.login_blocked') return REASONS[r] ?? 'Blocked'
  return REASONS[r] ?? (r ? r.replace(/_/g, ' ') : 'Failed')
}

const TWO_FACTOR_LABEL: Record<string, string> = {
  'user.2fa_enabled': 'Turned on',
  'user.2fa_disabled': 'Turned off',
  'user.2fa_backup_codes_regenerated': 'New backup codes',
  'admin.customer_reset_2fa': 'Reset by an operator',
}

function Figure({ label, value, tone }: { label: string; value: number; tone?: 'danger' | 'warning' }) {
  return (
    <div className="rounded-lg border bg-card p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`mt-1 text-2xl font-semibold tabular-nums ${value > 0 && tone === 'danger' ? 'text-red-700 dark:text-red-400' : value > 0 && tone === 'warning' ? 'text-amber-700 dark:text-amber-400' : ''}`}>
        {value.toLocaleString()}
      </dd>
    </div>
  )
}

export function SignInSecurity() {
  const navigate = useOperatorNav()
  const [days, setDays] = useState('7')
  const [data, setData] = useState<SignInSecurityResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<AuditEntry | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setData(await apiFetch<SignInSecurityResponse>(`/admin/security/sign-ins?days=${days}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load sign-in activity')
    }
  }, [days])

  useEffect(() => {
    void load()
  }, [load])

  const openCustomer = (id: string) => navigate({ section: 'customers', customerId: id, customerTab: 'sessions' })

  return (
    <div className="space-y-4">
      <div className="max-w-xs">
        <FilterSelect id="si-days" label="Period" value={days} onChange={setDays} options={PERIODS} />
      </div>
      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={6} label="Loading sign-in activity" />
      ) : (
        <>
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Figure label="Failed sign-ins" value={data.totals.failed} tone="danger" />
            <Figure label="Blocked (account not active)" value={data.totals.blocked} tone="warning" />
            <Figure label="Successful sign-ins" value={data.totals.succeeded} />
          </dl>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Accounts with repeated failures</CardTitle>
                <CardDescription>Three or more failed sign-ins in the period. Open one to sign it out or reset its password.</CardDescription>
              </CardHeader>
              <CardContent>
                {data.repeatedFailures.length === 0 ? (
                  <p className="text-sm text-muted-foreground">None in this period.</p>
                ) : (
                  <ul className="divide-y">
                    {data.repeatedFailures.map((r) => (
                      <li key={r.user.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <span className="min-w-0">
                          <button
                            type="button"
                            className="block max-w-full truncate rounded-sm text-start text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => openCustomer(r.user.id)}
                          >
                            {r.user.email}
                          </button>
                          <span className="mt-0.5 flex flex-wrap gap-1.5">
                            <RoleBadge role={r.user.role} />
                            {r.user.status !== 'active' && <StatusBadge status={r.user.status} />}
                            {!r.user.twoFactorEnabled && <ToneBadge tone="neutral">No 2FA</ToneBadge>}
                          </span>
                        </span>
                        <span className="text-end text-xs">
                          <span className="block font-semibold tabular-nums text-red-700 dark:text-red-400">{r.failures} failures</span>
                          <span className="text-muted-foreground" title={fmtDateTime(r.lastAt)}>last {relTime(r.lastAt)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Top IP addresses</CardTitle>
                <CardDescription>Where failed sign-ins came from.</CardDescription>
              </CardHeader>
              <CardContent>
                {data.topIps.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No failed sign-ins in this period.</p>
                ) : (
                  <ul className="divide-y">
                    {data.topIps.map((ip) => (
                      <li key={ip.ip} className="flex items-center justify-between gap-2 py-2 text-sm">
                        <span className="min-w-0 truncate font-mono">{ip.ip}</span>
                        <span className="shrink-0 text-end text-xs">
                          <span className="block font-semibold tabular-nums">{ip.failures}</span>
                          <span className="text-muted-foreground" title={fmtDateTime(ip.lastAt)}>{relTime(ip.lastAt)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recent failed sign-ins</CardTitle>
            </CardHeader>
            <CardContent>
              {data.recentFailures.length === 0 ? (
                <EmptyState title="No failed sign-ins" body="Nobody has entered a wrong password or been blocked in this period." />
              ) : (
                <ul className="divide-y">
                  {data.recentFailures.map((e) => (
                    <li key={e.id} className="grid gap-1 py-2 sm:grid-cols-[1fr_auto] sm:items-center">
                      <span className="min-w-0">
                        <ActorLine e={e} />
                        <span className="text-xs text-muted-foreground">
                          {failureReason(e)} · <span className="font-mono">{e.ip ?? 'no IP'}</span> · {uaSummary(e.userAgent)}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="justify-self-start rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:justify-self-end"
                        onClick={() => setOpen(e)}
                        title={fmtDateTime(e.at)}
                      >
                        {relTime(e.at)} · details
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recent two-factor changes</CardTitle>
            </CardHeader>
            <CardContent>
              {data.twoFactorChanges.length === 0 ? (
                <p className="text-sm text-muted-foreground">No two-factor changes in this period.</p>
              ) : (
                <ul className="divide-y">
                  {data.twoFactorChanges.map((e) => (
                    <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span className="min-w-0">
                        <ToneBadge tone={e.action === 'user.2fa_enabled' ? 'success' : 'warning'}>{TWO_FACTOR_LABEL[e.action] ?? e.action}</ToneBadge>
                        <span className="ms-2 text-sm">
                          {e.action === 'admin.customer_reset_2fa' ? (
                            <>
                              {e.resourceLabel ?? 'an account'} <span className="text-muted-foreground">by {e.actor?.email ?? 'an operator'}</span>
                            </>
                          ) : (
                            e.actor?.email ?? '—'
                          )}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setOpen(e)}
                        title={fmtDateTime(e.at)}
                      >
                        {relTime(e.at)} · details
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
      <AuditDetailDialog entry={open} onClose={() => setOpen(null)} />
    </div>
  )
}
