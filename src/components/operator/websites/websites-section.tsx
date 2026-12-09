'use client'

import { WebsitesList } from './websites-list'
import { WebsiteDetailView } from './website-detail'

/** Websites: the platform-wide list, or one website's page when ?site= is set. */
export function WebsitesSection({ siteId, ownerId }: { siteId?: string; ownerId?: string }) {
  if (siteId) return <WebsiteDetailView key={siteId} siteId={siteId} />
  return <WebsitesList key={ownerId ?? 'all'} ownerId={ownerId} />
}
