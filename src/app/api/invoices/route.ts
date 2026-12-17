/**
 * GET /api/invoices
 * Lists invoices for the authenticated user (super admins: all invoices).
 * Query: ?status=paid&limit=50  (limit capped at 200)
 *
 * Each row says what is still due and whether it can be paid from Billing
 * ("Pay now"), so the UI never has to work that out from raw columns.
 */
import { authenticateRequest } from '@/lib/auth'
import { db } from '@/lib/db'
import { ok, apiError } from '@/lib/api-response'
import { balanceDue } from '@/lib/invoice-payment'
import { invoiceServiceKind, lineServiceKind, SERVICE_KIND_LABEL } from '@/lib/invoice-document'
import { isEmailPlanSlug } from '@/lib/billing-enforcement'

const ORDER_LABEL: Record<string, string> = {
  register: 'Domain registration',
  renew: 'Domain renewal',
  transfer: 'Domain transfer',
}

const STATUSES = ['unpaid', 'partially_paid', 'paid', 'void', 'refunded', 'cancelled']

function safeItems(raw: string | null) {
  try {
    const v = raw ? JSON.parse(raw) : []
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export async function GET(request: Request) {
  const user = await authenticateRequest(request)
  if (!user) return apiError.unauthorized()

  try {
    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const parsedLimit = parseInt(searchParams.get('limit') || '50', 10)
    const limit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 50, 1), 200)

    const where: Record<string, unknown> = {}
    if (status && STATUSES.includes(status)) where.status = status
    if (user.role !== 'super_admin') where.userId = user.userId

    const invoices = await db.invoice.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        domain: { select: { name: true } },
        subscription: { select: { status: true, plan: { select: { name: true, slug: true } } } },
        order: { select: { type: true } },
      },
    })

    const now = Date.now()
    return ok(
      invoices.map((inv) => {
        const due = balanceDue(inv)
        const items = safeItems(inv.items)
        // What the invoice is for, as each line of the invoice itself shows it.
        const kind = lineServiceKind(
          String(items[0]?.description ?? ''),
          invoiceServiceKind({
            hasPlan: !!inv.subscription?.plan,
            planIsEmail: isEmailPlanSlug(inv.subscription?.plan?.slug),
            hasDomainOrder: !!inv.orderId,
          })
        )
        const open = inv.status === 'unpaid' || inv.status === 'partially_paid'
        return {
          id: inv.id,
          number: inv.number,
          type: inv.type || 'standard',
          domainName: inv.domain?.name || null,
          planName: inv.subscription?.plan?.name || null,
          subscriptionId: inv.subscriptionId,
          items,
          kind,
          kindLabel: kind === 'domain' && inv.orderId ? ORDER_LABEL[inv.order?.type ?? 'register'] ?? SERVICE_KIND_LABEL.domain : SERVICE_KIND_LABEL[kind],
          subtotal: inv.subtotal,
          discount: inv.discount,
          tax: inv.tax,
          total: inv.total,
          creditApplied: inv.creditApplied,
          amountPaid: inv.amountPaid,
          balanceDue: open ? due : 0,
          currency: inv.currency,
          status: inv.status,
          overdue: open && !!inv.dueDate && inv.dueDate.getTime() < now,
          // Domain-order invoices are paid from the Domains page.
          payable: open && due > 0 && !inv.orderId,
          periodStart: inv.periodStart?.toISOString() ?? null,
          periodEnd: inv.periodEnd?.toISOString() ?? null,
          paidAt: inv.paidAt?.toISOString(),
          createdAt: inv.createdAt.toISOString(),
          dueDate: inv.dueDate?.toISOString(),
        }
      }),
      `Retrieved ${invoices.length} invoices`
    )
  } catch (error) {
    console.error('[invoices GET] error:', error)
    return apiError.serverError()
  }
}
