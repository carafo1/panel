/**
 * Duplicate subscriptions report — READ ONLY (dry run). Changes nothing.
 *
 * Lists customers with more than one live subscription (active, trialing,
 * past_due or suspended) for the same product — e.g. Starter AND Professional
 * hosting, which "Select Plan" on Billing used to create — and recommends
 * which one to keep. Email plans are per mail domain, so two email plans on
 * different domains are not duplicates.
 *
 *   cd /opt/apsamo && bun run scripts/find-duplicate-subscriptions.ts
 *   bun run scripts/find-duplicate-subscriptions.ts --json
 *
 * Recommendation: keep the most expensive plan (newest on a tie); cancel the
 * others at period end from Admin → Billing → Subscriptions ("Cancel") and
 * credit any unused paid time. There is deliberately no --apply: deciding on
 * refunds is an operator's call. The same list is served to admins at
 * GET /api/admin/subscriptions?view=duplicates.
 */
import { db } from '../src/lib/db'
import { findDuplicateSubscriptions } from '../src/lib/subscription-rules'

async function main() {
  if (process.argv.includes('--apply')) {
    console.error('This report is read-only. Cancel duplicates from Admin → Billing → Subscriptions.')
    process.exitCode = 2
    return
  }
  const groups = await findDuplicateSubscriptions()

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ dryRun: true, count: groups.length, groups }, null, 2))
    return
  }

  console.log('Duplicate subscriptions (dry run, nothing changed)')
  console.log('='.repeat(60))
  if (!groups.length) {
    console.log('None found: every customer has at most one live subscription per product.')
    return
  }
  for (const g of groups) {
    console.log(`\n${g.email ?? g.userId}  [${g.slot}]`)
    for (const s of g.subscriptions) {
      console.log(
        `  ${s.recommendation === 'keep' ? 'KEEP  ' : 'CANCEL'}  ${s.plan.padEnd(18)} ${s.currency} ${s.price.toFixed(2)}` +
          `  status=${s.status}  since=${s.createdAt.toISOString().slice(0, 10)}` +
          `  period_end=${s.currentPeriodEnd.toISOString().slice(0, 10)}  paid=${s.paidTotal.toFixed(2)}  id=${s.id}`
      )
    }
    console.log(`  → ${g.reason}`)
  }
  console.log(`\n${groups.length} customer(s) affected.`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => db.$disconnect())
