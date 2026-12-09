'use client'

/**
 * Automation job queue (Infrastructure → Job queue): every background job with
 * its state, attempts and last error; failed jobs can be retried.
 * Moved out of the old single Admin page unchanged in behaviour.
 */
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CheckCircle2, Clock, Loader2, RefreshCw, XCircle } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface Job {
  id: string
  type: string
  status: string
  attempts: number
  maxAttempts: number
  error: string | null
  createdAt: string
}

const FILTERS = ['all', 'queued', 'processing', 'completed', 'failed'] as const

function JobStatusBadge({ status }: { status: string }) {
  const map: Record<string, { className: string; icon: React.ElementType }> = {
    queued: { className: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-900', icon: Clock },
    processing: { className: 'bg-indigo-100 text-indigo-700 border-indigo-200 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-900', icon: Loader2 },
    completed: { className: 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-900', icon: CheckCircle2 },
    failed: { className: 'bg-red-100 text-red-700 border-red-200 dark:bg-red-950 dark:text-red-300 dark:border-red-900', icon: XCircle },
  }
  const cfg = map[status] || map.queued
  const Icon = cfg.icon
  return (
    <Badge variant="outline" className={cfg.className}>
      <Icon className={`size-3 me-1 ${status === 'processing' ? 'animate-spin' : ''}`} aria-hidden />
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </Badge>
  )
}

export function JobQueuePanel() {
  const [jobs, setJobs] = useState<Job[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('all')
  const [retrying, setRetrying] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const res = await apiFetch<{ jobs: Job[] }>('/admin/jobs')
      setJobs(res.jobs || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the job queue')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const retry = async (id: string) => {
    setRetrying(id)
    try {
      await apiFetch(`/admin/jobs/${id}/retry`, { method: 'POST' })
      toast.success('Job queued for retry')
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Retry failed')
    } finally {
      setRetrying(null)
    }
  }

  const shown = (jobs ?? []).filter((j) => filter === 'all' || j.status === filter)

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Job queue</CardTitle>
            <CardDescription>{jobs ? `${jobs.length} automation jobs` : 'Loading…'}</CardDescription>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Filter jobs by status">
            {FILTERS.map((f) => (
              <Button key={f} size="sm" variant={filter === f ? 'default' : 'outline'} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f.charAt(0).toUpperCase() + f.slice(1)}
              </Button>
            ))}
            <Button size="sm" variant="outline" onClick={() => void load()} aria-label="Reload jobs">
              <RefreshCw className="size-4" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {error ? (
          <div className="flex items-center justify-between gap-3 border-t p-4 text-sm text-destructive">
            <span>{error}</span>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        ) : !jobs ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" /> Loading jobs…
          </div>
        ) : (
          <div className="max-h-[32rem] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Attempts</TableHead>
                  <TableHead>Error</TableHead>
                  <TableHead className="text-end">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                      No {filter === 'all' ? '' : `${filter} `}jobs.
                    </TableCell>
                  </TableRow>
                ) : (
                  shown.map((j) => (
                    <TableRow key={j.id}>
                      <TableCell className="font-medium">{j.type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}</TableCell>
                      <TableCell>
                        <JobStatusBadge status={j.status} />
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{new Date(j.createdAt).toLocaleString()}</TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {j.attempts}/{j.maxAttempts}
                      </TableCell>
                      <TableCell className="max-w-[240px] truncate text-xs text-destructive" title={j.error || undefined}>
                        {j.error || '—'}
                      </TableCell>
                      <TableCell className="text-end">
                        {j.status === 'failed' && (
                          <Button size="sm" variant="outline" disabled={retrying === j.id} onClick={() => void retry(j.id)} aria-label={`Retry ${j.type} job`}>
                            {retrying === j.id ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
