/**
 * scripts/normalize-emails.ts
 * ════════════════════════════════════════════════════════════════════════════
 * One-off: lower-case (and trim) every stored account email address, so
 * sign-in, password reset and team invitations treat Foo@x.com and foo@x.com
 * as the same account (the app now stores and looks up lower-case only).
 *
 *   bun run scripts/normalize-emails.ts            DRY RUN — reports, changes nothing
 *   bun run scripts/normalize-emails.ts --apply    applies the safe changes
 *
 * Collisions — two accounts whose addresses differ only by case, or a mixed
 * case address whose lower-case form already exists — are REPORTED and never
 * changed. Resolve them by hand (merge or rename one account), then run again.
 * Also normalises pending team invitations and email-change requests.
 * Take a database backup before --apply.
 * ════════════════════════════════════════════════════════════════════════════
 */
import { db } from '../src/lib/db'

export interface EmailPlan {
  updates: Array<{ id: string; from: string; to: string }>
  collisions: Array<{ normalized: string; accounts: Array<{ id: string; email: string }> }>
}

/** Pure planning step (unit-tested). */
export function planEmailNormalization(users: Array<{ id: string; email: string }>): EmailPlan {
  const byNormalized = new Map<string, Array<{ id: string; email: string }>>()
  for (const u of users) {
    const n = u.email.trim().toLowerCase()
    const list = byNormalized.get(n) ?? []
    list.push(u)
    byNormalized.set(n, list)
  }
  const plan: EmailPlan = { updates: [], collisions: [] }
  for (const [normalized, accounts] of byNormalized) {
    if (accounts.length > 1) {
      plan.collisions.push({ normalized, accounts })
      continue
    }
    const [u] = accounts
    if (u.email !== normalized) plan.updates.push({ id: u.id, from: u.email, to: normalized })
  }
  return plan
}

async function main() {
  const apply = process.argv.includes('--apply')
  const users = await db.user.findMany({ select: { id: true, email: true } })
  const plan = planEmailNormalization(users)

  console.log(`Accounts checked: ${users.length}`)
  console.log(`Addresses to lower-case: ${plan.updates.length}`)
  for (const u of plan.updates) console.log(`  ${u.id}: ${u.from} -> ${u.to}`)
  console.log(`Collisions (NOT changed): ${plan.collisions.length}`)
  for (const c of plan.collisions) {
    console.log(`  ${c.normalized}:`)
    for (const a of c.accounts) console.log(`    ${a.id}  ${a.email}`)
  }

  if (!apply) {
    console.log('\nDry run: nothing was changed. Re-run with --apply to update the addresses listed above.')
    return
  }

  let done = 0
  for (const u of plan.updates) {
    try {
      // Only if still unchanged since we read it.
      const { count } = await db.user.updateMany({ where: { id: u.id, email: u.from }, data: { email: u.to } })
      done += count
    } catch (err) {
      console.error(`  could not update ${u.id}:`, err instanceof Error ? err.message : err)
    }
  }
  // Invitations and change requests are matched by lower-case address too.
  const invites = await db.teamInvitation.findMany({ select: { id: true, email: true } })
  for (const i of invites) {
    const n = i.email.trim().toLowerCase()
    if (n !== i.email) await db.teamInvitation.update({ where: { id: i.id }, data: { email: n } })
  }
  const changes = await db.emailChangeRequest.findMany({ select: { id: true, newEmail: true } })
  for (const c of changes) {
    const n = c.newEmail.trim().toLowerCase()
    if (n !== c.newEmail) await db.emailChangeRequest.update({ where: { id: c.id }, data: { newEmail: n } })
  }
  console.log(`\nUpdated ${done} of ${plan.updates.length} addresses. Collisions left for manual review: ${plan.collisions.length}.`)
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('normalize-emails failed:', err)
      process.exit(1)
    })
}
