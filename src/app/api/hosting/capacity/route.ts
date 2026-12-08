import { NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth'
import { loadServerCandidates, chooseServer, NO_CAPACITY_MESSAGE, alertOperatorsNoCapacity } from '@/lib/vps/server-capacity'

/**
 * GET /api/hosting/capacity
 *
 * Can a new website be placed right now? The new-website wizard asks before
 * the customer uploads a backup or confirms, so nobody uploads gigabytes only
 * to be told at the end that no server can take the site. Says nothing about
 * the servers themselves.
 *
 *   200 { available: true }
 *   200 { available: false, message }   (operators are alerted)
 */
export async function GET(request: Request) {
  const decoded = await authenticateRequest(request)
  if (!decoded) {
    return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  }
  const need = { ramMB: 1024, storageGB: 10 }
  try {
    const ok = chooseServer(await loadServerCandidates(), need) !== null
    if (ok) return NextResponse.json({ available: true })
    await alertOperatorsNoCapacity('the new-website wizard found no server with room')
    return NextResponse.json({ available: false, message: NO_CAPACITY_MESSAGE })
  } catch (err) {
    console.error('[hosting/capacity]', err)
    // Do not block the wizard on a failed check; creation re-checks anyway.
    return NextResponse.json({ available: true })
  }
}
