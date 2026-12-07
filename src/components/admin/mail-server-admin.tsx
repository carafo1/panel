'use client'

/**
 * Admin → Email centre.
 *
 * One place for everything on the mail server: the customer email-hosting
 * accounts (the existing EmailAdminPanel), every mailbox, the outbound queue,
 * quarantine, logs, brute-force bans and service health.
 *
 * The status strip is loaded on open; each other tab fetches only the first
 * time it is opened and then stays mounted, so switching back is instant and
 * keeps filters and selections. Actions that change a count refresh the strip.
 */
import { useState, type ReactNode } from 'react'
import { Mail } from 'lucide-react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import EmailAdminPanel from '@/components/admin/email-admin-panel'
import { StatusStrip } from './mail-server/status-strip'
import { MailboxesTab } from './mail-server/mailboxes-tab'
import { QueueTab } from './mail-server/queue-tab'
import { QuarantineTab } from './mail-server/quarantine-tab'
import { LogsTab } from './mail-server/logs-tab'
import { SecurityTab } from './mail-server/security-tab'
import { HealthTab } from './mail-server/health-tab'
import { RefreshButton, VIEW_URL, useMailView, type MailTab, type Overview } from './mail-server/shared'

const TABS: { value: MailTab; label: string }[] = [
  { value: 'customers', label: 'Customers' },
  { value: 'mailboxes', label: 'Mailboxes' },
  { value: 'queue', label: 'Queue' },
  { value: 'quarantine', label: 'Quarantine' },
  { value: 'logs', label: 'Logs' },
  { value: 'security', label: 'Security' },
  { value: 'health', label: 'Health' },
]

export default function EmailCenter() {
  const overview = useMailView<Overview>(`${VIEW_URL}?view=overview`)
  const [tab, setTab] = useState<MailTab>('customers')
  const [visited, setVisited] = useState<Set<MailTab>>(() => new Set(['customers']))

  const open = (next: MailTab) => {
    setTab(next)
    setVisited((v) => (v.has(next) ? v : new Set(v).add(next)))
  }

  const version = overview.data?.health?.version

  const panel = (value: MailTab, node: ReactNode) => (
    <TabsContent value={value} forceMount className="mt-2 data-[state=inactive]:hidden">
      {visited.has(value) ? node : null}
    </TabsContent>
  )

  return (
    <section className="space-y-4" aria-labelledby="email-center-title">
      <div className="flex flex-wrap items-end gap-3">
        <div className="me-auto">
          <h2 id="email-center-title" className="text-lg font-semibold flex items-center gap-2">
            <Mail className="h-5 w-5 text-primary" aria-hidden />
            Email
          </h2>
          <p className="text-sm text-muted-foreground">
            Mail server status, customers and operations
            {version && <span className="text-xs"> · Mailcow {version}</span>}
          </p>
        </div>
        <RefreshButton
          onClick={overview.reload}
          refreshing={overview.refreshing}
          label="Refresh mail server status"
        />
      </div>

      <StatusStrip
        overview={overview.data}
        loading={overview.loading}
        error={overview.error}
        refreshing={overview.refreshing}
        onRetry={overview.reload}
        activeTab={tab}
        onOpen={open}
      />

      <Tabs value={tab} onValueChange={(v) => open(v as MailTab)}>
        <TabsList className="flex flex-wrap h-auto w-full sm:w-fit justify-start">
          {TABS.map((t) => (
            <TabsTrigger key={t.value} value={t.value} className="flex-none">
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>

        {panel('customers', <EmailAdminPanel />)}
        {panel('mailboxes', <MailboxesTab />)}
        {panel('queue', <QueueTab onChanged={overview.reload} />)}
        {panel('quarantine', <QuarantineTab onChanged={overview.reload} />)}
        {panel('logs', <LogsTab />)}
        {panel('security', <SecurityTab onChanged={overview.reload} />)}
        {panel(
          'health',
          <HealthTab
            overview={overview.data}
            loading={overview.loading}
            error={overview.error}
            refreshing={overview.refreshing}
            onReload={overview.reload}
          />
        )}
      </Tabs>
    </section>
  )
}
