'use client'

/**
 * Pieces shared by the audit log and the sign-in screens: who acted (with the
 * admin behind a support session), where the resource lives in the console,
 * a short browser name, and the entry detail dialog with the (already
 * redacted) metadata pretty-printed.
 */
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { FieldList, ToneBadge, fmtDateTime, useOperatorNav } from '../ui'
import type { AuditEntry } from './types'

/** "Chrome on Windows" from a user-agent string; the full string goes in a title. */
export function uaSummary(ua: string | null | undefined): string {
  if (!ua) return '—'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl|wget|python|node|bun|axios|okhttp/i.test(ua)
              ? 'Script'
              : 'Browser'
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return os ? `${browser} on ${os}` : browser
}

const linkClass =
  'max-w-full truncate rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** Actor email (links to Customer 360) and, during support access, the admin really acting. */
export function ActorLine({ e }: { e: AuditEntry }) {
  const navigate = useOperatorNav()
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {e.actor ? (
        <button
          type="button"
          className={`${linkClass} text-xs font-medium`}
          onClick={(ev) => {
            ev.stopPropagation()
            navigate({ section: 'customers', customerId: e.actor!.id })
          }}
          title={`Open ${e.actor.email} in Customer 360`}
        >
          {e.actor.email}
        </button>
      ) : (
        <span className="text-xs text-muted-foreground">{typeof e.metadata.email === 'string' ? `${e.metadata.email} (no account)` : 'System / anonymous'}</span>
      )}
      {e.impersonatedBy && (
        <span className="text-[11px] text-amber-800 dark:text-amber-300">
          Support access by {e.impersonatedBy.email ?? e.impersonatedBy.id}
        </span>
      )}
    </span>
  )
}

/** The resource, as a link to its console page where there is one. */
export function TargetLink({ e }: { e: AuditEntry }) {
  const navigate = useOperatorNav()
  const label = e.resourceLabel ?? (e.resourceId ? `${e.resource} ${e.resourceId.slice(0, 10)}${e.resourceId.length > 10 ? '…' : ''}` : e.resource)
  if (!e.target) return <span className="text-xs text-muted-foreground">{label}</span>
  return (
    <button
      type="button"
      className={`${linkClass} block text-xs`}
      onClick={(ev) => {
        ev.stopPropagation()
        navigate(e.target!)
      }}
      title={`Open this ${e.resource} in the console`}
    >
      {label}
    </button>
  )
}

export function AuditStatus({ status }: { status: string }) {
  return <ToneBadge tone={status === 'success' ? 'success' : status === 'failure' ? 'danger' : 'neutral'}>{status}</ToneBadge>
}

export function AuditDetailDialog({ entry, onClose }: { entry: AuditEntry | null; onClose: () => void }) {
  return (
    <Dialog open={!!entry} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        {entry && (
          <>
            <DialogHeader>
              <DialogTitle className="break-all font-mono text-base">{entry.action}</DialogTitle>
              <DialogDescription>{fmtDateTime(entry.at)} · entry {entry.id}</DialogDescription>
            </DialogHeader>
            <FieldList
              items={[
                ['Actor', <ActorLine key="a" e={entry} />],
                ['Status', <AuditStatus key="s" status={entry.status} />],
                ['Resource', <TargetLink key="t" e={entry} />],
                ['Resource id', <span key="r" className="break-all font-mono text-xs">{entry.resourceId ?? '—'}</span>],
                ['IP address', entry.ip ?? '—'],
                ['Browser', <span key="u" title={entry.userAgent ?? undefined}>{uaSummary(entry.userAgent)}</span>],
              ]}
            />
            {entry.userAgent && <p className="break-all text-xs text-muted-foreground">{entry.userAgent}</p>}
            <div className="space-y-1">
              <h3 className="text-sm font-medium">Details</h3>
              <p className="text-xs text-muted-foreground">Passwords, tokens and keys are never shown.</p>
              <pre className="max-h-80 overflow-auto rounded-md border bg-muted/40 p-3 text-xs leading-relaxed">
                {Object.keys(entry.metadata).length ? JSON.stringify(entry.metadata, null, 2) : 'No details recorded.'}
              </pre>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
