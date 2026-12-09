'use client'

/**
 * Live sessions of every admin and super admin: where from, which browser,
 * when it started and was last active. A super admin can end one session or
 * all of another operator's sessions, with a reason (audited, and the
 * operator is notified). Your own sessions are managed in Settings.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { LogOut } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { EmptyState, ErrorState, LoadingRows, RoleBadge, ToneBadge, fmtDateTime, relTime } from '../ui'
import { useReasonedAction } from '../use-reasoned-action'
import { uaSummary } from './audit-parts'
import type { OperatorSessionRow } from './types'

interface Response {
  sessions: OperatorSessionRow[]
  canRevoke: boolean
  viewerId: string
}

export function OperatorSessions() {
  const [data, setData] = useState<Response | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setData(await apiFetch<Response>('/admin/security/sessions'))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load operator sessions')
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const { run, busy, dialog } = useReasonedAction('/admin/security/sessions', load)

  const groups = useMemo(() => {
    const byUser = new Map<string, { user: OperatorSessionRow['user']; sessions: OperatorSessionRow[] }>()
    for (const s of data?.sessions ?? []) {
      const g = byUser.get(s.user.id) ?? { user: s.user, sessions: [] }
      g.sessions.push(s)
      byUser.set(s.user.id, g)
    }
    return [...byUser.values()]
  }, [data])

  if (error) return <ErrorState message={error} onRetry={() => void load()} />
  if (!data) return <LoadingRows rows={5} label="Loading operator sessions" />

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {data.canRevoke
          ? 'End a session that looks wrong, or sign an operator out everywhere. Your own sessions are under Settings → My account.'
          : 'Read-only: only a super admin can end another operator’s sessions.'}
      </p>
      {groups.length === 0 ? (
        <EmptyState title="No live operator sessions" />
      ) : (
        groups.map(({ user, sessions }) => {
          const self = user.id === data.viewerId
          return (
            <Card key={user.id}>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                <div className="min-w-0">
                  <CardTitle className="truncate text-base">{user.name}</CardTitle>
                  <p className="mt-1 flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
                    <span className="truncate">{user.email}</span>
                    <RoleBadge role={user.role} />
                    {!user.twoFactorEnabled && <ToneBadge tone="warning">No 2FA</ToneBadge>}
                  </p>
                </div>
                {data.canRevoke && !self && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!!busy}
                    onClick={() =>
                      void run(
                        'revoke_all',
                        {
                          title: `Sign ${user.email} out everywhere?`,
                          body: `All ${sessions.length} live session(s) end at once; they sign in again with their password and two-factor. They are told why.`,
                          cta: 'Sign out everywhere',
                          destructive: true,
                          placeholder: 'e.g. Laptop reported lost',
                        },
                        { userId: user.id }
                      )
                    }
                  >
                    <LogOut className="size-4" /> Sign out everywhere
                  </Button>
                )}
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {sessions.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span className="min-w-0 text-sm">
                        <span className="font-medium" title={s.userAgent ?? undefined}>
                          {uaSummary(s.userAgent)}
                        </span>
                        {s.current && <ToneBadge tone="info" className="ms-2">This browser</ToneBadge>}
                        <span className="block text-xs text-muted-foreground">
                          <span className="font-mono">{s.ip ?? 'IP unknown'}</span> · signed in {fmtDateTime(s.createdAt)} · active{' '}
                          <span title={fmtDateTime(s.lastSeenAt)}>{relTime(s.lastSeenAt)}</span>
                        </span>
                      </span>
                      {data.canRevoke && !self && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!!busy}
                          aria-label={`End session ${uaSummary(s.userAgent)} from ${s.ip ?? 'unknown IP'} for ${user.email}`}
                          onClick={() =>
                            void run(
                              'revoke',
                              {
                                title: 'End this session?',
                                body: `${user.email} on ${uaSummary(s.userAgent)} (${s.ip ?? 'unknown IP'}) is signed out of that device. Their other sessions keep working.`,
                                cta: 'End session',
                                destructive: true,
                                placeholder: 'e.g. Unrecognised location',
                              },
                              { userId: user.id, sessionId: s.id }
                            )
                          }
                        >
                          End
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )
        })
      )}
      {dialog}
    </div>
  )
}
