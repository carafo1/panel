import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { recordHeartbeat } from '@/lib/health'
import { db } from '@/lib/db'
import { runDomainExpirySweep } from '@/lib/domain-renewals'
import { seedPricing } from '@/lib/pricing'

/**
 * Hourly (worker task "domain-renewals"): expiry reminders (30/7/1 days),
 * the `domain.expiring` webhook event, and billed auto-renewal orders. See
 * lib/domain-renewals.
 *
 * Also seeds the domain price catalogue once when it is empty. That used to
 * happen as a side effect of a customer's GET /api/pricing.
 */
const CRON_API_KEY =
  process.env.CRON_API_KEY &&
  !/^deployhub-cron-key$|^replace-with/.test(process.env.CRON_API_KEY)
    ? process.env.CRON_API_KEY
    : null

async function authorise(request: Request): Promise<boolean> {
  const key = request.headers.get('x-cron-key')
  if (CRON_API_KEY && key && key === CRON_API_KEY) return true
  return Boolean(await requireAdminRole(request))
}

export async function POST(request: Request) {
  try {
    if (!(await authorise(request))) {
      return NextResponse.json({ error: 'Unauthorised' }, { status: 403 })
    }

    let pricingSeeded = 0
    if ((await db.domainPrice.count()) === 0) {
      pricingSeeded = await seedPricing().catch((err) => {
        console.error('[domain-expiry] pricing seed failed:', err)
        return 0
      })
    }

    const result = await runDomainExpirySweep()
    if (result.reminders || result.ordersCreated || result.errors) {
      console.log('[domain-expiry]', JSON.stringify(result))
    }
    await recordHeartbeat(
      'domain-renewals',
      `checked=${result.checked} reminders=${result.reminders} orders=${result.ordersCreated}`
    )
    return NextResponse.json({ success: true, pricingSeeded, ...result })
  } catch (error) {
    console.error('[domain-expiry] failed:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
