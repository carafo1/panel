'use client'

/**
 * Server logs, one Mailcow log type at a time. The text filter runs locally
 * over the lines already fetched; kind and line count refetch.
 */
import { useMemo, useState } from 'react'
import { ScrollText, Search } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import {
  EmptyState,
  ErrorState,
  LOG_KINDS,
  LoadingRows,
  RefreshButton,
  Toolbar,
  VIEW_URL,
  parseDate,
  useMailView,
  type AdminLogEntry,
  type AdminLogKind,
} from './shared'

const LIMITS = [100, 200, 500, 1000]

function priorityClass(p: string): string {
  const v = p.toLowerCase()
  if (['emerg', 'alert', 'crit', 'err', 'error', 'danger', 'fatal'].includes(v))
    return 'text-red-600 dark:text-red-400'
  if (['warn', 'warning'].includes(v)) return 'text-amber-600 dark:text-amber-400'
  if (v === 'debug') return 'text-muted-foreground'
  return 'text-foreground'
}

function logTime(iso: string): string {
  const d = parseDate(iso)
  return d
    ? d.toLocaleString(undefined, {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })
    : '—'
}

export function LogsTab() {
  const [kind, setKind] = useState<AdminLogKind>('postfix')
  const [limit, setLimit] = useState(200)
  const [q, setQ] = useState('')
  const view = useMailView<{ kind: AdminLogKind; entries: AdminLogEntry[] }>(
    `${VIEW_URL}?view=logs&kind=${encodeURIComponent(kind)}&limit=${limit}`
  )

  const entries = useMemo(() => view.data?.entries ?? [], [view.data])
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return entries
    return entries.filter(
      (e) =>
        e.message.toLowerCase().includes(needle) ||
        e.program.toLowerCase().includes(needle) ||
        e.priority.toLowerCase().includes(needle)
    )
  }, [entries, q])

  return (
    <div className="space-y-4">
      <Toolbar className="items-end">
        <div className="space-y-1">
          <Label htmlFor="mail-log-kind" className="text-xs text-muted-foreground">
            Log
          </Label>
          <Select value={kind} onValueChange={(v) => setKind(v as AdminLogKind)}>
            <SelectTrigger id="mail-log-kind" className="w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LOG_KINDS.map((k) => (
                <SelectItem key={k.value} value={k.value}>
                  {k.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="mail-log-limit" className="text-xs text-muted-foreground">
            Lines
          </Label>
          <Select value={String(limit)} onValueChange={(v) => setLimit(Number(v))}>
            <SelectTrigger id="mail-log-limit" className="w-24">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LIMITS.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1 flex-1 min-w-48">
          <Label htmlFor="mail-log-filter" className="text-xs text-muted-foreground">
            Filter
          </Label>
          <div className="relative">
            <Search
              className="absolute start-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground"
              aria-hidden
            />
            <Input
              id="mail-log-filter"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Address, IP, queue id…"
              className="ps-8"
            />
          </div>
        </div>
        <RefreshButton onClick={view.reload} refreshing={view.refreshing} label="Refresh logs" />
      </Toolbar>

      {view.error && view.data && (
        <ErrorState message={view.error} onRetry={view.reload} retrying={view.refreshing} />
      )}

      <Card>
        <CardContent className="p-0">
          {view.loading ? (
            <LoadingRows label="Loading logs" rows={10} />
          ) : !view.data ? (
            <div className="p-4">
              <ErrorState
                message={view.error || 'Could not load the logs.'}
                onRetry={view.reload}
                retrying={view.refreshing}
              />
            </div>
          ) : entries.length === 0 ? (
            <EmptyState icon={ScrollText} title="No log lines">
              The server returned no entries for this log.
            </EmptyState>
          ) : filtered.length === 0 ? (
            <EmptyState icon={Search} title="No lines match the filter" />
          ) : (
            <>
              <p className="px-4 pt-3 text-xs text-muted-foreground" aria-live="polite">
                Showing {filtered.length} of {entries.length} lines, newest first
              </p>
              <ol
                className="max-h-[60vh] overflow-auto px-4 py-3 font-mono text-xs leading-relaxed"
                aria-label={`${LOG_KINDS.find((k) => k.value === kind)?.label} log`}
                tabIndex={0}
              >
                {filtered.map((e, i) => (
                  <li
                    key={i}
                    className={cn(
                      'grid grid-cols-[auto_1fr] sm:grid-cols-[auto_auto_1fr] gap-x-3 py-0.5 border-b border-border/40 last:border-0',
                      priorityClass(e.priority)
                    )}
                  >
                    <time className="text-muted-foreground whitespace-nowrap" dateTime={e.time}>
                      {logTime(e.time)}
                    </time>
                    <span className="whitespace-nowrap opacity-80">
                      {e.program}
                      {e.priority && e.priority !== 'info' ? `.${e.priority}` : ''}
                    </span>
                    <span className="col-span-2 sm:col-span-1 break-all whitespace-pre-wrap">{e.message}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
