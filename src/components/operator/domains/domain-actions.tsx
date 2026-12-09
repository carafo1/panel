'use client'

/**
 * Operator actions on one domain → POST /api/admin/domains/[id]/actions.
 * Only actions backed by an existing, safe library function are offered, and
 * only where they apply (registrar-managed vs external). Each needs a reason.
 */
import { BadgeCheck, BellRing, ChevronDown, Loader2, RefreshCcw, Repeat, SearchCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useReasonedAction } from '../use-reasoned-action'
import type { DomainDetail } from './types'

export function DomainActions({ data, reload }: { data: DomainDetail; reload: () => Promise<void> }) {
  const d = data.domain
  const { run, busy, dialog } = useReasonedAction(`/admin/domains/${d.id}/actions`, reload)
  const superAdmin = data.viewer.role === 'super_admin'
  // Legacy rows (active, never challenged) can be re-checked too: a pass backfills the proof.
  const unverified = data.verification.required && !data.verification.verified
  const placeholder = 'e.g. Ticket #1234: customer asked us to check'
  const removed = d.status === 'deleted'

  return (
    <>
      {/* Non-modal: the menu opens a dialog; a modal menu left the page unclickable after that dialog closed. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="sm" disabled={!!busy || removed} title={removed ? 'Removed from the panel' : undefined}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            Domain actions <ChevronDown className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="truncate">{d.name}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {unverified && (
            <DropdownMenuItem
              onClick={() =>
                void run('recheck_verification', {
                  title: `Re-check ownership of ${d.name}?`,
                  body: 'Looks up the TXT challenge, the customer’s websites and our nameservers now. If any proves control, the domain becomes active.',
                  cta: 'Run check',
                  placeholder,
                })
              }
            >
              <SearchCheck className="size-4" /> Re-run verification check
            </DropdownMenuItem>
          )}
          {unverified && superAdmin && (
            <DropdownMenuItem
              onClick={() =>
                void run('mark_verified', {
                  title: `Mark ${d.name} verified by hand?`,
                  body: 'Only when the owner has proved control another way (for example a registrar screenshot checked in a ticket). The domain becomes active and can carry DNS and mail. This is audited with your reason.',
                  cta: 'Mark verified',
                  destructive: true,
                  placeholder: 'e.g. Ticket #1234: registrar account screenshot matches the customer',
                })
              }
            >
              <BadgeCheck className="size-4" /> Mark verified…
            </DropdownMenuItem>
          )}
          {d.managed && (
            <>
              <DropdownMenuItem
                onClick={() =>
                  void run('sync_registrar', {
                    title: `Sync ${d.name} from the registrar?`,
                    body: 'Reads the status, expiry and nameservers from the registrar and stores them. Nothing is changed at the registrar.',
                    cta: 'Sync',
                    placeholder,
                  })
                }
              >
                <RefreshCcw className="size-4" /> Sync from registrar
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!d.expiresAt}
                onClick={() =>
                  void run('resend_reminder', {
                    title: `Send ${d.user.email} an expiry reminder?`,
                    body: 'They get a panel notification and an email with the expiry date and what to do.',
                    cta: 'Send reminder',
                    placeholder: 'e.g. Customer says they missed the 7-day reminder',
                  })
                }
              >
                <BellRing className="size-4" /> Re-send renewal reminder
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() =>
                  void run(
                    'set_auto_renew',
                    {
                      title: `Turn auto-renew ${d.autoRenew ? 'off' : 'on'} for ${d.name}?`,
                      body: d.autoRenew
                        ? 'No renewal invoice is raised; the customer must renew it themselves before it expires.'
                        : 'A renewal invoice is raised 30 days before expiry and the domain renews once it is paid.',
                      cta: d.autoRenew ? 'Turn off' : 'Turn on',
                      placeholder,
                    },
                    { enabled: !d.autoRenew }
                  )
                }
              >
                <Repeat className="size-4" /> Turn auto-renew {d.autoRenew ? 'off' : 'on'}
              </DropdownMenuItem>
            </>
          )}
          {!unverified && !d.managed && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              External domain, verified. Registration actions happen at its own registrar.
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog}
    </>
  )
}
