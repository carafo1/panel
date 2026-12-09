'use client'

/**
 * Renders one operator-console section. Dashboard, Customers, Websites,
 * Domains, Security & audit, Admin team and Settings → Platform are operator
 * screens; the other sections host the existing admin panels, grouped
 * by job, with their own sub-tabs (kept in the URL as ?sub=…). Panels load on
 * demand so the console does not ship every admin screen up front.
 */
import dynamic from 'next/dynamic'
import type { ReactNode } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { LoadingRows, PageHeader } from './ui'
import type { OperatorSection } from './operator-nav'

const loading = () => <LoadingRows rows={6} label="Loading section" />
const lazy = <T,>(loader: () => Promise<T>) => dynamic(loader as never, { loading }) as React.ComponentType<Record<string, unknown>>

const OperatorDashboard = lazy(() => import('./operator-dashboard').then((m) => m.OperatorDashboard))
const CustomersSection = lazy(() => import('./customers/customers-section').then((m) => m.CustomersSection))
const WebsitesSection = lazy(() => import('./websites/websites-section').then((m) => m.WebsitesSection))
const DomainsList = lazy(() => import('./domains/domains-list').then((m) => m.DomainsList))
const DomainDetailView = lazy(() => import('./domains/domain-detail').then((m) => m.DomainDetailView))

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

const AuditLog = lazy(() => import('./security/audit-log').then((m) => m.AuditLog))
const SignInSecurity = lazy(() => import('./security/sign-in-security').then((m) => m.SignInSecurity))
const OperatorSessions = lazy(() => import('./security/operator-sessions').then((m) => m.OperatorSessions))
const SupportAccessLog = lazy(() => import('./security/support-access-log').then((m) => m.SupportAccessLog))
const ApiKeysOverview = lazy(() => import('./security/api-keys-overview').then((m) => m.ApiKeysOverview))
const TeamSection = lazy(() => import('./team/team-section').then((m) => m.TeamSection))
const PlatformSettings = lazy(() => import('./platform/platform-settings').then((m) => m.PlatformSettings))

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

export function OperatorSectionView({
  section,
  sub,
  customerId,
  customerTab,
  siteId,
  domainId,
  ownerId,
  isSuperAdmin,
  onSub,
}: {
  section: OperatorSection
  sub?: string
  customerId?: string
  customerTab?: string
  siteId?: string
  domainId?: string
  ownerId?: string
  isSuperAdmin: boolean
  onSub: (sub: string) => void
}) {
  switch (section) {
    case 'dashboard':
      return <OperatorDashboard />

    case 'customers':
      return <CustomersSection customerId={customerId} customerTab={customerTab} sub={sub} />

    case 'websites':
      return <WebsitesSection siteId={siteId} ownerId={ownerId} />

    case 'domains':
      if (domainId) return <DomainDetailView key={domainId} domainId={domainId} />
      return (
        <div className="space-y-4">
          <PageHeader title="Domains" description="Every customer's domains, domain prices, the registrar account and Cloudflare." />
          <SectionTabs
            label="Domains"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'all', label: 'All domains', render: () => <DomainsList key={ownerId ?? 'all'} ownerId={ownerId} /> },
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
          <PageHeader title="Security & audit" description="Who did what, sign-in activity, operator and support sessions, and API keys." />
          <SectionTabs
            label="Security"
            sub={sub}
            onSub={onSub}
            tabs={[
              { id: 'audit', label: 'Audit log', render: () => <AuditLog isSuperAdmin={isSuperAdmin} /> },
              { id: 'sign-ins', label: 'Sign-ins', render: () => <SignInSecurity /> },
              { id: 'sessions', label: 'Operator sessions', render: () => <OperatorSessions /> },
              { id: 'support', label: 'Support access', render: () => <SupportAccessLog /> },
              { id: 'api-keys', label: 'API keys', render: () => <ApiKeysOverview /> },
            ]}
          />
        </div>
      )

    case 'team':
      return <TeamSection />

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
                render: () => <PlatformSettings />,
              },
            ]}
          />
        </div>
      )
  }
}
