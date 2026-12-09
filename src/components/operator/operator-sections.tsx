'use client'

/**
 * Renders one operator-console section. Dashboard and Customers are the new
 * operator screens; the other sections host the existing admin panels, grouped
 * by job, with their own sub-tabs (kept in the URL as ?sub=…). Panels load on
 * demand so the console does not ship every admin screen up front.
 */
import dynamic from 'next/dynamic'
import type { ReactNode } from 'react'
import { Clock } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { LoadingRows, PageHeader, useOperatorNav } from './ui'
import type { OperatorSection } from './operator-nav'

const loading = () => <LoadingRows rows={6} label="Loading section" />
const lazy = <T,>(loader: () => Promise<T>) => dynamic(loader as never, { loading }) as React.ComponentType<Record<string, unknown>>

const OperatorDashboard = lazy(() => import('./operator-dashboard').then((m) => m.OperatorDashboard))
const CustomersSection = lazy(() => import('./customers/customers-section').then((m) => m.CustomersSection))

const BillingAdminPanel = lazy(() => import('@/components/admin/billing-admin-panel').then((m) => m.BillingAdminPanel))
const PlansAdminPanel = lazy(() => import('@/components/admin/plans-admin-panel').then((m) => m.PlansAdminPanel))
const PromotionsAdminPanel = lazy(() => import('@/components/admin/promotions-admin-panel').then((m) => m.PromotionsAdminPanel))
const ReferralsAdminCard = lazy(() => import('@/components/admin/referrals-admin-card').then((m) => m.ReferralsAdminCard))
const ReportsAdminPanel = lazy(() => import('@/components/admin/reports-admin-panel').then((m) => m.ReportsAdminPanel))
const PaymentMethodsPanel = lazy(() => import('@/components/admin/payment-methods-panel').then((m) => m.PaymentMethodsPanel))
const GatewaysAdminPanel = lazy(() => import('@/components/admin/gateways-admin-panel').then((m) => m.GatewaysAdminPanel))

const InfrastructurePanel = lazy(() => import('@/components/admin/infrastructure-panel').then((m) => m.InfrastructurePanel))
const CapacityPanel = lazy(() => import('@/components/admin/capacity-panel').then((m) => m.CapacityPanel))
const ServersPanel = lazy(() => import('@/components/admin/servers-panel').then((m) => m.ServersPanel))
const BackupsAdminPanel = lazy(() => import('@/components/admin/backups-admin-panel').then((m) => m.BackupsAdminPanel))
const JobQueuePanel = lazy(() => import('@/components/admin/job-queue-panel').then((m) => m.JobQueuePanel))
const UsageAdminPanel = lazy(() => import('@/components/admin/usage-admin-panel').then((m) => m.UsageAdminPanel))
const ProvisioningPanel = lazy(() => import('@/components/provisioning/provisioning-panel'))

const SupportPanel = lazy(() => import('@/components/support/support-panel'))
const IncidentsAdminPanel = lazy(() => import('@/components/admin/incidents-admin-panel').then((m) => m.IncidentsAdminPanel))
const BroadcastPanel = lazy(() => import('@/components/admin/broadcast-panel').then((m) => m.BroadcastPanel))
const HelpAdminPanel = lazy(() => import('@/components/admin/help-admin-panel').then((m) => m.HelpAdminPanel))

const CmsPanel = lazy(() => import('@/components/admin/cms-panel').then((m) => m.CmsPanel))
const TemplatesAdminPanel = lazy(() => import('@/components/admin/templates-admin-panel').then((m) => m.TemplatesAdminPanel))

const EmailCenter = lazy(() => import('@/components/admin/mail-server-admin'))

const DomainPricingPanel = lazy(() => import('@/components/admin/domain-pricing-panel').then((m) => m.DomainPricingPanel))
const DynadotAdminCard = lazy(() => import('@/components/admin/dynadot-admin-card').then((m) => m.DynadotAdminCard))
const CloudflareAdminCard = lazy(() => import('@/components/admin/cloudflare-admin-card').then((m) => m.CloudflareAdminCard))

const SettingsPanel = lazy(() => import('@/components/settings/settings-panel'))

interface SubTab {
  id: string
  label: string
  render: () => ReactNode
  /** Other ?sub= values that open this tab (deep links). */
  aliases?: string[]
}

function SectionTabs({ label, tabs, sub, onSub }: { label: string; tabs: SubTab[]; sub?: string; onSub: (id: string) => void }) {
  const active = tabs.find((t) => t.id === sub || t.aliases?.includes(sub || ''))?.id ?? tabs[0]!.id
  return (
    <Tabs value={active} onValueChange={onSub} className="space-y-4">
      <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <TabsList className="w-max" aria-label={`${label} sections`}>
          {tabs.map((t) => (
            <TabsTrigger key={t.id} value={t.id}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {tabs.map((t) => (
        <TabsContent key={t.id} value={t.id} className="mt-0">
          {t.id === active ? t.render() : null}
        </TabsContent>
      ))}
    </Tabs>
  )
}

/** For sections that are planned but not built yet. Says so plainly. */
function ComingNext({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2 text-muted-foreground">
          <Clock className="size-4" aria-hidden />
          <span className="text-xs font-medium uppercase tracking-wide">Coming next</span>
        </div>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{body}</CardDescription>
      </CardHeader>
      {children && <CardContent className="flex flex-wrap gap-2">{children}</CardContent>}
    </Card>
  )
}

export function OperatorSectionView({
  section,
  sub,
  customerId,
  customerTab,
  isSuperAdmin,
  onSub,
}: {
  section: OperatorSection
  sub?: string
  customerId?: string
  customerTab?: string
  isSuperAdmin: boolean
  onSub: (sub: string) => void
}) {
  const navigate = useOperatorNav()

  switch (section) {
    case 'dashboard':
      return <OperatorDashboard />

    case 'customers':
      return <CustomersSection customerId={customerId} customerTab={customerTab} sub={sub} />

    case 'websites':
      return (
        <div className="space-y-4">
          <PageHeader title="Websites" description="Every hosted website across all customers." />
          <ComingNext
            title="Platform-wide website list"
            body="A searchable list of every website with status, server and owner is being built. Until then, open a customer to see and act on their websites, or use Infrastructure for servers and capacity."
          >
            <Button variant="outline" size="sm" onClick={() => navigate({ section: 'customers' })}>
              Open Customers
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate({ section: 'infrastructure', sub: 'capacity' })}>
              Capacity per server
            </Button>
          </ComingNext>
        </div>
      )

    case 'domains':
      return (
        <div className="space-y-4">
          <PageHeader title="Domains" description="Domain prices, the registrar account and Cloudflare." />
          <SectionTabs
            label="Domains"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'pricing', label: 'Pricing', render: () => <DomainPricingPanel /> },
              {
                id: 'registrar',
                label: 'Registrar & DNS',
                render: () => (
                  <div className="space-y-4">
                    <DynadotAdminCard />
                    <CloudflareAdminCard />
                  </div>
                ),
              },
              {
                id: 'all',
                label: 'All domains',
                render: () => (
                  <ComingNext
                    title="Platform-wide domain list"
                    body="A list of every domain with expiry, auto-renew and owner is being built. Expiring domains already appear on the Dashboard, and each customer's domains are in Customer 360 → Domains."
                  >
                    <Button variant="outline" size="sm" onClick={() => navigate({ section: 'dashboard' })}>
                      Dashboard alerts
                    </Button>
                  </ComingNext>
                ),
              },
            ]}
          />
        </div>
      )

    case 'email':
      return <EmailCenter />

    case 'billing':
      return (
        <div className="space-y-4">
          <PageHeader title="Billing" description="Payments, invoices, subscriptions, plans and revenue." />
          <SectionTabs
            label="Billing"
            sub={sub}
            onSub={onSub}
            tabs={[
              {
                id: 'payments',
                label: 'Payments & invoices',
                aliases: ['invoices', 'subscriptions'],
                render: () => (
                  <BillingAdminPanel
                    key={sub || 'payments'}
                    initialTab={sub === 'invoices' || sub === 'subscriptions' ? sub : 'payments'}
                  />
                ),
              },
              { id: 'plans', label: 'Plans', render: () => <PlansAdminPanel /> },
              {
                id: 'discounts',
                label: 'Discounts',
                render: () => (
                  <div className="space-y-4">
                    <PromotionsAdminPanel />
                    <ReferralsAdminCard />
                  </div>
                ),
              },
              { id: 'reports', label: 'Reports', render: () => <ReportsAdminPanel /> },
              ...(isSuperAdmin
                ? [
                    { id: 'payment-methods', label: 'Payment methods', render: () => <PaymentMethodsPanel /> },
                    { id: 'gateways', label: 'Gateways', render: () => <GatewaysAdminPanel /> },
                  ]
                : []),
            ]}
          />
        </div>
      )

    case 'infrastructure':
      return (
        <div className="space-y-4">
          <PageHeader title="Infrastructure" description="Hosts, capacity, backups and background jobs." />
          <SectionTabs
            label="Infrastructure"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'overview', label: 'Overview', render: () => <InfrastructurePanel /> },
              { id: 'servers', label: 'Servers', render: () => <ServersPanel /> },
              { id: 'capacity', label: 'Capacity', render: () => <CapacityPanel /> },
              { id: 'backups', label: 'Backups', render: () => <BackupsAdminPanel /> },
              { id: 'jobs', label: 'Job queue', render: () => <JobQueuePanel /> },
              { id: 'usage', label: 'Usage', render: () => <UsageAdminPanel /> },
              { id: 'provisioning', label: 'Provisioning', render: () => <ProvisioningPanel /> },
            ]}
          />
        </div>
      )

    case 'support':
      return (
        <div className="space-y-4">
          <PageHeader title="Support" description="Tickets, the public status page, announcements and help articles." />
          <SectionTabs
            label="Support"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'tickets', label: 'Tickets', render: () => <SupportPanel staff /> },
              { id: 'status', label: 'Status incidents', render: () => <IncidentsAdminPanel /> },
              { id: 'announcements', label: 'Announcements', render: () => <BroadcastPanel /> },
              { id: 'help', label: 'Help centre', render: () => <HelpAdminPanel /> },
            ]}
          />
        </div>
      )

    case 'content':
      return (
        <div className="space-y-4">
          <PageHeader title="Content" description="Public website content and site templates." />
          <SectionTabs
            label="Content"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'cms', label: 'Website content', render: () => <CmsPanel /> },
              { id: 'templates', label: 'Templates', render: () => <TemplatesAdminPanel /> },
            ]}
          />
        </div>
      )

    case 'security':
      return (
        <div className="space-y-4">
          <PageHeader title="Security & audit" description="Who did what, sign-in activity and security events." />
          <ComingNext
            title="Platform audit log and security events"
            body="A searchable, filterable audit log across all accounts is being built. The latest events already show on the Dashboard, and each customer's audit trail is in Customer 360 → Audit."
          >
            <Button variant="outline" size="sm" onClick={() => navigate({ section: 'dashboard' })}>
              Recent activity
            </Button>
          </ComingNext>
        </div>
      )

    case 'team':
      return (
        <div className="space-y-4">
          <PageHeader title="Admin team" description="Operator accounts, roles and their two-factor status." />
          <ComingNext
            title="Team management"
            body="Inviting operators and managing roles from here is being built. Operator accounts can already be listed and opened from Customers with the Operators filter."
          >
            <Button variant="outline" size="sm" onClick={() => navigate({ section: 'customers', sub: 'operators' })}>
              Show operator accounts
            </Button>
          </ComingNext>
        </div>
      )

    case 'settings':
      return (
        <div className="space-y-4">
          <SectionTabs
            label="Settings"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'account', label: 'My account', render: () => <SettingsPanel /> },
              {
                id: 'platform',
                label: 'Platform',
                render: () => (
                  <ComingNext
                    title="Platform settings"
                    body="Brand, email delivery and security policy settings in one place are being built. Registrar and Cloudflare settings are under Domains → Registrar & DNS; payment settings under Billing."
                  >
                    <Button variant="outline" size="sm" onClick={() => navigate({ section: 'domains', sub: 'registrar' })}>
                      Registrar & DNS
                    </Button>
                  </ComingNext>
                ),
              },
            ]}
          />
        </div>
      )
  }
}
