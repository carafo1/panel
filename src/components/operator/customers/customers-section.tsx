'use client'

import { CustomersList } from './customers-list'
import { Customer360View } from './customer-360'

/** Customers: the list, or one customer's 360 page when ?customer= is set. */
export function CustomersSection({ customerId, customerTab, sub }: { customerId?: string; customerTab?: string; sub?: string }) {
  if (customerId) return <Customer360View key={customerId} customerId={customerId} tab={customerTab} />
  return <CustomersList scope={sub === 'operators' ? 'operators' : sub === 'all' ? 'all' : 'customers'} />
}
