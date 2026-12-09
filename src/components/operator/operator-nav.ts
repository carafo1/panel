/**
 * The operator console's sections, in sidebar order, and the mapping from the
 * customer app's tab names (old links, notifications such as "/?tab=billing",
 * the command palette) onto them.
 */
import {
  CreditCard,
  Globe,
  HardDrive,
  LayoutDashboard,
  LayoutGrid,
  LifeBuoy,
  Mail,
  Server,
  Settings,
  ShieldCheck,
  UserCog,
  Users,
} from 'lucide-react'
import type { DashboardTab } from '@/store/app-store'

export type OperatorSection =
  | 'dashboard'
  | 'customers'
  | 'websites'
  | 'domains'
  | 'email'
  | 'billing'
  | 'infrastructure'
  | 'support'
  | 'content'
  | 'security'
  | 'team'
  | 'settings'

export interface SectionDef {
  id: OperatorSection
  label: string
  icon: React.ElementType
  group: 'Operations' | 'Business' | 'Platform' | 'Administration'
  /** One line for the command palette. */
  hint: string
}

export const OPERATOR_SECTIONS: SectionDef[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, group: 'Operations', hint: 'Alerts, KPIs and recent activity' },
  { id: 'customers', label: 'Customers', icon: Users, group: 'Operations', hint: 'Find a customer, Customer 360' },
  { id: 'websites', label: 'Websites', icon: Server, group: 'Operations', hint: 'All hosted websites' },
  { id: 'domains', label: 'Domains', icon: Globe, group: 'Operations', hint: 'All domains, pricing and registrar' },
  { id: 'email', label: 'Email', icon: Mail, group: 'Operations', hint: 'Mail server, mailboxes, queue' },
  { id: 'billing', label: 'Billing', icon: CreditCard, group: 'Business', hint: 'Payments, invoices, plans, reports' },
  { id: 'infrastructure', label: 'Infrastructure', icon: HardDrive, group: 'Platform', hint: 'Servers, capacity, backups, jobs' },
  { id: 'support', label: 'Support', icon: LifeBuoy, group: 'Platform', hint: 'Tickets, status page, announcements' },
  { id: 'content', label: 'Content', icon: LayoutGrid, group: 'Platform', hint: 'Website content and templates' },
  { id: 'security', label: 'Security & audit', icon: ShieldCheck, group: 'Administration', hint: 'Audit log and security events' },
  { id: 'team', label: 'Admin team', icon: UserCog, group: 'Administration', hint: 'Operator accounts and roles' },
  { id: 'settings', label: 'Settings', icon: Settings, group: 'Administration', hint: 'Your account and platform settings' },
]

export const SECTION_IDS = new Set<string>(OPERATOR_SECTIONS.map((s) => s.id))

export function sectionDef(id: OperatorSection): SectionDef {
  return OPERATOR_SECTIONS.find((s) => s.id === id) ?? OPERATOR_SECTIONS[0]!
}

/**
 * Where a tab name lands in the console. Customer-app tabs map to the
 * matching operator section; anything unknown goes to the dashboard.
 */
export function toSection(tab: string | null | undefined): { section: OperatorSection; sub?: string } {
  if (tab && SECTION_IDS.has(tab)) return { section: tab as OperatorSection }
  switch (tab as DashboardTab | undefined) {
    case 'hosting':
    case 'deployments':
    case 'monitoring':
      return { section: 'websites' }
    case 'provisioning':
      return { section: 'infrastructure', sub: 'provisioning' }
    case 'templates':
      return { section: 'content', sub: 'templates' }
    case 'teams':
      return { section: 'team' }
    default:
      return { section: 'dashboard' }
  }
}

/** Mobile bottom bar: the four most-used sections; "More" opens the drawer. */
export const MOBILE_SECTIONS: OperatorSection[] = ['dashboard', 'customers', 'billing', 'support']
