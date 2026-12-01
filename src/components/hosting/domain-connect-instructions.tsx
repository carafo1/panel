'use client'

/**
 * The one place that tells a customer what to change to connect a domain.
 * Used by the website wizard's success screen and by Domains & SSL, from the
 * method stored on the domain record (see domain-connect.ts).
 */
import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { connectPlan, UNKNOWN_SERVER_ADDRESS, type ConnectRecord } from './domain-connect'

function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 shrink-0"
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          },
          () => toast.error('Could not copy. Select the text instead.')
        )
      }}
    >
      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </Button>
  )
}

function RecordRow({ r }: { r: ConnectRecord }) {
  return (
    <li className="grid gap-1 rounded-md bg-muted/50 px-3 py-2 text-xs sm:grid-cols-[4rem_minmax(0,8rem)_minmax(0,1fr)] sm:items-center sm:gap-3">
      <span>
        <span className="text-muted-foreground sm:sr-only">Type </span>
        <span className="font-mono font-medium">{r.type}</span>
      </span>
      <span className="min-w-0 break-all">
        <span className="text-muted-foreground sm:sr-only">Name </span>
        <span className="font-mono">{r.name}</span>
      </span>
      <span className="min-w-0">
        <span className="text-muted-foreground sm:sr-only">Value </span>
        {r.values ? (
          <span className="flex flex-col gap-0.5">
            {r.values.map((v) => (
              <span key={v} className="flex min-w-0 items-center gap-1">
                <span className="min-w-0 break-all font-mono">{v}</span>
                <CopyValue value={v} label={`${r.type} value`} />
              </span>
            ))}
          </span>
        ) : (
          <span className="text-amber-700 dark:text-amber-400">{UNKNOWN_SERVER_ADDRESS}</span>
        )}
      </span>
    </li>
  )
}

export function DomainConnectInstructions({
  domain,
  method,
  nameservers,
  ips,
  txtPrefix,
  verificationToken,
  compact = false,
}: {
  domain: string
  method?: string | null
  nameservers?: string[] | null
  ips?: string[] | null
  txtPrefix?: string | null
  verificationToken?: string | null
  /** Drop the intro sentence (when the surrounding UI already explains it). */
  compact?: boolean
}) {
  const plan = connectPlan({ domain, method, nameservers, ips, txtPrefix, verificationToken })

  if (plan.where === 'registrar') {
    return (
      <div className="space-y-2" data-testid="connect-nameservers">
        {!compact && (
          <p className="text-xs text-muted-foreground">
            Sign in where you registered <span className="font-mono">{plan.zone}</span> and replace its nameservers
            with these two:
          </p>
        )}
        {plan.nameservers.length > 0 ? (
          <ul className="space-y-1">
            {plan.nameservers.map((ns) => (
              <li key={ns} className="flex items-center gap-1 rounded-md bg-muted/50 px-3 py-1 font-mono text-xs">
                <span className="min-w-0 flex-1 break-all">{ns}</span>
                <CopyValue value={ns} label="nameserver" />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-amber-700 dark:text-amber-400">Ask support for the nameservers to use.</p>
        )}
        <p className="text-[11px] text-muted-foreground">
          Registrar changes usually apply within an hour, occasionally up to 24.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-2" data-testid="connect-records">
      {!compact && (
        <p className="text-xs text-muted-foreground">
          {plan.method === 'nameserver'
            ? <>Add {plan.records.length === 1 ? 'this record' : 'these records'} where the DNS for <span className="font-mono">{plan.zone}</span> is managed. It hands <span className="font-mono">{domain}</span> to us; the rest of <span className="font-mono">{plan.zone}</span> is unchanged.</>
            : <>Add {plan.records.length === 1 ? 'this record' : 'these records'} where the DNS for <span className="font-mono">{plan.zone}</span> is managed.</>}
        </p>
      )}
      <div className="hidden grid-cols-[4rem_minmax(0,8rem)_minmax(0,1fr)] gap-3 px-3 text-[11px] font-medium text-muted-foreground sm:grid" aria-hidden>
        <span>Type</span>
        <span>Name</span>
        <span>Value</span>
      </div>
      <ul className="space-y-1">
        {plan.records.map((r) => (
          <RecordRow key={`${r.type}-${r.name}`} r={r} />
        ))}
      </ul>
      {plan.method === 'nameserver' && plan.records[0]?.type === 'NS' && (
        <p className="text-[11px] text-muted-foreground">
          Add one NS record per value, both with the name <span className="font-mono">{plan.records[0].name}</span>.
        </p>
      )}
    </div>
  )
}
