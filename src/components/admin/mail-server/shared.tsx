'use client'

/**
 * Shared plumbing for the Admin → Email centre: the same-origin API helper,
 * a small fetch hook, selection state for bulk tables, formatting helpers and
 * the loading / empty / error blocks every tab uses.
 *
 * Types come from `@/lib/mail-admin` as type-only imports, so none of that
 * server module (crypto, Mailcow client) reaches the browser bundle.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { formatDistanceToNowStrict } from 'date-fns'
import { AlertTriangle, RefreshCw, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

export type {
  AdminLogEntry,
  AdminLogKind,
  AdminMailbox,
  AdminQuarantineItem,
  MailHealth,
  MailService,
  QueueItem,
  SecurityOverview,
} from '@/lib/mail-admin'
import type { MailHealth } from '@/lib/mail-admin'

// One list for server and browser; mail-constants has no server-only imports.
export { CORE_MAIL_SERVICES } from '@/lib/mail-constants'

export const LOG_KINDS = [
  { value: 'postfix', label: 'Postfix (SMTP)' },
  { value: 'dovecot', label: 'Dovecot (IMAP/POP3)' },
  { value: 'rspamd-history', label: 'Rspamd history' },
  { value: 'sogo', label: 'SOGo webmail' },
  { value: 'netfilter', label: 'Netfilter (bans)' },
  { value: 'ratelimited', label: 'Rate limited' },
  { value: 'api', label: 'Mailcow API' },
  { value: 'acme', label: 'ACME certificates' },
  { value: 'watchdog', label: 'Watchdog' },
] as const

export interface Overview {
  /** null when the health lookup failed but other counts loaded. */
  health: MailHealth | null
  queued: number | null
  deferred: number | null
  quarantined: number | null
  activeBans: number | null
}

export type MailTab =
  | 'customers'
  | 'mailboxes'
  | 'queue'
  | 'quarantine'
  | 'logs'
  | 'security'
  | 'health'

export const VIEW_URL = '/api/admin/mail-server'
export const ACTION_URL = '/api/admin/mail-server/actions'

/** The httpOnly session cookie authenticates same-origin requests. */
export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    throw new Error((data as { error?: string })?.error || `Request failed (${res.status})`)
  }
  return data as T
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

/**
 * Fetch a view and keep it. `loading` is true until data for the current URL
 * has arrived; `refreshing` is true while a manual reload is in flight (the
 * previous data stays on screen). State is only set from promise callbacks,
 * so the effect never sets state synchronously.
 */
export function useMailView<T>(url: string) {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: string | null }>(
    { key: null, data: null, error: null }
  )
  const [nonce, setNonce] = useState(0)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    let cancelled = false
    api<T>(url).then(
      (data) => {
        if (cancelled) return
        setState({ key: url, data, error: null })
        setRefreshing(false)
      },
      (e) => {
        if (cancelled) return
        setState((s) => ({ key: url, data: s.key === url ? s.data : null, error: errorText(e, 'Could not load') }))
        setRefreshing(false)
      }
    )
    return () => {
      cancelled = true
    }
  }, [url, nonce])

  const reload = useCallback(() => {
    setRefreshing(true)
    setNonce((n) => n + 1)
  }, [])

  const current = state.key === url
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: !current,
    refreshing,
    reload,
  }
}

/** POST an action; toasts the outcome and returns the response, or null on failure. */
export function useMailAction() {
  const [busy, setBusy] = useState<string | null>(null)
  const run = useCallback(
    async <R = { success: boolean },>(
      key: string,
      body: Record<string, unknown>,
      success?: string
    ): Promise<R | null> => {
      setBusy(key)
      try {
        const res = await api<R>(ACTION_URL, { method: 'POST', body: JSON.stringify(body) })
        if (success) toast.success(success)
        return res
      } catch (e) {
        toast.error(errorText(e, 'The action failed'))
        return null
      } finally {
        setBusy(null)
      }
    },
    []
  )
  return { busy, run }
}

/** Multi-select over a list of ids; drops ids that are no longer listed. */
export function useSelection<K extends string | number>(available: K[]) {
  const [picked, setPicked] = useState<Set<K>>(new Set())
  const selected = useMemo(() => {
    const live = new Set(available)
    return [...picked].filter((k) => live.has(k))
  }, [picked, available])
  const allSelected = available.length > 0 && selected.length === available.length
  const toggle = (k: K, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (on) next.add(k)
      else next.delete(k)
      return next
    })
  const toggleAll = (on: boolean) => setPicked(on ? new Set(available) : new Set())
  const clear = () => setPicked(new Set())
  return {
    selected,
    isSelected: (k: K) => picked.has(k),
    allSelected,
    someSelected: selected.length > 0 && !allSelected,
    toggle,
    toggleAll,
    clear,
  }
}

// ─── Formatting ────────────────────────────────────────────────────────────

export function formatBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`
}

/** Docker timestamps carry nanoseconds; trim to milliseconds before parsing. */
export function parseDate(v: string | null | undefined): Date | null {
  if (!v) return null
  const d = new Date(v.replace(/(\.\d{3})\d+/, '$1'))
  return Number.isNaN(d.getTime()) ? null : d
}

export function timeAgo(v: string | null | undefined): string {
  const d = parseDate(v)
  return d ? formatDistanceToNowStrict(d, { addSuffix: true }) : '—'
}

export function formatDateTime(v: string | null | undefined): string {
  const d = parseDate(v)
  return d
    ? d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : '—'
}

export function formatDuration(seconds: number): string {
  if (!seconds) return '—'
  if (seconds % 86400 === 0) return `${seconds / 86400} d`
  if (seconds % 3600 === 0) return `${seconds / 3600} h`
  if (seconds % 60 === 0) return `${seconds / 60} min`
  return `${seconds} s`
}

// ─── State blocks ──────────────────────────────────────────────────────────

export function LoadingRows({ rows = 5, label }: { rows?: number; label: string }) {
  return (
    <div className="p-4 space-y-2" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon
  title: string
  children?: ReactNode
}) {
  return (
    <div className="py-12 px-4 text-center text-muted-foreground" role="status">
      <Icon className="h-8 w-8 mx-auto mb-3 opacity-40" aria-hidden />
      <p className="font-medium text-foreground">{title}</p>
      {children && <p className="text-sm mt-1">{children}</p>}
    </div>
  )
}

export function ErrorState({
  message,
  onRetry,
  retrying,
  className,
}: {
  message: string
  onRetry: () => void
  retrying?: boolean
  className?: string
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-wrap items-center gap-3 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm',
        className
      )}
    >
      <AlertTriangle className="h-4 w-4 text-destructive shrink-0" aria-hidden />
      <span className="flex-1 min-w-48">{message}</span>
      <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
        <RefreshCw className={cn('h-4 w-4 me-1', retrying && 'animate-spin')} aria-hidden />
        Try again
      </Button>
    </div>
  )
}

export function RefreshButton({
  onClick,
  refreshing,
  label,
}: {
  onClick: () => void
  refreshing: boolean
  label: string
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={refreshing}
      aria-label={label}
      title={label}
    >
      <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} aria-hidden />
    </Button>
  )
}

/** Shared toolbar row: wraps on narrow screens. */
export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('flex flex-wrap items-center gap-2', className)}>{children}</div>
}
