/** Client-side shapes of the operator domain endpoints (Dates arrive as strings). */
import type { domainDetail, listOperatorDomains } from '@/lib/operator-domains'
import type { Serialized } from '../customers/types'

export type DomainListResponse = Serialized<Awaited<ReturnType<typeof listOperatorDomains>>>
export type DomainRow = DomainListResponse['domains'][number]
export type DomainDetail = Serialized<NonNullable<Awaited<ReturnType<typeof domainDetail>>>> & {
  viewer: { id: string; role: string }
}
