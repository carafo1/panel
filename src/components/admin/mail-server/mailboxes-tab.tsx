'use client'

/**
 * Every mailbox on the server with its owning customer. Operators can
 * suspend or reactivate a mailbox and reset its password to a one-time
 * temporary value, shown once in a dialog and never again.
 */
import { useMemo, useState } from 'react'
import { KeyRound, Loader2, Mail, Pause, Play, Search } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useConfirmDialog, useReasonDialog } from '@/components/hosting/confirm-dialog'
import { cn } from '@/lib/utils'
import { TemporaryPasswordDialog } from './temporary-password-dialog'
import {
  EmptyState,
  ErrorState,
  LoadingRows,
  RefreshButton,
  Toolbar,
  VIEW_URL,
  formatBytes,
  formatDateTime,
  timeAgo,
  useMailAction,
  useMailView,
  type AdminMailbox,
} from './shared'

type Owner = { id: string; email: string; name: string | null; source: string }
type Row = AdminMailbox & { owner: Owner | null }
type StatusFilter = 'all' | 'active' | 'suspended'

const PAGE = 50

export function MailboxesTab() {
  const view = useMailView<{ items: Row[] }>(`${VIEW_URL}?view=mailboxes`)
  const { busy, run } = useMailAction()
  const [confirm, confirmDialog] = useConfirmDialog()
  const [askReason, reasonDialog] = useReasonDialog()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState<StatusFilter>('all')
  const [page, setPage] = useState(0)
  const [reveal, setReveal] = useState<{ address: string; password: string } | null>(null)

  const items = useMemo(() => view.data?.items ?? [], [view.data])
  const counts = useMemo(
    () => ({
      active: items.filter((m) => m.active).length,
      suspended: items.filter((m) => !m.active).length,
    }),
    [items]
  )
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return items.filter((m) => {
      if (status === 'active' && !m.active) return false
      if (status === 'suspended' && m.active) return false
      if (!needle) return true
      return (
        m.address.includes(needle) ||
        m.domain.includes(needle) ||
        m.name.toLowerCase().includes(needle) ||
        (m.owner?.email.toLowerCase().includes(needle) ?? false) ||
        (m.owner?.name?.toLowerCase().includes(needle) ?? false)
      )
    })
  }, [items, q, status])

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
  const current = Math.min(page, pages - 1)
  const shown = filtered.slice(current * PAGE, current * PAGE + PAGE)

  const setActive = async (m: Row, active: boolean) => {
    if (!active) {
      const ok = await confirm({
        title: `Suspend ${m.address}?`,
        body: 'The mailbox stops sending and receiving and every signed-in mail app is disconnected now. Stored mail is kept and the mailbox can be reactivated.',
        cta: 'Suspend',
        destructive: true,
      })
      if (!ok) return
    }
    const res = await run(
      `${active ? 'activate' : 'suspend'}:${m.address}`,
      { type: 'mailbox', action: active ? 'activate' : 'suspend', address: m.address },
      active ? `${m.address} reactivated` : `${m.address} suspended`
    )
    if (res) view.reload()
  }

  const resetPassword = async (m: Row) => {
    const reason = await askReason({
      title: `Reset the password for ${m.address}?`,
      body: 'A temporary password replaces the current one and every signed-in mail app is disconnected. The mailbox owner is notified with your reason. Super admins only.',
      cta: 'Reset password',
      destructive: true,
      placeholder: 'e.g. Owner locked out, verified by phone (ticket #1234)',
    })
    if (!reason) return
    const res = await run<{ success: boolean; temporaryPassword?: string }>(`reset:${m.address}`, {
      type: 'mailbox',
      action: 'reset-password',
      address: m.address,
      reason,
    })
    if (res?.temporaryPassword) {
      setReveal({ address: m.address, password: res.temporaryPassword })
      view.reload()
    }
  }

  return (
    <div className="space-y-4">
      <Toolbar>
        <div className="me-auto">
          <h3 className="font-semibold">Mailboxes</h3>
          <p className="text-sm text-muted-foreground">
            {view.data
              ? `${items.length} mailbox${items.length === 1 ? '' : 'es'} · ${counts.active} active, ${counts.suspended} suspended`
              : 'Every mailbox on the mail server'}
          </p>
        </div>
        <div className="relative w-full sm:w-auto">
          <Search
            className="absolute start-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setPage(0)
            }}
            placeholder="Address, domain or owner"
            aria-label="Search mailboxes"
            className="ps-8 w-full sm:w-60"
          />
        </div>
        <Select
          value={status}
          onValueChange={(v) => {
            setStatus(v as StatusFilter)
            setPage(0)
          }}
        >
          <SelectTrigger className="w-36" aria-label="Filter by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All mailboxes</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="suspended">Suspended</SelectItem>
          </SelectContent>
        </Select>
        <RefreshButton onClick={view.reload} refreshing={view.refreshing} label="Refresh mailboxes" />
      </Toolbar>

      {view.error && view.data && (
        <ErrorState message={view.error} onRetry={view.reload} retrying={view.refreshing} />
      )}

      <Card>
        <CardContent className="p-0">
          {view.loading ? (
            <LoadingRows label="Loading mailboxes" />
          ) : !view.data ? (
            <div className="p-4">
              <ErrorState
                message={view.error || 'Could not load mailboxes.'}
                onRetry={view.reload}
                retrying={view.refreshing}
              />
            </div>
          ) : items.length === 0 ? (
            <EmptyState icon={Mail} title="No mailboxes yet">
              Mailboxes appear here once customers create them.
            </EmptyState>
          ) : filtered.length === 0 ? (
            <EmptyState icon={Search} title="No mailboxes match">
              Try another address, domain or owner, or change the status filter.
            </EmptyState>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Mailbox</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead className="min-w-40">Storage</TableHead>
                  <TableHead>Last sign-in</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-[1%]">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((m) => (
                  <TableRow key={m.address}>
                    <TableCell>
                      <div className="font-medium">{m.address}</div>
                      <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-1.5">
                        {m.name && <span>{m.name}</span>}
                        {m.mustChangePassword && (
                          <Badge
                            variant="outline"
                            className="bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
                          >
                            Must change password
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-sm">
                      {m.owner ? (
                        <>
                          <div>{m.owner.name || m.owner.email}</div>
                          <div className="text-xs text-muted-foreground">
                            {m.owner.name ? `${m.owner.email} · ` : ''}
                            {m.owner.source === 'email-hosting' ? 'Email hosting' : 'Website'}
                          </div>
                        </>
                      ) : (
                        <span className="text-muted-foreground">No linked customer</span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                        <span>
                          {formatBytes(m.usedBytes)} / {m.quotaBytes ? formatBytes(m.quotaBytes) : 'unlimited'}
                        </span>
                        {m.quotaBytes > 0 && <span className="text-muted-foreground">{m.percentUsed}%</span>}
                      </div>
                      {m.quotaBytes > 0 && (
                        <Progress
                          value={m.percentUsed}
                          aria-label={`${m.address} storage ${m.percentUsed}% used`}
                          className={cn(
                            'mt-1 h-1.5',
                            m.percentUsed >= 90 && '[&>[data-slot=progress-indicator]]:bg-red-600',
                            m.percentUsed >= 75 &&
                              m.percentUsed < 90 &&
                              '[&>[data-slot=progress-indicator]]:bg-amber-500'
                          )}
                        />
                      )}
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {m.messages.toLocaleString()} message{m.messages === 1 ? '' : 's'}
                      </div>
                    </TableCell>
                    <TableCell
                      className="text-sm whitespace-nowrap"
                      title={m.lastLogin ? formatDateTime(m.lastLogin) : undefined}
                    >
                      {m.lastLogin ? timeAgo(m.lastLogin) : <span className="text-muted-foreground">Never</span>}
                    </TableCell>
                    <TableCell>
                      {m.active ? (
                        <Badge
                          variant="outline"
                          className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                        >
                          active
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
                        >
                          suspended
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 w-8 p-0"
                          title="Reset password"
                          aria-label={`Reset password for ${m.address}`}
                          disabled={busy !== null}
                          onClick={() => void resetPassword(m)}
                        >
                          {busy === `reset:${m.address}` ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          ) : (
                            <KeyRound className="h-3.5 w-3.5" aria-hidden />
                          )}
                        </Button>
                        {m.active ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0"
                            title="Suspend"
                            aria-label={`Suspend ${m.address}`}
                            disabled={busy !== null}
                            onClick={() => void setActive(m, false)}
                          >
                            {busy === `suspend:${m.address}` ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Pause className="h-3.5 w-3.5" aria-hidden />
                            )}
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0 text-emerald-600"
                            title="Reactivate"
                            aria-label={`Reactivate ${m.address}`}
                            disabled={busy !== null}
                            onClick={() => void setActive(m, true)}
                          >
                            {busy === `activate:${m.address}` ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Play className="h-3.5 w-3.5" aria-hidden />
                            )}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {filtered.length > PAGE && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted-foreground">
            {current * PAGE + 1}–{Math.min(current * PAGE + PAGE, filtered.length)} of {filtered.length}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={current === 0}
              onClick={() => setPage(current - 1)}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={current >= pages - 1}
              onClick={() => setPage(current + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      <TemporaryPasswordDialog value={reveal} onClose={() => setReveal(null)} />
      {confirmDialog}
      {reasonDialog}
    </div>
  )
}
