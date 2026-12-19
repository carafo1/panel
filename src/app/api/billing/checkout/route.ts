import { NextResponse } from 'next/server'
import { withRateLimit } from '@/lib/rate-limit'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { maintenanceBlock } from '@/lib/platform-settings'
import { processEvent } from '@/lib/automation'
import { isStripeDemoMode } from '@/lib/stripe'
import { NS1_HOSTNAME, NS2_HOSTNAME } from '@/lib/brand-config'
import { resolveSiteDomainChoice, internalSiteKey, type SiteDomainChoice } from '@/lib/site-domain'
import { generateVerificationToken } from '@/lib/custom-domains'
import { getPriceForDomain } from '@/lib/pricing'
import { dynadotService } from '@/lib/dynadot-service'
import { requireVerifiedEmail } from '@/lib/require-verified'
import { assertDomainControl } from '@/lib/domain-verification'
import {
  findPendingEmailOrder,
  duplicateOrderMessage,
} from '@/lib/email-order-guard'
import { activatePayment } from '@/lib/payment-activation'
import { createDomainOrder } from '@/lib/domain-checkout'
import { createSubscriptionInvoice, cycleDays } from '@/lib/invoices'
import {
  processPayment,
  resolveActiveMethod,
  manualPaymentDetails,
} from '@/lib/payment-methods'
import { findSlotHolder, productTypeOf } from '@/lib/subscription-rules'
import { changePlan } from '@/lib/plan-change'
import { payInvoice } from '@/lib/invoice-payment'
import { validateCoupon, normaliseCouponCode } from '@/lib/coupons'

// Helper: generate a slug from a name
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
}

async function postHandler(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    // Maintenance mode can pause new orders (Settings → Platform); operators are never blocked.
    const paused = await maintenanceBlock('orders', decoded.role)
    if (paused) return paused

    const body = await request.json()
    const {
      planId,
      type,
      domainName,
      projectName,
      framework,
      method,
      // The website's real domain (hosting only). Optional: without one the
      // plan is bought and no website is created until the customer adds a
      // site with a domain. There is no free platform address.
      domain: siteDomainInput,
      domainType: siteDomainTypeInput,
      couponCode: couponInput,
      payerPhone,
    } = body
    const couponCode = normaliseCouponCode(couponInput)

    if (!planId || !type) {
      return NextResponse.json(
        { error: 'planId and type (hosting/email/domain/both) are required' },
        { status: 400 }
      )
    }

    if (!['hosting', 'email', 'domain', 'both'].includes(type)) {
      return NextResponse.json(
        { error: 'Type must be hosting, email, domain, or both' },
        { status: 400 }
      )
    }

    // Backward compatibility: if no method specified, default to "stripe".
    const requestedMethod = (method || 'stripe').toLowerCase()

    // Get plan
    const plan = await db.plan.findUnique({ where: { id: planId } })
    if (!plan) {
      return NextResponse.json(
        { error: 'Plan not found' },
        { status: 404 }
      )
    }
    // Disabled, retired and hidden (admin-assign-only) plans cannot be bought
    // here, whatever planId the client sends.
    if (!plan.active || plan.archived || plan.hidden) {
      return NextResponse.json(
        { error: 'This plan is not available for purchase' },
        { status: 400 }
      )
    }

    // Charge in the plan's own currency. Domain fees come from the USD
    // DomainPrice catalogue, so a domain-only order is USD, and a plan +
    // domain bundle is only possible when the plan is priced in USD too.
    const planCurrency = (plan.currency || 'USD').toLowerCase()
    const chargeCurrency = type === 'domain' ? 'usd' : planCurrency
    if (type === 'both' && planCurrency !== 'usd') {
      return NextResponse.json(
        { error: 'This plan cannot be bundled with a domain in one order' },
        { status: 400 }
      )
    }

    // Standalone email hosting: the customer already owns the domain, so no
    // Project and no Domain registration is created — only the mail service,
    // which provisionForPayment raises once the money is confirmed. The domain
    // is therefore required, and the plan must actually be an email plan (a
    // hosting plan carries no mailbox allowance, so it would provision a
    // service with nothing in it).
    const emailDomain =
      typeof domainName === 'string' ? domainName.toLowerCase().trim() : ''
    if (type === 'email') {
      if (!emailDomain) {
        return NextResponse.json(
          { error: 'Enter the domain you want email on' },
          { status: 400 }
        )
      }
      if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(emailDomain)) {
        return NextResponse.json(
          { error: 'That does not look like a valid domain name' },
          { status: 400 }
        )
      }
      if (plan.planType !== 'email') {
        return NextResponse.json(
          { error: 'That plan is not an email hosting plan' },
          { status: 400 }
        )
      }

      // Refuse at checkout rather than taking the money and failing to
      // provision: the same two rules provisionEmailService enforces.
      const takenByService = await db.emailService.findUnique({
        where: { domain: emailDomain },
        select: { userId: true, status: true },
      })
      if (
        takenByService &&
        takenByService.userId !== decoded.userId &&
        takenByService.status !== 'cancelled'
      ) {
        return NextResponse.json(
          { error: 'Email hosting for this domain already exists' },
          { status: 409 }
        )
      }
      const ownedByAnother = await db.domain.findFirst({
        where: { name: emailDomain, userId: { not: decoded.userId } },
        select: { id: true },
      })
      if (ownedByAnother) {
        return NextResponse.json(
          { error: 'This domain is already registered to another account' },
          { status: 409 }
        )
      }

      // Prove control before taking money. Without this anyone could buy email
      // for a domain they do not own — they could not read its mail without
      // also controlling the MX, but they would take the domain in our system
      // and lock the real owner out, since EmailService.domain is unique.
      const control = await assertDomainControl(decoded.userId, emailDomain)
      if (!control.verified) {
        // Before sending them away to publish a TXT record, work out WHY they
        // failed. A domain nobody has registered cannot be verified no matter
        // how long they try — telling such a customer to "prove you control
        // this domain" is a dead end, when what they actually need is to buy
        // it. Availability is a read-only registrar lookup and spends nothing.
        let registerOffer: {
          available: boolean
          price: number | null
          currency: string
          registerUrl: string
        } | null = null

        try {
          const [avail, priced] = await Promise.all([
            dynadotService.search(emailDomain).catch(() => null),
            getPriceForDomain(emailDomain).catch(() => null),
          ])
          if (avail?.available) {
            registerOffer = {
              available: true,
              price: priced?.registration ?? null,
              currency: 'USD',
              // Registration is deliberately NOT done here. That flow collects
              // the ICANN registrant contact, enforces the plan's domain
              // allowance, and spends real registrar balance — all of which
              // already exist and are tested in the domain checkout. A second
              // copy of that inside email checkout would be one more place to
              // get irreversible spending wrong.
              registerUrl: `/?tab=domains&register=${encodeURIComponent(emailDomain)}`,
            }
          }
        } catch {
          /* offer is a nicety; the verification result still stands */
        }

        return NextResponse.json(
          {
            error: registerOffer
              ? `Nobody owns ${emailDomain} yet — you need to register it before you can host mail on it.`
              : control.reason || 'Verify that you control this domain first',
            code: registerOffer ? 'DOMAIN_AVAILABLE' : 'DOMAIN_UNVERIFIED',
            verification: control.record,
            registerOffer,
          },
          { status: 428 }
        )
      }

      // A double-click, a reload, or an impatient second attempt must not
      // become a second billable order. Checked last, so the customer is told
      // about a real duplicate rather than being blocked by one while the
      // order was invalid anyway.
      const duplicate = await findPendingEmailOrder(decoded.userId, emailDomain)
      if (duplicate) {
        return NextResponse.json(
          {
            error: duplicateOrderMessage(`email hosting on ${emailDomain}`, duplicate),
            code: 'DUPLICATE_ORDER',
            existingOrder: duplicate,
          },
          { status: 409 }
        )
      }

      // Buying the SAME plan for a service that already runs it is a no-op the
      // customer would be charged for. A different plan is a plan CHANGE of
      // the existing subscription (handled below, after the user is loaded) —
      // never a second subscription for the same mail domain.
      const existingService = await db.emailService.findFirst({
        where: {
          domain: emailDomain,
          userId: decoded.userId,
          status: { in: ['active', 'suspended'] },
        },
        select: { planId: true, status: true },
      })
      if (existingService && existingService.planId === plan.id) {
        return NextResponse.json(
          {
            error:
              existingService.status === 'suspended'
                ? `${emailDomain} is already on ${plan.name} but the service is suspended. Settle the outstanding invoice to restore it rather than buying it again.`
                : `${emailDomain} is already on ${plan.name}. Choose a different plan to change it, or buy add-ons for more capacity.`,
            code: 'ALREADY_ON_PLAN',
          },
          { status: 409 }
        )
      }
    }

    // Get the user (for email)
    const user = await db.user.findUnique({ where: { id: decoded.userId } })
    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      )
    }

    // Checkout starts a subscription and provisions real infrastructure (and,
    // for domain purchases, spends non-refundable registrar balance). Require a
    // confirmed email address first — `emailVerified` was recorded at signup
    // but never actually checked anywhere.
    const gate = await requireVerifiedEmail(decoded.userId, decoded.role)
    if (!gate.ok) return gate.response!

    // ── One subscription per product ─────────────────────────────────
    // "Select Plan" used to start a second subscription for a customer who
    // already had one, and a real customer ended up paying for Starter AND
    // Professional. A customer with a live subscription for this product
    // changes plan instead (prorated); they never get a second one.
    if (type === 'hosting' || type === 'email') {
      const productType = type === 'email' ? 'email' : productTypeOf(plan)
      if (productType !== (type === 'email' ? 'email' : 'hosting')) {
        return NextResponse.json({ error: 'That plan is not a hosting plan' }, { status: 400 })
      }
      const holder = await findSlotHolder({
        userId: decoded.userId,
        type: productType,
        mailDomain: type === 'email' ? emailDomain : null,
      })
      if (holder) {
        const stuck = holder.status === 'past_due' || holder.status === 'suspended'
        // Email services change plan from their own page through this
        // endpoint, so for email the change is carried out here: the existing
        // subscription is moved, and an upgrade's invoice is paid with the
        // chosen method. Hosting customers use Billing → Change plan.
        if (type === 'email' && !stuck && holder.planId !== plan.id) {
          const change = await changePlan(decoded.userId, plan.id, { subscriptionId: holder.id })
          if (!change.ok) {
            return NextResponse.json({ error: change.error, code: change.code || 'PLAN_CHANGE_REFUSED' }, { status: 409 })
          }
          if (change.state === 'applied') {
            return NextResponse.json(
              {
                success: true,
                planChange: true,
                status: 'completed',
                method: requestedMethod,
                subscriptionId: holder.id,
                creditIssued: change.creditIssued ?? 0,
                message: change.creditIssued
                  ? `Plan changed to ${plan.name}. ${(change.currency || 'USD')} ${change.creditIssued.toFixed(2)} credit added to your account.`
                  : `Plan changed to ${plan.name}.`,
              },
              { status: 200 }
            )
          }
          const pay = await payInvoice({
            userId: decoded.userId,
            email: user.email,
            invoiceId: change.invoiceId!,
            method: requestedMethod,
          })
          if (!pay.ok) {
            return NextResponse.json(
              {
                error: `Invoice ${change.invoiceNumber} was raised for the upgrade, but the payment could not be started: ${pay.error} You can pay it from Billing → Invoices.`,
                code: pay.code,
                invoiceId: change.invoiceId,
              },
              { status: pay.status }
            )
          }
          return NextResponse.json(
            {
              success: true,
              planChange: true,
              method: requestedMethod,
              status: pay.state === 'redirect_required' ? 'redirect_required' : 'pending',
              url: pay.redirectUrl ?? null,
              redirectUrl: pay.redirectUrl ?? null,
              paymentId: pay.paymentId,
              transactionId: pay.reference,
              invoiceId: change.invoiceId,
              invoiceNumber: change.invoiceNumber,
              amount: pay.amount,
              currency: pay.currency,
              paymentDetails: pay.paymentDetails,
              demo: false,
              message: `Upgrade to ${plan.name}: your plan switches as soon as invoice ${change.invoiceNumber} is paid.`,
            },
            { status: 201 }
          )
        }
        return NextResponse.json(
          {
            error: stuck
              ? `Your ${holder.planName} plan has an overdue invoice. Pay it from Billing → Invoices; buying another plan would bill you twice.`
              : holder.planId === plan.id
                ? `You are already on ${plan.name}.`
                : `You already have the ${holder.planName} plan. Use Change plan on the Billing page to move to ${plan.name}: you only pay the difference for the rest of this period.`,
            code: stuck ? 'SUBSCRIPTION_PAST_DUE' : holder.planId === plan.id ? 'ALREADY_ON_PLAN' : 'PLAN_CHANGE_REQUIRED',
            subscriptionId: holder.id,
            currentPlan: holder.planName,
          },
          { status: 409 }
        )
      }

      // An unpaid order for a DIFFERENT plan of the same product: paying both
      // would again leave two live subscriptions. The customer pays or
      // withdraws that order first (Billing shows both actions).
      const openOrders = await db.subscription.findMany({
        where: { userId: decoded.userId, status: 'pending', planId: { not: plan.id } },
        include: { plan: { select: { name: true, slug: true, planType: true } } },
      })
      const clash = openOrders.find((o) => productTypeOf(o.plan) === productType)
      if (clash && type === 'hosting') {
        return NextResponse.json(
          {
            error: `You already have an unpaid order for ${clash.plan.name}. Pay it or withdraw it on the Billing page before choosing another plan.`,
            code: 'PENDING_ORDER',
            subscriptionId: clash.id,
          },
          { status: 409 }
        )
      }
    }

    // ── Coupon (validated here, never trusted from the client) ────────
    if (couponCode) {
      const check = await validateCoupon({
        code: couponCode,
        userId: decoded.userId,
        subtotal: plan.price,
        planId: plan.id,
        currency: plan.currency || 'USD',
      })
      if (!check.valid) {
        return NextResponse.json({ error: check.reason || 'That code is not valid', code: 'COUPON_INVALID' }, { status: 400 })
      }
      if ((check.discount ?? 0) >= plan.price - 0.005) {
        return NextResponse.json(
          {
            error: 'This code covers the whole order. Contact billing support to have it activated.',
            code: 'COUPON_FULL_DISCOUNT',
          },
          { status: 400 }
        )
      }
    }

    // ── Website domain (hosting) ─────────────────────────────────────
    // Validated exactly like /api/hosting/create. Supplied → paid
    // provisioning creates the website on it. Omitted → plan only.
    let siteChoice: Extract<SiteDomainChoice, { ok: true }> | null = null
    if (type === 'hosting' && typeof siteDomainInput === 'string' && siteDomainInput.trim()) {
      const choice = await resolveSiteDomainChoice({
        userId: decoded.userId,
        domainType: siteDomainTypeInput,
        domain: siteDomainInput,
      })
      if (!choice.ok) {
        return NextResponse.json({ error: choice.error, code: choice.code }, { status: choice.status })
      }
      siteChoice = choice
    }

    // ── Domains go through a DomainOrder, never the orchestration pipeline ──
    // This endpoint used to take the money and then have provisioning call the
    // registrar directly: one year regardless of what was asked, no registrant
    // contacts, no availability / format / already-held checks, and no
    // DomainOrder to reconcile against. A domain purchase is now a domain order
    // (validation, contacts, plan allowance, availability, quote, invoice) and
    // is fulfilled by fulfilDomainOrder once the payment is confirmed.
    if (type === 'both') {
      return NextResponse.json(
        {
          error:
            'Hosting and a domain cannot be bought in one order any more. Buy the hosting plan, then register the domain from the Domains page.',
          code: 'DOMAIN_CHECKOUT_REQUIRED',
        },
        { status: 400 }
      )
    }
    if (type === 'domain') {
      const name = typeof domainName === 'string' ? domainName.trim().toLowerCase() : ''
      if (!name) {
        return NextResponse.json({ error: 'domainName is required' }, { status: 400 })
      }
      const activeDomainMethod = await resolveActiveMethod(requestedMethod)
      if (!activeDomainMethod) {
        return NextResponse.json(
          {
            error: `Payment method "${requestedMethod}" is not available. Please choose another method.`,
          },
          { status: 400 }
        )
      }
      const registrant =
        body.registrant && typeof body.registrant === 'object' ? body.registrant : undefined
      if (!registrant) {
        return NextResponse.json(
          {
            error:
              'Registering a domain needs the registrant contact details. Use the Domains page to register it.',
            code: 'REGISTRANT_REQUIRED',
          },
          { status: 400 }
        )
      }
      const order = await createDomainOrder({
        userId: decoded.userId,
        email: user.email,
        domain: name,
        years: Number(body.years) || 1,
        kind: 'register',
        method: requestedMethod,
        registrant,
        payerPhone: typeof payerPhone === 'string' ? payerPhone : null,
      })
      if (!order.success) {
        return NextResponse.json(
          { error: order.error || 'Could not create the domain order' },
          { status: 400 }
        )
      }
      return NextResponse.json(
        {
          success: true,
          method: requestedMethod,
          status: order.status,
          url: order.redirectUrl,
          redirectUrl: order.redirectUrl,
          paymentId: order.paymentId,
          orderId: order.orderId,
          invoiceId: order.invoiceId,
          invoiceNumber: order.invoiceNumber,
          amount: order.amount,
          currency: order.currency,
          demo: false,
        },
        { status: 201 }
      )
    }

    // Charge the real per-TLD selling price from the DomainPrice catalogue.
    //
    // There is deliberately no fallback. This used to default to a flat $12.99
    // for any TLD without a catalogue row, which silently undercharged on
    // everything expensive — .ai sells at $95.60, .io at $38.89 — while the
    // registrar still billed us in full. Refusing the order is recoverable;
    // quoting a price we lose money on is not.
    let domainFee = 0
    if ((type === 'domain' || type === 'both') && typeof domainName === 'string' && domainName.trim()) {
      const priceRow = await getPriceForDomain(domainName.trim().toLowerCase())
      if (!priceRow?.registration || priceRow.registration <= 0) {
        return NextResponse.json(
          {
            error:
              'We do not currently sell that domain extension. Please choose another, or contact support.',
            code: 'tld_not_priced',
          },
          { status: 400 }
        )
      }
      domainFee = priceRow.registration
    }

    let amount = plan.price
    if (type === 'domain') {
      amount = domainFee
    } else if (type === 'both') {
      amount = plan.price + domainFee
    }

    // ── Validate requested method is active ───────────────────────
    const activeMethod = await resolveActiveMethod(requestedMethod)
    if (!activeMethod) {
      return NextResponse.json(
        {
          error: `Payment method "${requestedMethod}" is not available. Please choose another method.`,
        },
        { status: 400 }
      )
    }

    // ── Build success & cancel URLs ─────────────────────────────
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
    const successUrl = `${appUrl}/api/billing/success?session_id={CHECKOUT_SESSION_ID}`
    const cancelUrl = `${appUrl}/?tab=billing&payment=cancelled`

    // ── Create or get Subscription ────────────────────────────────
    // The payment is linked to exactly one subscription and one invoice, and
    // activation settles only those. This used to reuse ANY active or pending
    // subscription of the user regardless of plan — so buying plan B while on
    // plan A attached the money to plan A — and a domain-only order inherited
    // whatever subscription the user had. Now:
    //   - domain-only orders have no subscription;
    //   - an earlier, unpaid checkout for the SAME plan and the same price is
    //     reused together with its invoice, so retries don't pile up pending
    //     subscriptions;
    //   - anything else gets its own pending subscription + invoice.
    let subscription: Awaited<ReturnType<typeof db.subscription.findFirst>> = null
    let checkoutInvoice: { id: string; total: number; amountPaid: number; creditApplied: number } | null = null

    if (type !== 'domain') {
      const pendingSame = await db.subscription.findFirst({
        where: { userId: decoded.userId, planId: plan.id, status: 'pending' },
        orderBy: { createdAt: 'desc' },
      })
      if (pendingSame) {
        const open = await db.invoice.findFirst({
          where: { subscriptionId: pendingSame.id, status: 'unpaid', type: 'standard' },
          orderBy: { createdAt: 'desc' },
        })
        if (
          open &&
          Math.abs(open.subtotal - amount) < 0.005 &&
          (open.couponCode || null) === (couponCode || null)
        ) {
          subscription = pendingSame
          checkoutInvoice = open
        }
      }
    }

    if (!subscription && type !== 'domain') {
      const now = new Date()
      // Respect the plan's billing cycle instead of assuming one month.
      // "lifetime" gets a far-future end date so nothing ever expires it.
      const days = cycleDays((plan as { billingCycle?: string }).billingCycle || 'monthly')
      const periodEnd = days
        ? new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
        : new Date(now.getFullYear() + 100, now.getMonth(), now.getDate())

      subscription = await db.subscription.create({
        data: {
          userId: decoded.userId,
          planId: plan.id,
          status: 'pending',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          // No stripeSubId: checkout takes a one-off payment, so the panel
          // bills this subscription. (It used to stamp a fake `sub_sim_` id,
          // which made the auto-renew toggle think Stripe owned it.)
        },
      })

      // Raise an unpaid invoice for the period so the customer has a real
      // document to pay against (essential for bank transfer) and a record
      // afterwards. Settled automatically when the payment is confirmed.
      checkoutInvoice = await createSubscriptionInvoice({
        userId: decoded.userId,
        subscriptionId: subscription.id,
        planId: plan.id,
        planName: plan.name,
        amount,
        currency: (plan as { currency?: string }).currency || 'USD',
        periodStart: now,
        periodEnd,
        couponCode: couponCode || null,
      }).catch((err) => {
        console.error('[checkout] invoice creation failed:', err)
        return null
      })

      // A recurring coupon keeps applying on renewals (renewals.ts reads it).
      if (checkoutInvoice && couponCode && (checkoutInvoice as { couponCode?: string | null }).couponCode) {
        const c = await db.coupon.findUnique({ where: { code: couponCode }, select: { recurring: true } })
        if (c?.recurring) {
          await db.subscription.update({ where: { id: subscription.id }, data: { couponCode } })
        }
      }
    }

    // Charge what the invoice says is due (it includes any tax), so the
    // payment settles the invoice in full rather than leaving it part-paid.
    // Without tax rates configured this equals `amount`.
    if (checkoutInvoice) {
      const due =
        Math.round(
          (checkoutInvoice.total -
            (checkoutInvoice.creditApplied || 0) -
            (checkoutInvoice.amountPaid || 0)) *
            100
        ) / 100
      if (due <= 0) {
        // A 100% code: there is nothing for a gateway to charge, and charging
        // the list price instead would ignore the discount.
        return NextResponse.json(
          {
            error: 'This code covers the whole order. Contact billing support to have it activated.',
            code: 'COUPON_FULL_DISCOUNT',
          },
          { status: 400 }
        )
      }
      amount = due
    }
    // Explicit link from the payment to the bill it pays (read by activation).
    // The website domain rides along so paid provisioning creates the site on it.
    const linkMetadata: Record<string, unknown> | undefined =
      checkoutInvoice || siteChoice
        ? {
            ...(checkoutInvoice ? { invoiceId: checkoutInvoice.id } : {}),
            ...(siteChoice
              ? {
                  siteDomain: siteChoice.domain,
                  siteDomainType: siteChoice.customDomain ? 'existing' : 'external',
                }
              : {}),
          }
        : undefined

    // ═══════════════════════════════════════════════════════════════
    // SPECIAL PATH: Stripe demo mode keeps the original inline-success
    // behaviour so the existing UI flow (immediate project/domain
    // creation) keeps working unchanged.
    // ═══════════════════════════════════════════════════════════════
    if (requestedMethod === 'stripe' && isStripeDemoMode()) {
      // Create Project (hosting or both)
      // Typed explicitly: `let project = null` infers the type `null`, which
      // makes every later `project.id` a `never` and hides real errors.
      let project: Awaited<ReturnType<typeof db.project.create>> | null = null
      // Only with a chosen domain: every website needs a real one.
      if ((type === 'hosting' || type === 'both') && siteChoice) {
        const name = projectName || `My ${plan.name} Project`
        const slug = slugify(name) + '-' + Date.now().toString(36)
        // Internal identifier only; never served or shown.
        const subdomain = internalSiteKey(slug)
        const fw = framework || 'nextjs'

        const servers = await db.server.findMany({
          where: { status: 'active' },
          include: { _count: { select: { projects: true } } },
          orderBy: { usedRamGB: 'asc' },
        })
        const bestServer = servers[0] || null

        project = await db.project.create({
          data: {
            userId: decoded.userId,
            name,
            slug,
            framework: fw,
            status: 'creating',
            subdomain,
            customDomain: siteChoice.customDomain,
            serverId: bestServer?.id || null,
            sslEnabled: true,
            autoDeploy: true,
          },
        })
        if (siteChoice.externalDomain) {
          // Routed only once DNS proves ownership (domain sweep).
          await db.websiteDomain.create({
            data: {
              projectId: project.id,
              domain: siteChoice.externalDomain,
              isPrimary: true,
              sslEnabled: true,
              sslStatus: 'none',
              verified: false,
              verificationToken: generateVerificationToken(),
            },
          })
        }
      }

      // Create Domain (domain or both)
      let domain: Awaited<ReturnType<typeof db.domain.create>> | null = null
      if ((type === 'domain' || type === 'both') && domainName) {
        const domainLower = domainName.toLowerCase().trim()

        const existingDomain = await db.domain.findUnique({
          where: { name: domainLower },
        })
        if (existingDomain) {
          if (project) {
            await db.project.delete({ where: { id: project.id } })
          }
          return NextResponse.json(
            { error: 'Domain is already registered' },
            { status: 409 }
          )
        }

        const server = await db.server.findFirst({
          where: { status: 'active' },
          orderBy: { usedRamGB: 'asc' },
        })

        domain = await db.domain.create({
          data: {
            userId: decoded.userId,
            projectId: project?.id || null,
            name: domainLower,
            status: 'pending',
            registrar: 'dynadot',
            registeredAt: new Date(),
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
            autoRenew: true,
            whoisPrivacy: true,
            nameservers: JSON.stringify([NS1_HOSTNAME, NS2_HOSTNAME]),
          },
        })

        if (server) {
          await db.dnsRecord.create({
            data: {
              domainId: domain.id,
              type: 'A',
              name: '@',
              value: server.ip,
              ttl: 3600,
              proxied: true,
            },
          })
        }

        await db.dnsRecord.create({
          data: {
            domainId: domain.id,
            type: 'CNAME',
            name: 'www',
            value: domainLower,
            ttl: 3600,
            proxied: true,
          },
        })

        if (project) {
          await db.project.update({
            where: { id: project.id },
            data: { customDomain: domainLower },
          })
        }
      }

      // Process the payment through the unified dispatcher. In demo mode
      // Stripe returns a fake session URL; we then mark the payment as
      // completed and drive the automation pipeline immediately.
      const result = await processPayment({
        method: 'stripe',
        planId: plan.id,
        planName: plan.name,
        amount,
        currency: chargeCurrency,
        userId: decoded.userId,
        email: user.email,
        successUrl,
        cancelUrl,
        purchaseType: type,
        domainName: domainName || null,
        projectName: projectName || null,
        framework: framework || null,
        subscriptionId: subscription?.id || null,
        extraMetadata: linkMetadata,
      })

      if (!result.success || !result.paymentId) {
        if (project) {
          await db.project.delete({ where: { id: project.id } }).catch(() => {})
        }
        if (domain) {
          await db.domain.delete({ where: { id: domain.id } }).catch(() => {})
        }
        return NextResponse.json(
          { error: result.error || 'Payment initiation failed' },
          { status: 502 }
        )
      }

      // Confirm the demo payment through the SAME activation path as every
      // real gateway: completes it atomically, activates its own
      // subscription, settles its invoice (so the sweep does not later find
      // an "overdue" checkout invoice and suspend a paid customer) and
      // provisions once. The projectId goes into the metadata so
      // provisionForPayment reuses the Project created above instead of
      // building a second one.
      const activation = await activatePayment({
        paymentId: result.paymentId,
        method: 'stripe',
        stripePaymentId: result.transactionId || null,
        extraMetadata: project ? { projectId: project.id } : {},
        notifyTitle: 'Payment Successful',
        notifyMessage: `Your ${plan.name} plan purchase has been completed.`,
      })
      if (!activation.success) {
        console.error('[checkout/demo] activation failed:', activation.error)
      }
      const automationResult = activation.automation ?? null
      const payment = (await db.payment.findUnique({
        where: { id: result.paymentId },
      }))!
      // Success is reported only for money that is actually confirmed.
      if (payment.status !== 'completed') {
        return NextResponse.json(
          { error: 'The payment was not confirmed. Nothing has been charged; please try again.', code: 'PAYMENT_NOT_CONFIRMED' },
          { status: 502 }
        )
      }
      const activeSub = subscription
        ? await db.subscription.findUnique({ where: { id: subscription.id }, select: { status: true } })
        : null

      // Build the response — preserve existing shape so the UI keeps working
      const response: Record<string, unknown> = {
        sessionId: result.sessionId,
        url: result.redirectUrl,
        demo: true,
        method: 'stripe',
        status: 'completed',
        payment: {
          id: payment.id,
          amount: payment.amount,
          currency: payment.currency,
          status: payment.status,
          type: payment.type,
        },
        subscription: subscription
          ? {
              id: subscription.id,
              status: activeSub?.status ?? subscription.status,
              planName: plan.name,
              planId: plan.id,
            }
          : null,
        automation: automationResult,
      }

      if (project) {
        const updatedProject = await db.project.findUnique({
          where: { id: project.id },
        })
        response.project = updatedProject
          ? {
              id: updatedProject.id,
              name: updatedProject.name,
              slug: updatedProject.slug,
              status: updatedProject.status,
              framework: updatedProject.framework,
              customDomain: updatedProject.customDomain,
            }
          : null
      }

      if (domain) {
        const updatedDomain = await db.domain.findUnique({
          where: { id: domain.id },
          include: { dnsRecords: true },
        })
        response.domain = updatedDomain
          ? {
              id: updatedDomain.id,
              name: updatedDomain.name,
              status: updatedDomain.status,
              registrar: updatedDomain.registrar,
              registeredAt: updatedDomain.registeredAt,
              expiresAt: updatedDomain.expiresAt,
              dnsRecords: updatedDomain.dnsRecords,
            }
          : null
      }

      if (project) {
        const deployment = await db.deployment.findFirst({
          where: { projectId: project.id },
          orderBy: { createdAt: 'desc' },
        })
        response.deployment = deployment
          ? {
              id: deployment.id,
              status: deployment.status,
              deployUrl: deployment.deployUrl,
              branch: deployment.branch,
            }
          : null
      }

      return NextResponse.json(response, { status: 201 })
    }

    // ═══════════════════════════════════════════════════════════════
    // UNIFIED PATH: any method (real Stripe, Waafi, manual, real-mode
    // Stripe redirect) - dispatch through processPayment and return a
    // generic response the UI can branch on.
    // ═══════════════════════════════════════════════════════════════
    const result = await processPayment({
      method: requestedMethod,
      planId: plan.id,
      planName: plan.name,
      amount,
      currency: chargeCurrency,
      userId: decoded.userId,
      email: user.email,
      successUrl,
      cancelUrl,
      purchaseType: type,
      domainName: domainName || null,
      projectName: projectName || null,
      framework: framework || null,
      subscriptionId: subscription?.id || null,
      extraMetadata: linkMetadata,
      payerPhone: typeof payerPhone === 'string' ? payerPhone : null,
    })

    if (!result.success) {
      // A declined wallet charge is the customer's to fix (wrong number,
      // cancelled on the phone), not a gateway outage.
      return NextResponse.json(
        { error: result.error || 'Payment initiation failed' },
        { status: requestedMethod === 'waafi' && result.paymentId ? 402 : 502 }
      )
    }

    // For Stripe demo we already returned above; this branch handles:
    //  - Real Stripe Checkout (status: redirect_required)
    //  - Waafi Pay (status: redirect_required)
    //  - Manual / Bank Transfer (status: pending - admin confirms later)
    return NextResponse.json(
      {
        success: true,
        method: requestedMethod,
        status: result.status,
        // Stripe-style fields, kept for UI backward compatibility:
        sessionId: result.sessionId,
        url: result.redirectUrl,
        // New generic fields:
        redirectUrl: result.redirectUrl,
        transactionId: result.transactionId,
        paymentId: result.paymentId,
        demo: false,
        // Offline / bank-transfer: send the admin-configured details so the
        // customer is actually told where to pay and what reference to quote.
        paymentDetails:
          requestedMethod === 'manual'
            ? manualPaymentDetails(activeMethod.config, result.transactionId || null)
            : undefined,
        // Waafi charges the wallet during this request.
        payment:
          result.status === 'completed' && result.paymentId
            ? await db.payment.findUnique({
                where: { id: result.paymentId },
                select: { id: true, amount: true, currency: true, status: true, type: true },
              })
            : undefined,
        message:
          result.status === 'redirect_required'
            ? `Redirecting to ${activeMethod.displayName}…`
            : result.status === 'completed'
              ? 'Payment received. Your order is being activated.'
              : result.status === 'pending'
                ? result.error ||
                  'Your payment is pending admin confirmation. You will be notified once approved.'
                : 'Payment initiated.',
      },
      { status: 201 }
    )
  } catch (error) {
    console.error('Checkout error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// Rate limited: see lib/rate-limit. 20 requests per 60s per IP.
export const POST = withRateLimit(postHandler, { limit: 20, windowMs: 60000 })
