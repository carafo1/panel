'use client'

/**
 * Quarantine across every domain: messages Rspamd held back. Releasing
 * delivers a message to its recipient; deleting removes it for good.
 */
import { useMemo, useState } from 'react'
import { Loader2, MailCheck, Search, ShieldAlert, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'
import { cn } from '@/lib/utils'
import {
  EmptyState,
  ErrorState,
  LoadingRows,
  RefreshButton,
  Toolbar,
  VIEW_URL,
  formatDateTime,
  timeAgo,
  useMailAction,
  useMailView,
  useSelection,
  type AdminQuarantineItem,
} from './shared'

export function QuarantineTab({ onChanged }: { onChanged: () => void }) {
  const view = useMailView<{ items: AdminQuarantineItem[] }>(`${VIEW_URL}?view=quarantine`)
  const { busy, run } = useMailAction()
  const [confirm, confirmDialog] = useConfirmDialog()
  const [q, setQ] = useState('')

  const items = useMemo(() => view.data?.items ?? [], [view.data])
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return items
    return items.filter(
      (m) =>
        m.subject.toLowerCase().includes(needle) ||
        m.sender.toLowerCase().includes(needle) ||
        m.recipient.includes(needle)
    )
  }, [items, q])
  const ids = useMemo(() => filtered.map((m) => m.id), [filtered])
  const sel = useSelection(ids)

  const act = async (action: 'release' | 'delete') => {
    const n = sel.selected.length
    if (!n) return
    const noun = `${n} message${n === 1 ? '' : 's'}`
    if (action === 'delete') {
      const ok = await confirm({
        title: `Delete ${noun} from quarantine?`,
        body: 'The messages are removed permanently and can no longer be released to their recipients.',
        cta: 'Delete',
        destructive: true,
      })
      if (!ok) return
    }
    const res = await run(
      action,
      { type: 'quarantine', action, ids: sel.selected },
      action === 'release' ? `Released ${noun} to the recipients` : `Deleted ${noun}`
    )
    if (res) {
      sel.clear()
      view.reload()
      onChanged()
    }
  }

  return (
    <div className="space-y-4">
      <Toolbar>
        <div className="me-auto">
          <h3 className="font-semibold">Quarantine</h3>
          <p className="text-sm text-muted-foreground">
            {view.data
              ? `${items.length} message${items.length === 1 ? '' : 's'} held across all domains`
              : 'Messages held by the spam filter'}
          </p>
        </div>
        <div className="relative">
          <Search
            className="absolute start-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Subject, sender or recipient"
            aria-label="Filter quarantine"
            className="ps-8 w-full sm:w-60"
          />
        </div>
        <RefreshButton onClick={view.reload} refreshing={view.refreshing} label="Refresh quarantine" />
      </Toolbar>

      {sel.selected.length > 0 && (
        <Toolbar className="rounded-md border bg-muted/40 px-3 py-2">
          <span className="text-sm font-medium me-auto" aria-live="polite">
            {sel.selected.length} selected
          </span>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act('release')}>
            {busy === 'release' ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <MailCheck className="h-4 w-4" aria-hidden />
            )}
            Release
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="text-destructive hover:text-destructive"
            disabled={busy !== null}
            onClick={() => void act('delete')}
          >
            {busy === 'delete' ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Trash2 className="h-4 w-4" aria-hidden />
            )}
            Delete
          </Button>
        </Toolbar>
      )}

      {view.error && view.data && (
        <ErrorState message={view.error} onRetry={view.reload} retrying={view.refreshing} />
      )}

      <Card>
        <CardContent className="p-0">
          {view.loading ? (
            <LoadingRows label="Loading quarantine" />
          ) : !view.data ? (
            <div className="p-4">
              <ErrorState
                message={view.error || 'Could not load the quarantine.'}
                onRetry={view.reload}
                retrying={view.refreshing}
              />
            </div>
          ) : items.length === 0 ? (
            <EmptyState icon={ShieldAlert} title="Quarantine is empty">
              No messages are being held by the spam filter.
            </EmptyState>
          ) : filtered.length === 0 ? (
            <EmptyState icon={Search} title="No quarantined messages match" />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={sel.allSelected ? true : sel.someSelected ? 'indeterminate' : false}
                      onCheckedChange={(v) => sel.toggleAll(v === true)}
                      aria-label="Select all quarantined messages"
                    />
                  </TableHead>
                  <TableHead>Subject</TableHead>
                  <TableHead>From</TableHead>
                  <TableHead>To</TableHead>
                  <TableHead className="text-end">Score</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Received</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((m) => (
                  <TableRow key={m.id} data-state={sel.isSelected(m.id) ? 'selected' : undefined}>
                    <TableCell>
                      <Checkbox
                        checked={sel.isSelected(m.id)}
                        onCheckedChange={(v) => sel.toggle(m.id, v === true)}
                        aria-label={`Select “${m.subject}”`}
                      />
                    </TableCell>
                    <TableCell className="text-sm font-medium max-w-72 truncate" title={m.subject}>
                      {m.subject}
                    </TableCell>
                    <TableCell className="text-sm max-w-56 truncate" title={m.sender}>
                      {m.sender || '—'}
                    </TableCell>
                    <TableCell className="text-sm max-w-56 truncate" title={m.recipient}>
                      {m.recipient || '—'}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'text-sm text-end tabular-nums',
                        m.score >= 15 && 'text-red-600 dark:text-red-500 font-medium'
                      )}
                    >
                      {m.score.toFixed(1)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{m.action}</Badge>
                    </TableCell>
                    <TableCell className="text-sm whitespace-nowrap" title={formatDateTime(m.createdAt)}>
                      {timeAgo(m.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {confirmDialog}
    </div>
  )
}
