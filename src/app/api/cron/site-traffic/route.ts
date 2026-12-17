import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { safeCompare } from '@/lib/security'
import { ingestSiteTraffic } from '@/lib/site-traffic-ingest'

// Same posture as the other sweeps: the cron-key path is disabled entirely
// unless CRON_API_KEY is set to something that is not a placeholder.
const CRON_API_KEY =
  process.env.CRON_API_KEY &&
  !/^deployhub-cron-key$|^replace-with/.test(process.env.CRON_API_KEY)
    ? process.env.CRON_API_KEY
    : null

async function authorise(request: Request): Promise<boolean> {
  const cronKey = request.headers.get('x-cron-key')
  if (CRON_API_KEY && cronKey && safeCompare(cronKey, CRON_API_KEY)) return true
  return Boolean(await requireAdminRole(request))
}

/**
 * POST /api/cron/site-traffic
 *
 * Read new lines from every website's access log into hourly traffic totals
 * (lib/site-traffic-ingest). Driven by the worker every 5 minutes.
 */
export async function POST(request: Request) {
  if (!(await authorise(request))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const r = await ingestSiteTraffic()
    return NextResponse.json(r)
  } catch (err) {
    console.error('[cron/site-traffic] failed:', err)
    return NextResponse.json({ error: 'Site traffic sweep failed' }, { status: 500 })
  }
}
