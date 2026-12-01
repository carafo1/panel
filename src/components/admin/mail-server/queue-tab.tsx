'use client'

/**
 * Outbound queue: messages Postfix has not delivered yet. Operators can
 * retry, hold, release or delete selected messages, or retry the whole queue.
 */
import { useMemo, useState } from 'react'
import { Inbox, Loader2, Pause, Play, Search, Send, Trash2, RotateCw } from 'lucide-react'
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
  useSelection,
  type QueueItem,
} from './shared'

const queueBadge: Record<string, string> = {
  deferred: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30',
  hold: 'bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/30',
  active: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30',
}

type BulkAction = 'deliver' | 'hold' | 'unhold' | 'delete'

export function QueueTab({ onChanged }: { onChanged: () => void }) {
  const view = useMailView<{ items: QueueItem[] }>(`${VIEW_URL}?view=queue`)
  const { busy, run } = useMailAction()
  const [confirm, confirmDialog] = useConfirmDialog()
  const [q, setQ] = useState('')

  const items = useMemo(() => view.data?.items ?? [], [view.data])
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return items
    return items.filter(
      (m) =>
        m.id.toLowerCase().includes(needle) ||
        m.sender.toLowerCase().includes(needle) ||
        m.recipients.some((r) => r.toLowerCase().includes(needle))
    )
  }, [items, q])
  const ids = useMemo(() => filtered.map((m) => m.id), [filtered])
  const sel = useSelection(ids)

  const after = () => {
    sel.clear()
    view.reload()
    onChanged()
  }

  const bulk = async (action: BulkAction) => {
    const n = sel.selected.length
    if (!n) return
    const noun = `${n} message${n === 1 ? '' : 's'}`
    if (action === 'delete') {
      const ok = await confirm({
        title: `Delete ${noun} from the queue?`,
        body: 'The messages are removed without being delivered and the senders are not notified. This cannot be undone.',
        cta: 'Delete',
        destructive: true,
      })
      if (!ok) return
    }
    const verb = { deliver: 'Retrying', hold: 'Held', unhold: 'Released', delete: 'Deleted' }[action]
    const res = await run(action, { type: 'queue', action, ids: sel.selected }, `${verb} ${noun}`)
    if (res) after()
  }

  const flush = async () => {
    const res = await run('flush', { type: 'queue', action: 'flush' }, 'Retrying every queued message')
    if (res) after()
  }

  const spin = (k: string) => busy === k && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />

  return (
    <div className="space-y-4">
      <Toolbar>
        <div className="me-auto">
          <h3 className="font-semibold">Outbound queue</h3>
          <p className="text-sm text-muted-foreground">
            {view.data
              ? `${items.length} message${items.length === 1 ? '' : 's'} waiting · ${
                  items.filter((m) => m.queue === 'deferred').length
                } deferred`
              : 'Messages the server has not delivered yet'}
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
            placeholder="Sender, recipient or id"
            aria-label="Filter queue"
            className="ps-8 w-full sm:w-56"
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void flush()}
          disabled={busy !== null || items.length === 0}
        >
          {spin('flush') || <RotateCw className="h-4 w-4" aria-hidden />}
          Retry all
        </Button>
        <RefreshButton onClick={view.reload} refreshing={view.refreshing} label="Refresh queue" />
      </Toolbar>

      {sel.selected.length > 0 && (
        <Toolbar className="rounded-md border bg-muted/40 px-3 py-2">
          <span className="text-sm font-medium me-auto" aria-live="polite">
            {sel.selected.length} selected
          </span>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void bulk('deliver')}>
            {spin('deliver') || <Send className="h-4 w-4" aria-hidden />}
            Deliver now
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void bulk('hold')}>
            {spin('hold') || <Pause className="h-4 w-4" aria-hidden />}
            Hold
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void bulk('unhold')}>
            {spin('unhold') || <Play className="h-4 w-4" aria-hidden />}
            Release hold
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="text-destructive hover:text-destructive"
            disabled={busy !== null}
            onClick={() => void bulk('delete')}
          >
            {spin('delete') || <Trash2 className="h-4 w-4" aria-hidden />}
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
            <LoadingRows label="Loading queue" />
          ) : !view.data ? (
            <div className="p-4">
              <ErrorState
                message={view.error || 'Could not load the queue.'}
                onRetry={view.reload}
                retrying={view.refreshing}
              />
            </div>
          ) : items.length === 0 ? (
            <EmptyState icon={Inbox} title="The queue is empty">
              Every outbound message has been handed off.
            </EmptyState>
          ) : filtered.length === 0 ? (
            <EmptyState icon={Search} title="No queued messages match">
              Try a different sender, recipient or queue id.
            </EmptyState>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={sel.allSelected ? true : sel.someSelected ? 'indeterminate' : false}
                      onCheckedChange={(v) => sel.toggleAll(v === true)}
                      aria-label="Select all queued messages"
                    />
                  </TableHead>
                  <TableHead>Queue id</TableHead>
                  <TableHead>Queue</TableHead>
                  <TableHead>Sender</TableHead>
                  <TableHead>Recipients</TableHead>
                  <TableHead className="text-end">Size</TableHead>
                  <TableHead>Arrived</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((m) => (
                  <TableRow key={m.id} data-state={sel.isSelected(m.id) ? 'selected' : undefined}>
                    <TableCell>
                      <Checkbox
                        checked={sel.isSelected(m.id)}
                        onCheckedChange={(v) => sel.toggle(m.id, v === true)}
                        aria-label={`Select message ${m.id}`}
                      />
                    </TableCell>
                    <TableCell className="font-mono text-xs">{m.id}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className={queueBadge[m.queue] || ''}>
                        {m.queue}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-sm max-w-56 truncate" title={m.sender}>
                      {m.sender || <span className="text-muted-foreground">(empty sender)</span>}
                    </TableCell>
                    <TableCell className="text-sm max-w-96 whitespace-normal">
                      {m.recipients.length === 0 ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        <ul className="space-y-0.5">
                          {m.recipients.map((r, i) => (
                            <li key={i} className="break-words">
                              {r}
                            </li>
                          ))}
                        </ul>
                      )}
                    </TableCell>
                    <TableCell className="text-sm text-end tabular-nums whitespace-nowrap">
                      {formatBytes(m.size)}
                    </TableCell>
                    <TableCell className="text-sm whitespace-nowrap" title={formatDateTime(m.arrivedAt)}>
                      {timeAgo(m.arrivedAt)}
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
