'use client'

/**
 * Small building blocks shared by every operator-console screen: tone badges,
 * loading / empty / error states, date and money formatting, and the console
 * navigation context (so any screen can link to "the place to act").
 */
import { createContext, useContext, type ReactNode } from 'react'
import { AlertTriangle, Inbox, Loader2, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { formatMoney } from '@/lib/currency'
import { roleLabel } from '@/lib/roles'

// ── Navigation ───────────────────────────────────────────────────────────

/** A place in the operator console. Mirrors ConsoleTarget on the server. */
export interface ConsoleTarget {
  section: string
  sub?: string
  customerId?: string
  customerTab?: string
  /** Websites: one site's page. */
  siteId?: string
  /** Domains: one domain's page. */
  domainId?: string
  /** Websites / Domains: only this customer's. */
  ownerId?: string
}

export const OperatorNavContext = createContext<(target: ConsoleTarget) => void>(() => {})

/** Navigate inside the operator console (keeps the URL in step). */
export function useOperatorNav() {
  return useContext(OperatorNavContext)
}

// ── Formatting ───────────────────────────────────────────────────────────

export const money = (amount: number | null | undefined, currency: string | null | undefined) =>
  formatMoney(Number(amount) || 0, currency || 'USD')

export function fmtDate(d: string | Date | null | undefined): string {
  if (!d) return '—'
  const date = new Date(d)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function fmtDateTime(d: string | Date | null | undefined): string {
  if (!d) return '—'
  const date = new Date(d)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** "3 h ago", "in 12 d" — for scanning; the exact time goes in a title. */
export function relTime(d: string | Date | null | undefined, now = Date.now()): string {
  if (!d) return '—'
  const t = new Date(d).getTime()
  if (Number.isNaN(t)) return '—'
  const diff = t - now
  const abs = Math.abs(diff)
  const unit =
    abs < 60_000 ? 'just now'
    : abs < 3_600_000 ? `${Math.round(abs / 60_000)} min`
    : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)} h`
    : `${Math.round(abs / 86_400_000)} d`
  if (unit === 'just now') return unit
  return diff < 0 ? `${unit} ago` : `in ${unit}`
}

// ── Badges ───────────────────────────────────────────────────────────────

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

const TONE: Record<Tone, string> = {
  success: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-900',
  warning: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-900',
  danger: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-900',
  info: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-900',
  neutral: 'bg-muted text-muted-foreground border-border',
}

export function ToneBadge({ tone, children, className, title }: { tone: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <Badge variant="outline" className={cn(TONE[tone], className)} title={title}>
      {children}
    </Badge>
  )
}

/** Tone for the many status words used across billing, sites and tickets. */
export function toneFor(status: string | null | undefined): Tone {
  switch ((status || '').toLowerCase()) {
    case 'active':
    case 'running':
    case 'paid':
    case 'completed':
    case 'up':
    case 'healthy':
    case 'resolved':
      return 'success'
    case 'pending':
    case 'unpaid':
    case 'partially_paid':
    case 'trialing':
    case 'creating':
    case 'deploying':
    case 'waiting_customer':
    case 'open':
    case 'suspended':
    case 'past_due':
    case 'degraded':
      return 'warning'
    case 'fraud':
    case 'failed':
    case 'error':
    case 'down':
    case 'overdue':
    case 'expired':
    case 'refunded':
      return 'danger'
    default:
      return 'neutral'
  }
}

export function StatusBadge({ status, title }: { status: string | null | undefined; title?: string }) {
  const s = status || 'unknown'
  return (
    <ToneBadge tone={toneFor(s)} title={title}>
      {s.replace(/_/g, ' ')}
    </ToneBadge>
  )
}

export function RoleBadge({ role }: { role: string }) {
  return <ToneBadge tone={role === 'admin' || role === 'super_admin' ? 'info' : 'neutral'}>{roleLabel(role)}</ToneBadge>
}

// ── States ───────────────────────────────────────────────────────────────

export function LoadingRows({ rows = 5, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="space-y-2" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  )
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
      <span className="flex items-center gap-2 text-destructive">
        <AlertTriangle className="size-4 shrink-0" aria-hidden />
        {message}
      </span>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          <RefreshCw className="size-4" /> Try again
        </Button>
      )}
    </div>
  )
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed px-4 py-10 text-center">
      <Inbox className="mb-1 size-6 text-muted-foreground" aria-hidden />
      <p className="text-sm font-medium">{title}</p>
      {body && <p className="max-w-md text-sm text-muted-foreground">{body}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  )
}

export function InlineSpinner({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="size-4 animate-spin" aria-hidden /> {label}
    </span>
  )
}

/** Label / value pairs for profile-style panels. */
export function FieldList({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-0.5 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** "Section header" used at the top of every console screen. */
export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

// ── Lists ────────────────────────────────────────────────────────────────

export const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** A labelled native select for list filters. */
export function FilterSelect({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string
  label: string
  value: string
  onChange: (v: string) => void
  options: Array<{ value: string; label: string }>
}) {
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      <select id={id} className={selectClass} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  )
}

/** Previous / next pagination under a list. */
export function Pager({ page, pages, busy, onPage }: { page: number; pages: number; busy?: boolean; onPage: (p: number) => void }) {
  return (
    <nav className="mt-3 flex items-center justify-between gap-2" aria-label="Pagination">
      <span className="text-xs text-muted-foreground tabular-nums">
        Page {page} of {pages}
      </span>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1 || busy} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button variant="outline" size="sm" disabled={page >= pages || busy} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </nav>
  )
}
