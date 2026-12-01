'use client'

/**
 * Mail server health: every Mailcow container with its state, image and
 * uptime, plus disk usage. Uses the overview the strip already loaded, so it
 * costs no extra request.
 */
import { CheckCircle2, HardDrive, Server, XCircle } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'
import {
  CORE_MAIL_SERVICES,
  EmptyState,
  ErrorState,
  LoadingRows,
  RefreshButton,
  Toolbar,
  formatDateTime,
  parseDate,
  type Overview,
} from './shared'
import { formatDistanceToNowStrict } from 'date-fns'

function uptime(startedAt: string): string {
  const d = parseDate(startedAt)
  return d ? formatDistanceToNowStrict(d) : '—'
}

export function HealthTab({
  overview,
  loading,
  error,
  refreshing,
  onReload,
}: {
  overview: Overview | null
  loading: boolean
  error: string | null
  refreshing: boolean
  onReload: () => void
}) {
  const health = overview?.health
  const pct = health?.disk?.usedPercent ?? null

  return (
    <div className="space-y-4">
      <Toolbar>
        <div className="me-auto">
          <h3 className="font-semibold">Service health</h3>
          <p className="text-sm text-muted-foreground">
            {health
              ? `${health.runningCount} of ${health.services.length} containers running${
                  health.version ? ` · Mailcow ${health.version}` : ''
                }`
              : 'Mailcow containers and storage'}
          </p>
        </div>
        <RefreshButton onClick={onReload} refreshing={refreshing} label="Refresh service health" />
      </Toolbar>

      {error && health && <ErrorState message={error} onRetry={onReload} retrying={refreshing} />}

      {health?.disk && (
        <Card>
          <CardContent className="py-4 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <HardDrive className="h-4 w-4 text-muted-foreground" aria-hidden />
              <span className="font-medium">Mail storage</span>
              <span className="ms-auto text-muted-foreground tabular-nums">
                {health.disk.used || '—'} of {health.disk.total || '—'}
                {pct !== null && ` (${pct}%)`}
              </span>
            </div>
            {pct !== null && (
              <Progress
                value={pct}
                aria-label={`Mail storage ${pct}% used`}
                className={cn(
                  pct >= 90 && '[&>[data-slot=progress-indicator]]:bg-red-600',
                  pct >= 80 && pct < 90 && '[&>[data-slot=progress-indicator]]:bg-amber-500'
                )}
              />
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <LoadingRows label="Loading services" rows={8} />
          ) : !health ? (
            <div className="p-4">
              <ErrorState
                message={error || 'Could not load service health.'}
                onRetry={onReload}
                retrying={refreshing}
              />
            </div>
          ) : health.services.length === 0 ? (
            <EmptyState icon={Server} title="No containers reported">
              The mail server returned no container status.
            </EmptyState>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Service</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Uptime</TableHead>
                  <TableHead>Image</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {health.services.map((s) => {
                  const core = CORE_MAIL_SERVICES.includes(s.name)
                  return (
                    <TableRow key={s.name} className={cn(!s.running && core && 'bg-red-500/5')}>
                      <TableCell className="font-medium">
                        <span className="flex items-center gap-2">
                          {s.name}
                          {core && (
                            <Badge variant="outline" className="text-[10px] px-1.5">
                              core
                            </Badge>
                          )}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span
                          className={cn(
                            'inline-flex items-center gap-1.5 text-sm',
                            s.running
                              ? 'text-emerald-600 dark:text-emerald-500'
                              : core
                                ? 'text-red-600 dark:text-red-500'
                                : 'text-amber-600 dark:text-amber-500'
                          )}
                        >
                          {s.running ? (
                            <CheckCircle2 className="h-4 w-4" aria-hidden />
                          ) : (
                            <XCircle className="h-4 w-4" aria-hidden />
                          )}
                          {s.state}
                        </span>
                      </TableCell>
                      <TableCell className="text-sm whitespace-nowrap">
                        {s.running ? (
                          <span title={`Started ${formatDateTime(s.startedAt)}`}>
                            {uptime(s.startedAt)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {s.image || '—'}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
