/**
 * Server choice for a new website
 * ===============================
 *
 * Used by website creation and create-and-import. A server is chosen by its
 * real free resources (its RAM and disk minus what the sites on it are
 * allotted, and minus measured use when the health check recorded it) rather
 * than by the number of sites on it. When no server can take the site the
 * customer gets a plain 503 and the operators get one alert (at most hourly),
 * instead of the old "No active servers available. Add a server in admin
 * panel first." shown to customers.
 */
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'

export interface ServerCandidate {
  id: string
  name: string
  createdAt: Date
  dockerInstalled: boolean
  ramGB: number
  storageGB: number
  usedRamGB: number
  usedStorageGB: number
  /** Sum of resourceRamMB of the sites on it. */
  allottedRamMB: number
  /** Sum of resourceStorageGB of the sites on it. */
  allottedStorageGB: number
}

export interface SiteNeeds {
  ramMB: number
  storageGB: number
}

/** Free RAM (MB) and disk (GB): capacity minus the larger of allotted and measured use. */
export function freeResources(s: ServerCandidate): { ramMB: number; storageGB: number } {
  const ramMB = s.ramGB * 1024 - Math.max(s.allottedRamMB, (s.usedRamGB || 0) * 1024)
  const storageGB = s.storageGB - Math.max(s.allottedStorageGB, s.usedStorageGB || 0)
  return { ramMB, storageGB }
}

/**
 * Pick the server with the most free memory that can take the site. Servers
 * with Docker come first. RAM is overcommitted up to 2x (sites rarely use
 * their whole allowance at once); disk is not. Null when none fits.
 */
export function chooseServer(candidates: ServerCandidate[], need: SiteNeeds): ServerCandidate | null {
  const fits = candidates
    .map((s) => ({ s, free: freeResources(s) }))
    .filter(({ s, free }) => {
      const ramHeadroom = free.ramMB + s.ramGB * 1024 // allow 2x overcommit
      return ramHeadroom >= need.ramMB && free.storageGB >= need.storageGB
    })
  fits.sort((a, b) => {
    if (a.s.dockerInstalled !== b.s.dockerInstalled) return a.s.dockerInstalled ? -1 : 1
    if (b.free.ramMB !== a.free.ramMB) return b.free.ramMB - a.free.ramMB
    if (b.free.storageGB !== a.free.storageGB) return b.free.storageGB - a.free.storageGB
    return a.s.createdAt.getTime() - b.s.createdAt.getTime()
  })
  return fits[0]?.s ?? null
}

/** Load active servers with what their sites are allotted. */
export async function loadServerCandidates(): Promise<ServerCandidate[]> {
  const servers = await db.server.findMany({ where: { status: 'active' } })
  if (servers.length === 0) return []
  const sums = await db.project.groupBy({
    by: ['serverId'],
    where: { serverId: { in: servers.map((s) => s.id) } },
    _sum: { resourceRamMB: true, resourceStorageGB: true },
  })
  const byServer = new Map(sums.map((r) => [r.serverId, r._sum]))
  return servers.map((s) => ({
    id: s.id,
    name: s.name,
    createdAt: s.createdAt,
    dockerInstalled: s.dockerInstalled,
    ramGB: s.ramGB,
    storageGB: s.storageGB,
    usedRamGB: s.usedRamGB,
    usedStorageGB: s.usedStorageGB,
    allottedRamMB: byServer.get(s.id)?.resourceRamMB ?? 0,
    allottedStorageGB: byServer.get(s.id)?.resourceStorageGB ?? 0,
  }))
}

/** The server for a new site, or null (call noCapacityResponse then). */
export async function pickServerForSite(need: SiteNeeds) {
  const chosen = chooseServer(await loadServerCandidates(), need)
  if (!chosen) return null
  return db.server.findUnique({ where: { id: chosen.id } })
}

/** Customer-facing text when no server can take a new website. */
export const NO_CAPACITY_MESSAGE =
  "We can't create new websites right now. Our team has been notified; please try again later."

/**
 * Tell the platform admins (in-app notification), at most once an hour
 * across all panel processes. Never throws.
 */
export async function alertOperatorsNoCapacity(detail: string): Promise<void> {
  try {
    const name = 'alert:no-server-capacity'
    const now = new Date()
    const until = new Date(now.getTime() + 60 * 60 * 1000)
    const taken = await db.cronLock.updateMany({
      where: { name, lockedUntil: { lte: now } },
      data: { holder: 'alert', lockedUntil: until },
    })
    if (taken.count === 0) {
      const exists = await db.cronLock.findUnique({ where: { name }, select: { name: true } })
      if (exists) return
      await db.cronLock.create({ data: { name, holder: 'alert', lockedUntil: until } })
    }
    const admins = await db.user.findMany({
      where: { role: { in: ['admin', 'super_admin'] }, status: 'active' },
      select: { id: true },
    })
    const { createNotification } = await import('@/lib/notifications')
    for (const a of admins) {
      await createNotification({
        userId: a.id,
        title: 'No server can take new websites',
        message: `A customer could not create a website: ${detail}. Add a server or free capacity in Admin > Servers.`,
        type: 'error',
        link: '/admin',
        category: 'security',
      }).catch(() => {})
    }
    console.error(`[server-capacity] no server can take a new website: ${detail}`)
  } catch (err) {
    console.error('[server-capacity] could not alert operators:', err)
  }
}

/** 503 for the customer, plus the operator alert. */
export async function noCapacityResponse(need: SiteNeeds): Promise<NextResponse> {
  await alertOperatorsNoCapacity(`needs ${need.ramMB} MB RAM and ${need.storageGB} GB disk`)
  return NextResponse.json({ error: NO_CAPACITY_MESSAGE, code: 'NO_CAPACITY' }, { status: 503 })
}
