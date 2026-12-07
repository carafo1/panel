'use client'

/**
 * The row of live figures at the top of the email centre. Each figure is a
 * button that opens the tab where the operator can act on it. A count the
 * server could not supply is shown as "—", never as zero.
 */
import { Ban, HardDrive, Inbox, ShieldAlert, Server, type LucideIcon } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { CORE_MAIL_SERVICES, ErrorState, type MailTab, type Overview } from './shared'

type Tone = 'ok' | 'warn' | 'bad' | 'neutral'

const toneText: Record<Tone, string> = {
  ok: 'text-foreground',
  neutral: 'text-foreground',
  warn: 'text-amber-600 dark:text-amber-500',
  bad: 'text-red-600 dark:text-red-500',
}

const toneBorder: Record<Tone, string> = {
  ok: '',
  neutral: '',
  warn: 'border-amber-500/40',
  bad: 'border-red-500/50 bg-red-500/5',
}

function Figure({
  icon: Icon,
  label,
  value,
  detail,
  tone,
  active,
  onClick,
}: {
  icon: LucideIcon
  label: string
  value: string
  detail: string
  tone: Tone
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      aria-label={`${label}: ${value}, ${detail}. Open ${label.toLowerCase()} tab`}
      className={cn(
        'flex flex-col items-start gap-1 rounded-lg border bg-card px-4 py-3 text-start transition-colors',
        'hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:border-ring',
        toneBorder[tone],
        active && 'border-primary ring-1 ring-primary/40'
      )}
    >
      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Icon className="h-3.5 w-3.5" aria-hidden />
        {label}
      </span>
      <span className={cn('text-2xl font-semibold tabular-nums leading-tight', toneText[tone])}>
        {value}
      </span>
      <span className="text-xs text-muted-foreground truncate max-w-full">{detail}</span>
    </button>
  )
}

const count = (n: number | null) => (n === null ? '—' : n.toLocaleString())

export function StatusStrip({
  overview,
  loading,
  error,
  refreshing,
  onRetry,
  activeTab,
  onOpen,
}: {
  overview: Overview | null
  loading: boolean
  error: string | null
  refreshing: boolean
  onRetry: () => void
  activeTab: MailTab
  onOpen: (tab: MailTab) => void
}) {
  if (loading) {
    return (
      <div
        className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3"
        role="status"
        aria-busy="true"
        aria-label="Loading mail server status"
      >
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-[92px] w-full rounded-lg" />
        ))}
      </div>
    )
  }

  if (!overview) {
    return (
      <ErrorState
        message={error || 'Could not load the mail server status.'}
        onRetry={onRetry}
        retrying={refreshing}
      />
    )
  }

  const { health, queued, deferred, quarantined, activeBans } = overview
  const down = health ? health.services.filter((s) => !s.running) : []
  const coreDown = down.filter((s) => CORE_MAIL_SERVICES.includes(s.name))
  const serviceTone: Tone = !health ? 'warn' : coreDown.length ? 'bad' : down.length ? 'warn' : 'ok'
  const serviceDetail = !health
    ? 'Status unavailable'
    : coreDown.length
      ? `Down: ${coreDown.map((s) => s.name).join(', ')}`
      : down.length
        ? `${down.length} non-core stopped`
        : 'All services running'

  const pct = health?.disk?.usedPercent ?? null
  const diskTone: Tone = pct === null ? 'neutral' : pct >= 90 ? 'bad' : pct >= 80 ? 'warn' : 'ok'

  return (
    <div className="space-y-2">
      {error && (
        <ErrorState message={`Status may be out of date: ${error}`} onRetry={onRetry} retrying={refreshing} />
      )}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Figure
          icon={Server}
          label="Services"
          value={health ? `${health.runningCount}/${health.services.length}` : '—'}
          detail={serviceDetail}
          tone={serviceTone}
          active={activeTab === 'health'}
          onClick={() => onOpen('health')}
        />
        <Figure
          icon={Inbox}
          label="Queue"
          value={count(queued)}
          detail={deferred === null ? 'Count unavailable' : `${deferred.toLocaleString()} deferred`}
          tone={deferred ? 'warn' : 'neutral'}
          active={activeTab === 'queue'}
          onClick={() => onOpen('queue')}
        />
        <Figure
          icon={ShieldAlert}
          label="Quarantine"
          value={count(quarantined)}
          detail={quarantined === null ? 'Count unavailable' : 'Held by spam filter'}
          tone="neutral"
          active={activeTab === 'quarantine'}
          onClick={() => onOpen('quarantine')}
        />
        <Figure
          icon={Ban}
          label="Blocked IPs"
          value={count(activeBans)}
          detail={activeBans === null ? 'Count unavailable' : 'Active brute-force bans'}
          tone="neutral"
          active={activeTab === 'security'}
          onClick={() => onOpen('security')}
        />
        <Figure
          icon={HardDrive}
          label="Mail disk"
          value={pct === null ? '—' : `${pct}%`}
          detail={
            health?.disk && health.disk.used
              ? `${health.disk.used} of ${health.disk.total}`
              : 'Usage unavailable'
          }
          tone={diskTone}
          active={false}
          onClick={() => onOpen('health')}
        />
      </div>
    </div>
  )
}
