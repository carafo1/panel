/**
 * Client-side shapes of the customer endpoints, derived from the server code
 * so the two cannot drift: JSON turns every Date into an ISO string.
 */
import type { customer360, listCustomers } from '@/lib/operator-customers'

export type Serialized<T> = T extends Date
  ? string
  : T extends Array<infer U>
    ? Serialized<U>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T

export type Customer360 = Serialized<NonNullable<Awaited<ReturnType<typeof customer360>>>> & {
  viewer: { id: string; role: string }
}
export type CustomerListResponse = Serialized<Awaited<ReturnType<typeof listCustomers>>> & {
  plans?: Array<{ id: string; name: string; planType: string; active: boolean }>
}
export type CustomerRow = CustomerListResponse['customers'][number]

export const CUSTOMER_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'invoices', label: 'Invoices & payments' },
  { id: 'credit', label: 'Credit' },
  { id: 'websites', label: 'Websites' },
  { id: 'domains', label: 'Domains' },
  { id: 'email', label: 'Email' },
  { id: 'tickets', label: 'Tickets' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'audit', label: 'Audit' },
  { id: 'notes', label: 'Notes' },
] as const
export type CustomerTab = (typeof CUSTOMER_TABS)[number]['id']
