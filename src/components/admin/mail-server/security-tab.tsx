'use client'

/**
 * Brute-force protection (Mailcow's fail2ban): the ban policy, addresses
 * banned right now with per-address and bulk unban, and permanent bans.
 */
import { useState } from 'react'
import { Ban, Loader2, ShieldCheck, Unlock } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'
import {
  EmptyState,
  ErrorState,
  LoadingRows,
  RefreshButton,
  Toolbar,
  VIEW_URL,
  formatDuration,
  useMailAction,
  useMailView,
  type SecurityOverview,
} from './shared'

function Setting({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium tabular-nums">{value}</dd>
    </div>
  )
}

export function SecurityTab({ onChanged }: { onChanged: () => void }) {
  const view = useMailView<SecurityOverview>(`${VIEW_URL}?view=security`)
  const { busy, run } = useMailAction()
  const [confirm, confirmDialog] = useConfirmDialog()
  const [pending, setPending] = useState<string | null>(null)

  const data = view.data

  const unbanOne = async (network: string) => {
    setPending(network)
    const res = await run('one', { type: 'unban', networks: [network] }, `${network} unbanned`)
    setPending(null)
    if (res) {
      view.reload()
      onChanged()
    }
  }

  const unbanAll = async () => {
    const n = data?.activeBans.length ?? 0
    const ok = await confirm({
      title: `Lift all ${n} active ban${n === 1 ? '' : 's'}?`,
      body: 'Every banned address can try to sign in again immediately. Permanent bans are not affected.',
      cta: 'Unban all',
      destructive: true,
    })
    if (!ok) return
    const res = await run('all', { type: 'unban', networks: 'all' }, 'All active bans lifted')
    if (res) {
      view.reload()
      onChanged()
    }
  }

  return (
    <div className="space-y-4">
      <Toolbar>
        <div className="me-auto">
          <h3 className="font-semibold">Brute-force protection</h3>
          <p className="text-sm text-muted-foreground">
            Addresses that failed to sign in too often are blocked automatically.
          </p>
        </div>
        <RefreshButton onClick={view.reload} refreshing={view.refreshing} label="Refresh bans" />
      </Toolbar>

      {view.error && data && (
        <ErrorState message={view.error} onRetry={view.reload} retrying={view.refreshing} />
      )}

      {view.loading ? (
        <Card>
          <LoadingRows label="Loading brute-force protection" />
        </Card>
      ) : !data ? (
        <ErrorState
          message={view.error || 'Could not load brute-force protection.'}
          onRetry={view.reload}
          retrying={view.refreshing}
        />
      ) : (
        <>
          <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Setting label="Ban duration" value={formatDuration(data.banTimeSeconds)} />
            <Setting
              label="Failed attempts before ban"
              value={data.maxAttempts ? String(data.maxAttempts) : '—'}
            />
            <Setting label="Counting window" value={formatDuration(data.retryWindowSeconds)} />
          </dl>

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center gap-2 space-y-0">
              <CardTitle className="text-base me-auto">
                Active bans{' '}
                <span className="text-muted-foreground font-normal">({data.activeBans.length})</span>
              </CardTitle>
              {data.activeBans.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive hover:text-destructive"
                  disabled={busy !== null}
                  onClick={() => void unbanAll()}
                >
                  {busy === 'all' ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <Unlock className="h-4 w-4" aria-hidden />
                  )}
                  Unban all
                </Button>
              )}
            </CardHeader>
            <CardContent className="p-0">
              {data.activeBans.length === 0 ? (
                <EmptyState icon={ShieldCheck} title="No active bans">
                  No address is blocked right now.
                </EmptyState>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Network</TableHead>
                      <TableHead>Banned until</TableHead>
                      <TableHead className="w-[1%]">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.activeBans.map((b) => (
                      <TableRow key={b.network}>
                        <TableCell className="font-mono text-sm">
                          <span className="flex flex-wrap items-center gap-2">
                            {b.network}
                            {b.queuedForUnban && (
                              <Badge variant="outline" className="font-sans">
                                Unban pending
                              </Badge>
                            )}
                          </span>
                        </TableCell>
                        <TableCell className="text-sm whitespace-nowrap">{b.remaining || '—'}</TableCell>
                        <TableCell>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null || b.queuedForUnban}
                            onClick={() => void unbanOne(b.network)}
                            aria-label={`Unban ${b.network}`}
                          >
                            {pending === b.network ? (
                              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                            ) : (
                              <Unlock className="h-4 w-4" aria-hidden />
                            )}
                            Unban
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Permanent bans{' '}
                <span className="text-muted-foreground font-normal">({data.permanentBans.length})</span>
              </CardTitle>
            </CardHeader>
            <CardContent className={data.permanentBans.length ? '' : 'p-0'}>
              {data.permanentBans.length === 0 ? (
                <EmptyState icon={Ban} title="No permanent bans" />
              ) : (
                <ul className="flex flex-wrap gap-2">
                  {data.permanentBans.map((n) => (
                    <li key={n}>
                      <Badge variant="outline" className="font-mono">
                        {n}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
      {confirmDialog}
    </div>
  )
}
