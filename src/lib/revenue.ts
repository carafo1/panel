/**
 * Money figures for the admin dashboard and reports, computed one CURRENCY
 * at a time.
 *
 * What these used to get wrong, and the rule now:
 *   - Totals added USD, EUR and SOS together under a "$" sign. Every figure
 *     is now per currency; nothing is summed across currencies.
 *   - Revenue counted `invoice.total`, which includes wallet credit the
 *     customer spent (creditApplied) — money already counted when it first
 *     came in, or never real money at all (goodwill credit). Revenue is now
 *     the cash received: `amountPaid`.
 *   - A fully refunded invoice (status "refunded") dropped out of revenue AND
 *     its refund was subtracted again: net went negative by the refund. Gross
 *     now counts every invoice that received money, including refunded ones,
 *     and net subtracts each refund once.
 *   - Partially paid invoices were ignored in revenue and outstanding.
 *   - The dashboard read only Payment rows (checkout payments), missing bank
 *     transfers recorded against invoices and renewals. Cash in a period now
 *     comes from the completed Transaction ledger.
 *
 * Pure functions: the routes load rows, these add them up.
 */

export const DEFAULT_CURRENCY = 'USD'

export function cur(c: string | null | undefined): string {
  return (c || DEFAULT_CURRENCY).trim().toUpperCase() || DEFAULT_CURRENCY
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

/** Invoice statuses on which money may have been received. */
const MONEY_RECEIVED_STATUSES = new Set(['paid', 'partially_paid', 'refunded'])
/** Invoice statuses still owed by the customer. */
const OWED_STATUSES = new Set(['unpaid', 'pending', 'partially_paid', 'overdue'])
/** Ledger gateways that are not new money (wallet spends). */
const NON_CASH_GATEWAYS = new Set(['credit', 'balance', 'wallet'])

export interface RevenueInvoice {
  status: string
  type?: string | null
  currency?: string | null
  total: number
  amountPaid?: number | null
  creditApplied?: number | null
  tax?: number | null
  discount?: number | null
  dueDate?: Date | string | null
  userId?: string
}

export interface RevenueTransaction {
  amount: number
  currency?: string | null
  status: string
  gateway?: string | null
  createdAt: Date | string
}

export interface RevenueRefund {
  amount: number
  currency?: string | null
  status?: string | null
  createdAt: Date | string
}

export interface RevenueSubscription {
  status: string
  plan?: { price?: number | null; billingCycle?: string | null; currency?: string | null } | null
}

/** Cash actually received on an invoice (never wallet credit). */
export function cashReceived(inv: RevenueInvoice): number {
  if (inv.type === 'credit_note') return 0
  if (!MONEY_RECEIVED_STATUSES.has(inv.status)) return 0
  return Math.max(0, inv.amountPaid || 0)
}

/** What the customer still owes on an invoice. */
export function balanceOwed(inv: RevenueInvoice): number {
  if (inv.type === 'credit_note' || !OWED_STATUSES.has(inv.status)) return 0
  return Math.max(0, round2(inv.total - (inv.creditApplied || 0) - (inv.amountPaid || 0)))
}

/** How many months one billing cycle represents; null = not recurring. */
export function cycleMonths(billingCycle: string | null | undefined): number | null {
  switch ((billingCycle || 'monthly').toLowerCase()) {
    case 'monthly':
      return 1
    case 'quarterly':
      return 3
    case 'semiannual':
    case 'semi-annual':
      return 6
    case 'annual':
    case 'yearly':
      return 12
    case 'biennial':
      return 24
    case 'triennial':
      return 36
    case 'lifetime':
      return null
    default:
      return 1
  }
}

/** Every currency that appears in any of the money rows, most-used first. */
export function currenciesIn(rows: Array<{ currency?: string | null }>[]): string[] {
  const counts = new Map<string, number>()
  for (const list of rows) for (const r of list) counts.set(cur(r.currency), (counts.get(cur(r.currency)) || 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c)
}

export interface CurrencyMoney {
  currency: string
  mrr: number
  arr: number
  lifetimeSubsExcludedFromMrr: number
  revenueAllTime: number
  revenuePeriod: number
  refundedAllTime: number
  refundedPeriod: number
  netRevenueAllTime: number
  netRevenuePeriod: number
  taxCollected: number
  discountsGiven: number
  outstanding: number
  outstandingCount: number
  overdueCount: number
}

/** All money figures for ONE currency. */
export function moneyForCurrency(opts: {
  currency: string
  since: Date
  now?: Date
  invoices: RevenueInvoice[]
  transactions: RevenueTransaction[]
  refunds: RevenueRefund[]
  subscriptions: RevenueSubscription[]
}): CurrencyMoney {
  const c = cur(opts.currency)
  const now = opts.now ?? new Date()
  const invs = opts.invoices.filter((i) => cur(i.currency) === c)

  let revenueAllTime = 0
  let taxCollected = 0
  let discountsGiven = 0
  let outstanding = 0
  let outstandingCount = 0
  let overdueCount = 0
  for (const i of invs) {
    const cash = cashReceived(i)
    revenueAllTime += cash
    if (i.status === 'paid') {
      taxCollected += i.tax || 0
      discountsGiven += i.discount || 0
    }
    const owed = balanceOwed(i)
    if (owed > 0) {
      outstanding += owed
      outstandingCount++
      if (i.status === 'overdue' || (i.dueDate && new Date(i.dueDate).getTime() < now.getTime())) overdueCount++
    }
  }

  const revenuePeriod = opts.transactions
    .filter(
      (t) =>
        t.status === 'completed' &&
        cur(t.currency) === c &&
        !NON_CASH_GATEWAYS.has((t.gateway || '').toLowerCase()) &&
        new Date(t.createdAt).getTime() >= opts.since.getTime()
    )
    .reduce((s, t) => s + (t.amount || 0), 0)

  const refunds = opts.refunds.filter((r) => cur(r.currency) === c && r.status !== 'failed')
  const refundedAllTime = refunds.reduce((s, r) => s + (r.amount || 0), 0)
  const refundedPeriod = refunds
    .filter((r) => new Date(r.createdAt).getTime() >= opts.since.getTime())
    .reduce((s, r) => s + (r.amount || 0), 0)

  let mrr = 0
  let lifetimeExcluded = 0
  for (const s of opts.subscriptions) {
    if (s.status !== 'active' && s.status !== 'trialing') continue
    if (cur(s.plan?.currency) !== c) continue
    const months = cycleMonths(s.plan?.billingCycle)
    if (months === null) {
      lifetimeExcluded++
      continue
    }
    mrr += (s.plan?.price || 0) / months
  }

  return {
    currency: c,
    mrr: round2(mrr),
    arr: round2(mrr * 12),
    lifetimeSubsExcludedFromMrr: lifetimeExcluded,
    revenueAllTime: round2(revenueAllTime),
    revenuePeriod: round2(revenuePeriod),
    refundedAllTime: round2(refundedAllTime),
    refundedPeriod: round2(refundedPeriod),
    netRevenueAllTime: round2(revenueAllTime - refundedAllTime),
    netRevenuePeriod: round2(revenuePeriod - refundedPeriod),
    taxCollected: round2(taxCollected),
    discountsGiven: round2(discountsGiven),
    outstanding: round2(outstanding),
    outstandingCount,
    overdueCount,
  }
}
