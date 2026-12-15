'use client'

/**
 * Operator actions on one website. Every action asks for a written reason
 * and goes to POST /api/admin/websites/[id]/actions, where the rules live and
 * the operator is audited as the actor. Support access (super admin) uses the
 * existing /api/admin/impersonate flow, with its own reason and notice to the
 * customer. Deleting a site is not offered here on purpose.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { Archive, Ban, ChevronDown, LifeBuoy, Loader2, Play, RefreshCw, RotateCcw, Rocket, Square } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useReasonDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isOperator } from '@/lib/roles'
import { useReasonedAction } from '../use-reasoned-action'
import type { WebsiteDetail } from './types'
import { hasCompletedRun, siteWords } from '@/lib/site-type'

export function WebsiteActions({ data, reload }: { data: WebsiteDetail; reload: () => Promise<void> }) {
  const w = data.website
  const { run, busy, dialog } = useReasonedAction(`/admin/websites/${w.id}/actions`, reload)
  const [askReason, supportDialog] = useReasonDialog()
  const [starting, setStarting] = useState(false)

  const suspended = w.status === 'suspended'
  const superAdmin = data.viewer.role === 'super_admin'
  const canSupport = superAdmin && !isOperator(w.user.role) && w.user.id !== data.viewer.id
  const hasContainer = !!w.containerName
  // Coded apps are redeployed; a managed WordPress site is installed once and
  // then has its settings re-applied to the same files and database.
  const words = siteWords(w, { installed: hasCompletedRun({ lastDeployedAt: w.lastDeployedAt, deployments: w.deployments }) })
  const runBody = !words.managed
    ? 'The site is rebuilt from its source. The current version keeps serving until the new one is ready. The deployment is recorded under the owner, with you as the actor.'
    : words.noun === 'install'
      ? 'WordPress is installed with a fresh database. The run is recorded under the owner, with you as the actor.'
      : 'Configuration, PHP limits and HTTPS are re-applied to the same files and database; content is not changed. The site may be unavailable for a few seconds. Recorded under the owner, with you as the actor.'

  const startSupport = async () => {
    const reason = await askReason({
      title: `Log in as ${w.user.email}?`,
      body: 'You see the panel exactly as the customer does for up to 1 hour. Everything you do is logged against your admin account, and the customer is notified with your reason. Use "Return to admin" to come back.',
      cta: 'Start support access',
      placeholder: `e.g. Ticket #1234: ${w.name} shows a blank page`,
    })
    if (!reason) return
    setStarting(true)
    try {
      await apiFetch('/admin/impersonate', { method: 'POST', body: JSON.stringify({ userId: w.user.id, switchSession: true, reason }) })
      window.location.assign('/?tab=hosting')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not start support access')
      setStarting(false)
    }
  }

  const placeholder = 'e.g. Ticket #1234: customer reports the site is down'

  return (
    <>
      {canSupport && (
        <Button variant="outline" size="sm" onClick={() => void startSupport()} disabled={starting}>
          <LifeBuoy className="size-4" /> Open as customer
        </Button>
      )}
      {suspended ? (
        <Button
          size="sm"
          disabled={!!busy}
          onClick={() =>
            void run('unsuspend', {
              title: `Unsuspend ${w.name}?`,
              body: words.managed
                ? 'The site is started again on its own files and database and comes back online in a few minutes. The owner is notified.'
                : 'The site is rebuilt from its last deployment and comes back online in a few minutes. The owner is notified.',
              cta: 'Unsuspend website',
              placeholder: 'e.g. Abuse report resolved, ticket #1234',
            })
          }
        >
          {busy === 'unsuspend' ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />} Unsuspend
        </Button>
      ) : (
        <Button
          size="sm"
          disabled={!!busy || !w.server}
          title={!w.server ? 'This website has no server' : undefined}
          onClick={() =>
            void run('redeploy', {
              title: `${words.action} on ${w.name}?`,
              body: runBody,
              cta: words.action,
              placeholder,
            })
          }
        >
          {busy === 'redeploy' ? <Loader2 className="size-4 animate-spin" /> : <Rocket className="size-4" />} {words.action}
        </Button>
      )}
      {/* Non-modal: the menu opens a dialog; a modal menu left the page unclickable after that dialog closed. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" disabled={!!busy}>
            {busy && busy !== 'redeploy' && busy !== 'unsuspend' ? <Loader2 className="size-4 animate-spin" /> : null}
            Website actions <ChevronDown className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="truncate">{w.name}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {!suspended && (
            <DropdownMenuItem
              disabled={!hasContainer}
              onClick={() =>
                void run('restart', {
                  title: `Restart ${w.name}?`,
                  body: 'The container restarts in place; visitors see a few seconds of downtime.',
                  cta: 'Restart',
                  placeholder,
                })
              }
            >
              <RefreshCw className="size-4" /> Restart container
            </DropdownMenuItem>
          )}
          {!suspended && w.status !== 'stopped' && (
            <DropdownMenuItem
              disabled={!hasContainer}
              onClick={() =>
                void run('stop', {
                  title: `Stop ${w.name}?`,
                  body: 'Visitors will see it offline until it is started again. The customer can start it themselves; to keep it offline, suspend it instead.',
                  cta: 'Stop website',
                  destructive: true,
                  placeholder,
                })
              }
            >
              <Square className="size-4" /> Stop
            </DropdownMenuItem>
          )}
          {w.status === 'stopped' && (
            <DropdownMenuItem
              onClick={() =>
                void run('start', {
                  title: `Start ${w.name}?`,
                  body: words.managed
                    ? 'Stopping removed the container, so starting recreates it on the same files and database with the current settings. It is online again in a minute or two.'
                    : 'Stopping removed the container, so starting rebuilds it from the last source. It is online again in a few minutes.',
                  cta: 'Start website',
                  placeholder,
                })
              }
            >
              <Play className="size-4" /> Start
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={data.backupRunning}
            onClick={() =>
              void run('backup', {
                title: `Back up ${w.name} now?`,
                body: 'A full backup (files and databases) is made on the server. It appears in the customer’s backup list with your name in its note.',
                cta: 'Create backup',
                placeholder: 'e.g. Before investigating ticket #1234',
              })
            }
          >
            <Archive className="size-4" /> {data.backupRunning ? 'Backup running…' : 'Create backup'}
          </DropdownMenuItem>
          {!suspended && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() =>
                  void run('suspend', {
                    title: `Suspend ${w.name}?`,
                    body: `The site is stopped and stays offline: the customer cannot ${words.managed ? 'apply settings to' : 'redeploy'} or restart it. Nothing is deleted, and you can unsuspend it any time. The owner is notified with your reason.`,
                    cta: 'Suspend website',
                    destructive: true,
                    placeholder: 'e.g. Phishing page reported by abuse@…, ticket #1234',
                  })
                }
              >
                <Ban className="size-4" /> Suspend…
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog}
      {supportDialog}
    </>
  )
}
