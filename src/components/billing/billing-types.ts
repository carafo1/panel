/** Shared types and formatting for the Billing page. */

export interface CatalogPlan {
  id: string
  name: string
  slug: string
  planType?: string
  description: string
  tagline?: string | null
  badge?: string | null
  popular: boolean
  price: number
  /** Discounted 12-month price. Null when the plan is monthly-only. */
  annualPrice?: number | null
  billingCycle: string
  currency: string
  setupFee?: number
  ram: string
  cpu: string
  storage: string
  bandwidth: string
  websites: number | null
  maxDatabases?: number | null
  highlights?: string[]
  emailMailboxes?: number | null
}

export interface UsageRow {
  key: string
  label: string
  used: number
  limit: number | null
}

export interface CustomerSubscription {
  id: string
  type: 'hosting' | 'email' | 'domain'
  mailDomain: string | null
  status: string
  displayStatus:
    | 'active'
    | 'trialing'
    | 'past_due'
    | 'suspended'
    | 'cancelling'
    | 'awaiting_payment'
    | 'payment_rejected'
    | 'ended'
  isCurrent: boolean
  managedBy: 'panel' | 'stripe'
  currentPeriodStart: string
  currentPeriodEnd: string
  cancelAtPeriodEnd: boolean
  endsOn: string | null
  canResume: boolean
  canCancel: boolean
  canWithdrawOrder: boolean
  autoRenew: boolean
  autoRenewEditable: boolean
  lastRenewalError: string | null
  nextCharge: { amount: number; currency: string; on: string } | null
  lapsesOn: string | null
  canChangePlan: boolean
  planChangeBlockedReason: string | null
  pendingPlanChange: {
    invoiceId: string
    invoiceNumber: string
    toPlanName: string | null
    balanceDue: number
    currency: string
  } | null
  openInvoice: {
    id: string
    number: string
    balanceDue: number
    currency: string
    dueDate: string | null
    overdue: boolean
    suspendOn: string | null
  } | null
  order: { paymentStatus: string; method: string; reference: string | null; createdAt: string } | null
  usage: UsageRow[] | null
  createdAt: string
  plan: {
    id: string
    name: string
    slug: string
    planType: string
    price: number
    annualPrice: number | null
    currency: string
    billingCycle: string
    ram: string
    cpu: string
    storage: string
    bandwidth: string
    projects: number
    emailMailboxes: number | null
  }
}

export interface SubscriptionsResponse {
  subscriptions: CustomerSubscription[]
  subscription: CustomerSubscription | null
  hasDuplicates: boolean
  creditBalance: number
  portalAvailable: boolean
}

export interface InvoiceRow {
  id: string
  number: string
  type: string
  planName: string | null
  domainName: string | null
  items: Array<{ description?: string }>
  /** What it pays for: hosting, email, domain (lib/invoice-document ServiceKind). */
  kind?: 'hosting' | 'email' | 'domain' | 'other'
  kindLabel?: string
  total: number
  balanceDue: number
  currency: string
  status: string
  overdue: boolean
  payable: boolean
  paidAt?: string
  createdAt: string
  dueDate?: string
}

export interface PaymentMethodOption {
  method: string
  displayName: string
  icon: string | null
  sortOrder: number
}

export interface ManualPaymentDetails {
  reference?: string | null
  instructions?: string | null
  accounts?: Array<{
    label?: string | null
    accountName?: string | null
    accountNumber?: string | null
    iban?: string | null
    swift?: string | null
    phone?: string | null
    note?: string | null
  }> | null
}

/** Money in the plan's or invoice's own currency — never a hard-coded "$". */
export function formatMoney(amount: number, currency = 'USD'): string {
  const code = (currency || 'USD').toUpperCase()
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(amount)
  } catch {
    return `${code} ${amount.toFixed(2)}`
  }
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return '—'
  const d = new Date(value)
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

const CYCLE_LABEL: Record<string, string> = {
  monthly: 'month',
  quarterly: 'quarter',
  annual: 'year',
  biennial: '2 years',
}

/** "/month", "/year" … or "one-time" for lifetime plans. */
export function cycleSuffix(cycle: string | null | undefined): string {
  if (cycle === 'lifetime') return ' one-time'
  return `/${CYCLE_LABEL[cycle || 'monthly'] || 'month'}`
}
