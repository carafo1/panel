'use client'

/**
 * Admin team: every admin and super admin with their two-factor status, last
 * sign-in and standing, and the open invitations. Super admins invite and
 * manage; admins see the same list read-only.
 */
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/store/auth-store'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, ErrorState, LoadingRows, PageHeader, RoleBadge, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime } from '../ui'
import { useReasonedAction } from '../use-reasoned-action'
import { InviteDialog } from './invite-dialog'
import { MemberActions } from './member-actions'
import type { Operator, OperatorInvite, TeamResponse } from './types'

function TwoFactor({ op }: { op: Operator }) {
  if (op.twoFactorEnabled) return <ToneBadge tone="success">2FA on</ToneBadge>
  return (
    <ToneBadge tone={op.powersPaused ? 'danger' : 'warning'} title={op.powersPaused ? 'Admin powers are paused until two-factor is on' : 'Two-factor is off'}>
      {op.powersPaused ? '2FA off: powers paused' : '2FA off'}
    </ToneBadge>
  )
}

const LastSeen = ({ op }: { op: Operator }) => (
  <span className="text-xs">
    <span className="block" title={fmtDateTime(op.lastSignInAt)}>
      {op.lastSignInAt ? `Signed in ${relTime(op.lastSignInAt)}` : 'Never signed in'}
    </span>
    {op.activeSessions > 0 && (
      <span className="block text-muted-foreground" title={fmtDateTime(op.lastActiveAt)}>
        {op.activeSessions} live session{op.activeSessions === 1 ? '' : 's'}, active {relTime(op.lastActiveAt)}
      </span>
    )}
  </span>
)

const INVITE_STATUS: Record<string, { label: string; tone: 'info' | 'warning' | 'danger' | 'neutral' }> = {
  pending: { label: 'Waiting for the invitee', tone: 'info' },
  awaiting_2fa: { label: 'Accepted, 2FA not on yet', tone: 'warning' },
  expired: { label: 'Expired', tone: 'danger' },
}

export function TeamSection() {
  const [data, setData] = useState<TeamResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setData(await apiFetch<TeamResponse>('/admin/team'))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the team')
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const { run, busy, dialog } = useReasonedAction('/admin/team/actions', load)
  const canManage = data?.viewer.role === 'super_admin'

  const revokeInvite = (i: OperatorInvite) =>
    void run(
      'revoke_invitation',
      {
        title: `Withdraw the invitation for ${i.email}?`,
        body: i.status === 'awaiting_2fa' ? 'They keep the account they created, as a customer; the operator role is never granted.' : 'The link stops working at once.',
        cta: 'Withdraw invitation',
        destructive: true,
        placeholder: 'e.g. Sent to the wrong address',
      },
      { invitationId: i.id }
    )

  return (
    <div className="space-y-4">
      <PageHeader
        title="Admin team"
        description={canManage ? 'Operator accounts, their roles and two-factor status. Invite, change roles and remove access here.' : 'Operator accounts, their roles and two-factor status. Read-only: only a super admin can change the team.'}
        actions={canManage ? <InviteDialog onInvited={() => void load()} /> : undefined}
      />

      {error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !data ? (
        <LoadingRows rows={5} label="Loading the team" />
      ) : (
        <>
          {data.twoFactorRequired && data.operators.some((o) => o.powersPaused) && (
            <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
              Operators without two-factor have no admin powers until they turn it on (Settings → My account → Security).
            </p>
          )}
          {data.operators.length === 0 ? (
            <EmptyState title="No operators" />
          ) : (
            <>
              <ul className="space-y-2 md:hidden" aria-label="Operators">
                {data.operators.map((op) => (
                  <li key={op.id} className="space-y-2 rounded-lg border bg-card p-3">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0">
                        <span className="block truncate font-medium">
                          {op.name}
                          {op.id === data.viewer.id && <span className="text-muted-foreground"> (you)</span>}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">{op.email}</span>
                      </span>
                      {canManage && op.id !== data.viewer.id && <MemberActions op={op} reload={load} />}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <RoleBadge role={op.role} />
                      <TwoFactor op={op} />
                      {op.status !== 'active' && <StatusBadge status={op.status} title={op.statusReason ?? undefined} />}
                    </div>
                    <LastSeen op={op} />
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto rounded-lg border md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Operator</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Two-factor</TableHead>
                      <TableHead>Last sign-in</TableHead>
                      <TableHead>Status</TableHead>
                      {canManage && <TableHead className="text-end">Actions</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.operators.map((op) => (
                      <TableRow key={op.id}>
                        <TableCell className="max-w-[16rem]">
                          <span className="block truncate font-medium">
                            {op.name}
                            {op.id === data.viewer.id && <span className="font-normal text-muted-foreground"> (you)</span>}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">{op.email}</span>
                        </TableCell>
                        <TableCell>
                          <RoleBadge role={op.role} />
                        </TableCell>
                        <TableCell>
                          <TwoFactor op={op} />
                        </TableCell>
                        <TableCell>
                          <LastSeen op={op} />
                        </TableCell>
                        <TableCell>
                          <StatusBadge status={op.status} title={op.statusReason ?? undefined} />
                        </TableCell>
                        {canManage && (
                          <TableCell className="text-end">
                            {op.id === data.viewer.id ? <span className="text-xs text-muted-foreground">Use Settings</span> : <MemberActions op={op} reload={load} />}
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Invitations</CardTitle>
              <CardDescription>Open invitations. The role is granted when the invitee has set a password and turned on two-factor.</CardDescription>
            </CardHeader>
            <CardContent>
              {data.invitations.length === 0 ? (
                <p className="text-sm text-muted-foreground">No open invitations.</p>
              ) : (
                <ul className="divide-y">
                  {data.invitations.map((i) => {
                    const st = INVITE_STATUS[i.status] ?? { label: i.status, tone: 'neutral' as const }
                    return (
                      <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium">{i.email}</span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <RoleBadge role={i.role} />
                            <ToneBadge tone={st.tone}>{st.label}</ToneBadge>
                            <span>
                              by {i.invitedBy?.email ?? 'a super admin'} · {i.status === 'pending' ? `expires ${fmtDate(i.expiresAt)}` : `sent ${fmtDate(i.createdAt)}`}
                            </span>
                          </span>
                        </span>
                        {canManage && (
                          <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => revokeInvite(i)} aria-label={`Withdraw invitation for ${i.email}`}>
                            Withdraw
                          </Button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
      {dialog}
    </div>
  )
}
