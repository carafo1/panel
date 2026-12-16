import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { createNotification } from '@/lib/notifications'
import { sendEmail } from '@/lib/email'
import {
  runAutoRenewals,
  NOT_STRIPE_MANAGED,
  acquireCronLease,
  releaseCronLease,
} from '@/lib/renewals'
import { runEmailLifecycle } from '@/lib/email-lifecycle'
import {
  OVERDUE_GRACE_DAYS,
  oldestUnpaidInvoice,
  suspendSubscriptionForNonPayment,
  isEmailPlanSlug,
  hasOtherHostingInGoodStanding,
  EXPIRY_GRACE_DAYS,
  previewEnforcement,
} from '@/lib/billing-enforcement'
import { stopUserWebsites } from '@/lib/account-suspension'
import { collectAllUsage } from '@/lib/usage'
import { pruneAllBackups } from '@/lib/vps/backups'
import { cleanupAllServers } from '@/lib/vps/docker-maintenance'
import { recordHeartbeat } from '@/lib/health'
import { runInvoiceReminders } from '@/lib/invoice-reminders'
import { formatDay } from '@/lib/format-day'
import { invoiceLink } from '@/lib/billing-notifications'
import { panelBaseUrl } from '@/lib/brand-config'
import { formatInvoiceMoney } from '@/lib/invoice-document'

/**
 * Billing sweep — subscription lifecycle enforcement.
 *
 * Without this nothing in the system ever compares `currentPeriodEnd` to the
 * current time, so a subscription stays "active" forever. Stripe drives its
 * own lifecycle via webhooks, but offline (manual/bank transfer) and Waafi
 * subscriptions have no such driver — a customer would pay once and keep the
 * service indefinitely.
 *
 * Run periodically (worker-service calls this hourly):
 *   1. REMIND  — active subs expiring within REMIND_DAYS get one reminder.
 *   2. PAST DUE — subs past currentPeriodEnd become 'past_due' (grace period).
 *   3. SUSPEND  — subs past_due for longer than GRACE_DAYS become 'suspended'.
 *
 * Stripe-backed subscriptions are skipped: Stripe is the source of truth for
 * those and we must not fight its webhooks.
 */

const REMIND_DAYS = 5 // notify this many days before expiry
const GRACE_DAYS = EXPIRY_GRACE_DAYS // days after expiry before suspending

const CRON_API_KEY =
  process.env.CRON_API_KEY &&
  !/^deployhub-cron-key$|^replace-with/.test(process.env.CRON_API_KEY)
    ? process.env.CRON_API_KEY
    : null

/** Cron key, or an authenticated admin (so it can be run manually). */
async function authorise(request: Request): Promise<boolean> {
  const cronKey = request.headers.get('x-cron-key')
  if (CRON_API_KEY && cronKey && cronKey === CRON_API_KEY) return true

  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  if (!token) return false
  const decoded = await verifyTokenFresh(token)
  if (!decoded) return false
  return decoded.role === 'super_admin' || decoded.role === 'admin'
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** Longest a sweep may hold the lease before another run may take over. */
const SWEEP_LEASE_MS = 30 * 60 * 1000
const SWEEP_LEASE_NAME = 'billing-sweep'

export async function POST(request: Request) {
  if (!await authorise(request).catch(() => false)) {
    return NextResponse.json({ error: 'Unauthorised' }, { status: 403 })
  }

  // One sweep at a time. The worker aborts its request after 10 minutes and
  // retries within seconds, but the aborted sweep keeps running server-side —
  // two overlapping runs used to renew / invoice the same subscriptions twice.
  let lease: string | null
  try {
    lease = await acquireCronLease(SWEEP_LEASE_NAME, SWEEP_LEASE_MS)
  } catch (error) {
    console.error('[billing-sweep] could not acquire lease:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
  if (!lease) {
    // 200 so the worker records a skipped run rather than retrying at once.
    return NextResponse.json({
      success: true,
      skipped: 'another billing sweep is still running',
    })
  }

  try {
    return await runSweep()
  } finally {
    await releaseCronLease(SWEEP_LEASE_NAME, lease)
  }
}

async function runSweep() {
  try {
    const now = new Date()
    const remindBefore = new Date(
      now.getTime() + REMIND_DAYS * 24 * 60 * 60 * 1000
    )
    const suspendBefore = new Date(
      now.getTime() - GRACE_DAYS * 24 * 60 * 60 * 1000
    )
    const overdueSuspendBefore = new Date(
      now.getTime() - OVERDUE_GRACE_DAYS * 24 * 60 * 60 * 1000
    )
    let websitesStopped = 0

    // ── 0. Auto-renew FIRST ──────────────────────────────────────────
    // Must run before the expiry pass, otherwise a subscription that is due
    // to renew would be marked past_due in the same sweep.
    const renewals = await runAutoRenewals().catch((err) => {
      console.error('[billing-sweep] auto-renewals failed:', err)
      return { renewed: 0, failed: 0, skipped: 0 }
    })

    // Remind customers about unpaid invoices: once a few days before the due
    // date, once just after it (lib/invoice-reminders). After renewals, so a
    // renewal invoice raised in this sweep is already in the list.
    const invoiceReminders = await runInvoiceReminders(now).catch((err) => {
      console.error('[billing-sweep] invoice reminders failed:', err)
      return { soon: 0, overdue: 0 }
    })

    // Capture a usage snapshot for every active customer. Piggy-backing on
    // the hourly sweep avoids adding another scheduler.
    const usage = await collectAllUsage().catch((err) => {
      console.error('[billing-sweep] usage collection failed:', err)
      return { captured: 0, failed: 0, alerted: 0 }
    })

    // Apply each plan's backup retention. backupRetentionDays (7/14/30) and
    // maxBackups were stored on every plan and read by nothing, so archives
    // accumulated forever and the host's disk grew without bound. Runs on the
    // same hourly sweep rather than adding another scheduler.
    const backupPrune = await pruneAllBackups().catch((err) => {
      console.error('[billing-sweep] backup pruning failed:', err)
      return { projects: 0, deleted: 0 }
    })

    // Reclaim Docker garbage. Nothing ever did: measured on the live host,
    // 1.5 GB of dangling images plus 297 MB of build cache with no process
    // that would ever remove them. Conservative — see lib/vps/docker-maintenance.
    const dockerCleanup = await cleanupAllServers().catch((err) => {
      console.error('[billing-sweep] docker cleanup failed:', err)
      return { servers: 0, reclaimedBytes: 0, orphanVolumes: 0 }
    })

    const reminded: string[] = []
    const pastDue: string[] = []
    const suspended: string[] = []
    const emailSuspended: string[] = []
    /** Cancellations the customer asked for, finalised now the period is up. */
    const endedByRequest: string[] = []

    // Only non-Stripe subscriptions — Stripe drives its own lifecycle.
    const subs = await db.subscription.findMany({
      where: {
        status: { in: ['active', 'past_due', 'trialing'] },
        ...NOT_STRIPE_MANAGED,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        plan: { select: { id: true, name: true, price: true, slug: true } },
      },
    })

    for (const sub of subs) {
      const end = new Date(sub.currentPeriodEnd)

      // ── 0. Scheduled cancellation whose period has now run out ──
      // A customer who cancels keeps the service they paid for until this
      // moment. Nothing used to read `cancelAtPeriodEnd`, so the flag sat
      // there and the subscription either renewed anyway or was killed on
      // the spot. This is where the promise is actually kept.
      if (sub.cancelAtPeriodEnd && end <= now) {
        await db.subscription.update({
          where: { id: sub.id },
          data: { status: 'cancelled', autoRenew: false },
        })
        await createNotification({
          userId: sub.userId,
          title: 'Subscription ended',
          message: `Your ${sub.plan?.name || 'plan'} subscription has ended as scheduled. Choose a plan whenever you want to start again.`,
          type: 'warning',
          link: '/?tab=billing',
        }).catch(() => {})
        endedByRequest.push(sub.id)

        // The plan has ended, so the websites it paid for go offline too —
        // unless another hosting plan still covers them. They are stopped,
        // not deleted, so re-subscribing brings them straight back.
        if (
          !isEmailPlanSlug(sub.plan?.slug) &&
          !(await hasOtherHostingInGoodStanding(sub.userId, sub.id))
        ) {
          const cascade = await stopUserWebsites(sub.userId)
          websitesStopped += cascade.projectsStopped.length
        }
        continue
      }

      // A cancellation is pending but the period is still running: leave the
      // service completely alone. No renewal reminder, no past-due, no
      // suspension — they are paid up and simply not continuing.
      if (sub.cancelAtPeriodEnd) continue

      // ── 0b. Renewal invoice not paid by its due date ──────────────
      // Renewal keeps the service running while the new invoice is inside its
      // payment window. Nothing used to check it afterwards, so an unpaid
      // invoice was simply followed by another renewal and the customer kept
      // their services for free. Overdue → past_due → (grace) → suspended.
      const overdue = await oldestUnpaidInvoice(sub.id)
      const dueDate = overdue?.dueDate ?? null
      if (overdue && dueDate && dueDate <= now) {
        if (sub.status === 'active' || sub.status === 'trialing') {
          await db.subscription.update({
            where: { id: sub.id },
            data: { status: 'past_due' },
          })
          const suspendOn = new Date(
            dueDate.getTime() + OVERDUE_GRACE_DAYS * 24 * 60 * 60 * 1000
          )
          const amount = formatInvoiceMoney(overdue.total, overdue.currency)
          await createNotification({
            userId: sub.userId,
            title: 'Invoice Overdue',
            message: `Invoice ${overdue.number} (${amount}) for your ${sub.plan?.name || 'hosting'} plan is overdue. Pay it by ${formatDay(suspendOn)} to avoid suspension.`,
            type: 'warning',
            link: invoiceLink(overdue.id),
          }).catch(() => {})
          if (sub.user?.email) {
            await sendEmail({
              to: sub.user.email,
              subject: `Invoice ${overdue.number} is overdue`,
              html: `<p>Hi ${sub.user.name || 'there'},</p>
<p>Invoice <strong>${overdue.number}</strong> (${amount}) for your <strong>${sub.plan?.name || 'hosting'}</strong> plan was due on ${formatDay(dueDate)}.</p>
<p>Your services stay online until <strong>${formatDay(suspendOn)}</strong>. Please pay before then to avoid suspension.</p>
<p><a href="${panelBaseUrl()}${invoiceLink(overdue.id)}">View and pay invoice ${overdue.number}</a></p>
<p>— {{brand}}</p>`,
            }).catch(() => {})
          }
          pastDue.push(sub.id)
        } else if (
          sub.status === 'past_due' &&
          dueDate <= overdueSuspendBefore
        ) {
          const res = await suspendSubscriptionForNonPayment(
            sub.id,
            `invoice ${overdue.number} has not been paid`
          )
          suspended.push(sub.id)
          emailSuspended.push(...Array(res.emailSuspended).fill(sub.id))
          websitesStopped += res.websitesStopped
        }
        continue
      }

      // ── 1. Expiring soon → remind once ──────────────────────────
      if (
        (sub.status === 'active' || sub.status === 'trialing') &&
        end > now &&
        end <= remindBefore
      ) {
        const alreadyReminded = await db.notification.findFirst({
          where: {
            userId: sub.userId,
            title: 'Subscription Renewal Due',
            createdAt: { gte: new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000) },
          },
        })
        if (!alreadyReminded) {
          const days = Math.max(
            1,
            Math.ceil((end.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
          )
          await createNotification({
            userId: sub.userId,
            title: 'Subscription Renewal Due',
            message: `Your ${sub.plan?.name || 'hosting'} plan expires in ${days} day${days === 1 ? '' : 's'}. Please renew to keep your services running.`,
            type: 'warning',
            link: '/?tab=billing',
          }).catch(() => {})

          if (sub.user?.email) {
            await sendEmail({
              to: sub.user.email,
              subject: `Your ${sub.plan?.name || 'hosting'} plan expires in ${days} day${days === 1 ? '' : 's'}`,
              html: `<p>Hi ${sub.user.name || 'there'},</p>
<p>Your <strong>${sub.plan?.name || 'hosting'}</strong> plan expires on <strong>${formatDay(end)}</strong>.</p>
<p>To avoid interruption, please renew before then. If you pay by bank transfer, send your payment and we'll confirm it.</p>
<p>— {{brand}}</p>`,
            }).catch(() => {})
          }
          reminded.push(sub.id)
        }
        continue
      }

      // ── 2. Expired → past_due (grace period starts) ─────────────
      if (
        (sub.status === 'active' || sub.status === 'trialing') &&
        end <= now
      ) {
        await db.subscription.update({
          where: { id: sub.id },
          data: { status: 'past_due' },
        })
        await createNotification({
          userId: sub.userId,
          title: 'Subscription Expired',
          message: `Your ${sub.plan?.name || 'hosting'} plan expired on ${formatDay(end)}. Services stay online for ${GRACE_DAYS} days — please renew to avoid suspension.`,
          type: 'warning',
          link: '/?tab=billing',
        }).catch(() => {})
        if (sub.user?.email) {
          await sendEmail({
            to: sub.user.email,
            subject: `Your ${sub.plan?.name || 'hosting'} plan has expired`,
            html: `<p>Hi ${sub.user.name || 'there'},</p>
<p>Your <strong>${sub.plan?.name || 'hosting'}</strong> plan expired on <strong>${formatDay(end)}</strong>.</p>
<p>Your services remain online for <strong>${GRACE_DAYS} days</strong>. Please renew to avoid suspension.</p>
<p>— {{brand}}</p>`,
          }).catch(() => {})
        }
        pastDue.push(sub.id)
        continue
      }

      // ── 3. Past due beyond grace → suspend ──────────────────────
      if (sub.status === 'past_due' && end <= suspendBefore) {
        // Marking the subscription suspended does nothing on its own — the
        // websites kept serving and mail kept flowing. This stops both.
        const res = await suspendSubscriptionForNonPayment(
          sub.id,
          'the plan expired and was not renewed'
        )
        suspended.push(sub.id)
        emailSuspended.push(...Array(res.emailSuspended).fill(sub.id))
        websitesStopped += res.websitesStopped
      }
    }

    // ── 4. Email retention ──────────────────────────────────────────
    // Suspended past the retention window → mailboxes destroyed; cancelled
    // subscriptions → suspended so the same window applies from cancellation.
    const emailLifecycle = await runEmailLifecycle()

    const summary = {
      scanned: subs.length,
      renewed: renewals.renewed,
      renewalFailures: renewals.failed,
      usageCaptured: usage.captured,
      overLimitAlerts: usage.alerted,
      backupsPruned: backupPrune.deleted,
      dockerReclaimedMB: Math.round(dockerCleanup.reclaimedBytes / 1024 ** 2),
      orphanVolumes: dockerCleanup.orphanVolumes,
      reminded: reminded.length,
      invoiceRemindersSoon: invoiceReminders.soon,
      invoiceRemindersOverdue: invoiceReminders.overdue,
      pastDue: pastDue.length,
      suspended: suspended.length,
      endedByRequest: endedByRequest.length,
      emailSuspended: emailSuspended.length,
      websitesStopped,
      emailWarned: emailLifecycle.warned.length,
      emailTerminated: emailLifecycle.terminated.length,
      at: now.toISOString(),
    }
    if (
      renewals.renewed ||
      renewals.failed ||
      reminded.length ||
      invoiceReminders.soon ||
      invoiceReminders.overdue ||
      pastDue.length ||
      suspended.length ||
      endedByRequest.length ||
      emailSuspended.length ||
      websitesStopped ||
      emailLifecycle.warned.length ||
      emailLifecycle.terminated.length
    ) {
      console.log('[billing-sweep]', JSON.stringify(summary))
    }

    // Liveness beacon. This sweep silently never ran for weeks — first
    // because it filtered out every subscription, then because the worker
    // could not reach the panel at all. Recording each completion makes
    // "renewals have not run since Tuesday" an answerable question.
    await recordHeartbeat(
      'billing',
      `scanned=${subs.length} renewed=${renewals.renewed} usage=${usage.captured}`
    )

    return NextResponse.json({ success: true, ...summary })
  } catch (error) {
    console.error('[billing-sweep] failed:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

/**
 * GET → dry run: exactly what the next sweep would do, per subscription,
 * without doing any of it. Uses the same rules as POST (previewEnforcement),
 * so it can be checked before a change to those rules goes live.
 */
export async function GET(request: Request) {
  try {
    if (!await authorise(request)) {
      return NextResponse.json({ error: 'Unauthorised' }, { status: 403 })
    }
    const rows = await previewEnforcement()
    const count = (a: string) => rows.filter((r) => r.action === a).length
    return NextResponse.json({
      dryRun: true,
      config: {
        remindDays: REMIND_DAYS,
        expiryGraceDays: GRACE_DAYS,
        overdueGraceDays: OVERDUE_GRACE_DAYS,
      },
      wouldRenew: count('renew'),
      wouldMarkPastDue: count('past_due'),
      wouldSuspend: count('suspend'),
      wouldEndCancelled: count('end_cancelled'),
      websitesWouldStop: rows.reduce((n, r) => n + r.websitesAffected, 0),
      subscriptions: rows,
    })
  } catch (error) {
    console.error('[billing-sweep] dry-run failed:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
