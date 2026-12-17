/**
 * Load an invoice as an InvoiceDocument (lib/invoice-document) for the person
 * asking: the PDF route and the invoice view in Billing both use this, so the
 * access rule and the content are the same in both.
 *
 * Access: the invoice's owner, or an admin / super admin. Anyone else gets
 * "not found", so an invoice id never confirms that the invoice exists.
 */
import { db } from '@/lib/db'
import { panelBaseUrl } from '@/lib/brand-config'
import { buildInvoiceDocument, type InvoiceDocument } from '@/lib/invoice-document'
import { getActivePaymentMethods, manualPaymentDetails } from '@/lib/payment-methods'
import { invoiceSeller } from '@/lib/platform-settings'
import { isEmailPlanSlug } from '@/lib/billing-enforcement'

export type InvoiceDocumentResult = { ok: true; doc: InvoiceDocument } | { ok: false; status: 404 }

export async function loadInvoiceDocument(
  invoiceId: string,
  viewer: { userId: string; role?: string | null }
): Promise<InvoiceDocumentResult> {
  const invoice = await db.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      user: { select: { name: true, email: true } },
      subscription: { select: { plan: { select: { name: true, slug: true } } } },
      order: { select: { type: true } },
    },
  })
  const isAdmin = viewer.role === 'admin' || viewer.role === 'super_admin'
  if (!invoice || (!isAdmin && invoice.userId !== viewer.userId)) return { ok: false, status: 404 }

  const methods = await getActivePaymentMethods().catch(() => [])
  const manual = methods.find((m) => m.method === 'manual')
  const doc = buildInvoiceDocument({
    invoice,
    planName: invoice.subscription?.plan?.name ?? null,
    service: {
      hasPlan: !!invoice.subscription?.plan,
      planIsEmail: isEmailPlanSlug(invoice.subscription?.plan?.slug),
      domainOrderType: invoice.orderId ? (invoice.order?.type ?? 'register') : null,
    },
    customer: { name: invoice.user?.name, email: invoice.user?.email || '' },
    seller: await invoiceSeller(),
    payment: {
      online: methods.some((m) => m.method !== 'manual'),
      manual: manual ? manualPaymentDetails(manual.config, invoice.number) : null,
    },
    appUrl: panelBaseUrl(),
  })
  return { ok: true, doc }
}
