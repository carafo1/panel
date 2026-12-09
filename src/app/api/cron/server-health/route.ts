import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { safeCompare } from '@/lib/security'
import { runServerHealthSweep } from '@/lib/vps/provisioner'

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
 * POST /api/cron/server-health
 *
 * Health-check every server in service (SSH + Docker + Caddy) and record
 * healthStatus / lastHealthCheckAt. Driven by the worker every 10 minutes;
 * servers checked in the last 5 minutes are skipped.
 */
export async function POST(request: Request) {
  if (!(await authorise(request))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const r = await runServerHealthSweep()
    return NextResponse.json({
      checked: r.checked,
      skipped: r.skipped,
      unhealthy: r.results.filter((x) => x.status !== 'healthy').map((x) => ({ name: x.name, status: x.status })),
    })
  } catch (err) {
    console.error('[cron/server-health] failed:', err)
    return NextResponse.json({ error: 'Server health sweep failed' }, { status: 500 })
  }
}
