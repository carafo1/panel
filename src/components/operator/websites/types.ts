/** Client-side shapes of the website endpoints (Dates arrive as strings). */
import type { listWebsites, websiteDetail, websiteFacets } from '@/lib/operator-websites'
import type { LiveWebsiteState } from '@/lib/operator-website-actions'
import type { Serialized } from '../customers/types'

export type WebsiteListResponse = Serialized<Awaited<ReturnType<typeof listWebsites>>> & {
  facets?: Serialized<Awaited<ReturnType<typeof websiteFacets>>>
}
export type WebsiteRow = WebsiteListResponse['websites'][number]
export type WebsiteDetail = Serialized<NonNullable<Awaited<ReturnType<typeof websiteDetail>>>> & {
  viewer: { id: string; role: string }
}
export type WebsiteLive = Serialized<LiveWebsiteState>

export const fmtMB = (mb: number | null | undefined) =>
  mb == null ? '—' : mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB` : `${Math.round(mb)} MB`
export const fmtGB = (gb: number | null | undefined) => (gb == null ? '—' : `${Number(gb.toFixed(2))} GB`)
export const fmtBytes = (b: number) =>
  b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`
