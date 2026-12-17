'use client'

/**
 * Billing → an invoice, read inside the panel.
 *
 * Renders the same invoice document as the PDF (lib/invoice-document, served
 * by /api/invoices/:id/document), so what the customer reads here and what
 * they download always agree. Actions: download the PDF, open it to print,
 * and pay what is still due.
 */
import { useEffect, useState } from 'react'
import { Download, Printer, RefreshCw } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import type { InvoiceDocument, InvoiceTone, ServiceKind } from '@/lib/invoice-document'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

const TONE: Record<InvoiceTone, string> = {
  paid: 'bg-emerald-500/10 text-emerald-700 ring-emerald-600/20 dark:text-emerald-400',
  due: 'bg-amber-500/10 text-amber-700 ring-amber-600/20 dark:text-amber-400',
  overdue: 'bg-red-500/10 text-red-700 ring-red-600/20 dark:text-red-400',
  muted: 'bg-muted text-muted-foreground ring-border',
}

/** Same colours as the PDF: hosting indigo, email teal, domain amber. */
export const SERVICE_KIND_CLASS: Record<ServiceKind, string> = {
  hosting: 'text-indigo-600 dark:text-indigo-400',
  email: 'text-teal-700 dark:text-teal-400',
  domain: 'text-amber-700 dark:text-amber-400',
  other: 'text-muted-foreground',
}

export type InvoicePayTarget = { id: string; number: string; balanceDue: number; currency: string }

export function InvoiceViewer({
  invoiceId,
  onClose,
  onPay,
}: {
  invoiceId: string | null
  onClose: () => void
  /** Pay the balance; omitted where paying is not possible. */
  onPay?: (target: InvoicePayTarget) => void
}) {
  const [doc, setDoc] = useState<InvoiceDocument | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!invoiceId) return
    let cancelled = false
    setDoc(null)
    setError(null)
    apiFetch<{ document: InvoiceDocument }>(`/invoices/${encodeURIComponent(invoiceId)}/document`)
      .then((res) => {
        if (!cancelled) setDoc(res.document)
      })
      .catch((err: { status?: number }) => {
        if (cancelled) return
        setError(err?.status === 404 ? 'This invoice was not found on your account.' : 'The invoice could not be loaded.')
      })
    return () => {
      cancelled = true
    }
  }, [invoiceId, attempt])

  const pdfHref = invoiceId ? `/api/invoices/${encodeURIComponent(invoiceId)}/pdf` : '#'

  return (
    <Dialog open={!!invoiceId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] w-[96vw] min-w-0 grid-cols-[minmax(0,1fr)] gap-0 overflow-x-hidden overflow-y-auto p-0 sm:max-w-3xl">
        <div className="h-1.5 w-full rounded-t-lg bg-indigo-600" aria-hidden="true" />
        {!doc ? (
          <div className="space-y-4 p-6 sm:p-8">
            <DialogTitle className="sr-only">Invoice</DialogTitle>
            <DialogDescription className="sr-only">Invoice details</DialogDescription>
            {error ? (
              <div className="flex flex-col items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
                <p>{error}</p>
                <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                  <RefreshCw className="size-4" aria-hidden="true" /> Try again
                </Button>
              </div>
            ) : (
              <div role="status" aria-label="Loading invoice" className="space-y-4">
                <Skeleton className="h-8 w-48" />
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-32 w-full" />
              </div>
            )}
          </div>
        ) : (
          <InvoiceBody doc={doc} />
        )}

        {/* Actions stay in view while the invoice scrolls. */}
        <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:px-8">
          <Button asChild variant="ghost" size="sm">
            <a href={pdfHref} target="_blank" rel="noopener">
              <Printer className="size-4" aria-hidden="true" /> Open to print
            </a>
          </Button>
          <Button asChild variant="outline" size="sm">
            <a href={`${pdfHref}?download=1`} download>
              <Download className="size-4" aria-hidden="true" /> Download PDF
            </a>
          </Button>
          {doc?.balanceDue && doc.payInPanel && onPay && (
            <Button
              size="sm"
              onClick={() => onPay({ id: doc.id, number: doc.number, balanceDue: doc.balanceDueAmount, currency: doc.currency })}
            >
              Pay {doc.balanceDue}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function Label({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn('text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80', className)}>{children}</p>
}

function InvoiceBody({ doc }: { doc: InvoiceDocument }) {
  const meta: Array<[string, string]> = [
    [doc.title === 'Invoice' ? 'Invoice #' : 'Number', doc.number],
    ...doc.dates.map((d): [string, string] => [d.label === 'Issued' ? 'Date' : d.label === 'Due' ? 'Due date' : d.label, d.value]),
  ]
  const pay = doc.payment
  return (
    <article className="min-w-0 space-y-6 p-5 sm:p-7">
      {/* Header band: title and company left, logo and status right (as on the PDF). */}
      <header className="flex flex-col-reverse gap-4 rounded-xl bg-indigo-50 p-5 sm:flex-row sm:items-start sm:justify-between sm:p-6 dark:bg-indigo-500/10">
        <div className="min-w-0">
          <DialogTitle className="text-3xl font-extrabold uppercase tracking-tight sm:text-4xl">{doc.title}</DialogTitle>
          <DialogDescription className="sr-only">
            {doc.title} {doc.number}, {doc.status.label}
          </DialogDescription>
          <p className="mt-3 font-semibold">{doc.seller.name}</p>
          <div className="mt-0.5 space-y-0.5 text-xs text-muted-foreground">
            {doc.seller.lines.map((l) => (
              <p key={l}>{l}</p>
            ))}
            <p>{doc.seller.email || doc.seller.domain}</p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 sm:flex-col sm:items-end">
          <img src="/apsamo-logo.png" alt="Apsamo" className="h-9 w-auto object-contain dark:brightness-0 dark:invert" />
          <span
            className={cn(
              'inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide ring-1 ring-inset',
              TONE[doc.status.tone]
            )}
          >
            {doc.status.label}
          </span>
        </div>
      </header>

      {/* Bill to · invoice details */}
      <section className="grid gap-5 sm:grid-cols-2">
        <div className="min-w-0">
          <Label>Bill to</Label>
          <p className="mt-1 truncate text-lg font-semibold">{doc.billTo.name}</p>
          {doc.billTo.email !== doc.billTo.name && <p className="truncate text-sm text-muted-foreground">{doc.billTo.email}</p>}
        </div>
        <dl className="grid grid-cols-[auto_auto] content-start justify-start gap-x-5 gap-y-1 text-sm sm:justify-end">
          {meta.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="font-semibold sm:text-end">{label}</dt>
              <dd className="text-muted-foreground sm:text-end">{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      {/* Items */}
      <section className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-sm">
          <caption className="sr-only">Invoice items</caption>
          <thead>
            <tr className="bg-indigo-50 text-start dark:bg-indigo-500/10">
              <th scope="col" className="rounded-s-md px-3 py-2.5 text-start font-semibold">Service</th>
              <th scope="col" className="px-3 py-2.5 text-start font-semibold">Details</th>
              <th scope="col" className="px-3 py-2.5 text-end font-semibold">Qty</th>
              <th scope="col" className="px-3 py-2.5 text-end font-semibold">Rate</th>
              <th scope="col" className="rounded-e-md px-3 py-2.5 text-end font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((l, i) => (
              <tr key={i} className="border-b align-top">
                <td className="px-3 py-3">
                  <p className={cn('text-[10px] font-bold uppercase tracking-wider', SERVICE_KIND_CLASS[l.kind])}>{l.kindLabel}</p>
                  <p className="font-semibold">{l.description}</p>
                </td>
                <td className="px-3 py-3 pt-[1.6rem] text-muted-foreground">{l.detail ?? '—'}</td>
                <td className="px-3 py-3 pt-[1.6rem] text-end tabular-nums">{l.quantity}</td>
                <td className="px-3 py-3 pt-[1.6rem] text-end tabular-nums">{l.unitPrice}</td>
                <td className="px-3 py-3 pt-[1.6rem] text-end font-semibold tabular-nums">{l.amount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* Payment (left) · totals (right) */}
      <section className="grid gap-6 sm:grid-cols-[1fr_minmax(0,17rem)]">
        <div className="min-w-0 space-y-3 text-sm sm:order-none order-last">
          {pay ? (
            <>
              <div>
                <p className="font-semibold">Payment instructions</p>
                <p className="text-xs text-muted-foreground">
                  Reference <span className="font-mono font-semibold text-foreground">{pay.reference}</span>
                </p>
              </div>
              {!doc.payInPanel ? (
                <p className="text-muted-foreground">Pay this order from Domains, Orders.</p>
              ) : pay.online ? (
                <p className="text-muted-foreground">Pay online with the Pay button below.</p>
              ) : null}
              {pay.accounts.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {pay.accounts.map((a) => (
                    <div key={a.label} className="rounded-lg bg-muted/40 p-3">
                      <p className="mb-1 font-semibold">{a.label}</p>
                      <dl className="space-y-0.5 text-xs">
                        {a.rows.map((r) => (
                          <div key={r.label} className="flex justify-between gap-3">
                            <dt className="shrink-0 text-muted-foreground">{r.label}</dt>
                            <dd className="break-all text-end font-mono">{r.value}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  ))}
                </div>
              )}
              {!pay.online && !pay.accounts.length && doc.payInPanel && (
                <p className="text-muted-foreground">
                  Online payment is not available right now. Contact billing and quote the reference above; we will tell you how to pay.
                </p>
              )}
              {pay.instructions && <p className="whitespace-pre-line text-xs text-muted-foreground">{pay.instructions}</p>}
            </>
          ) : doc.paidNote ? (
            <div>
              <p className="font-semibold">Payment received</p>
              <p className="text-muted-foreground">{doc.paidNote}. Thank you.</p>
            </div>
          ) : null}
          {doc.notes && (
            <div>
              <p className="font-semibold">Notes</p>
              <p className="whitespace-pre-line text-muted-foreground">{doc.notes}</p>
            </div>
          )}
        </div>

        <dl className="space-y-1.5 text-sm">
          {doc.totals.map((t) => (
            <div
              key={t.label}
              className={cn('flex justify-between gap-4 px-3', t.strong && 'border-t pt-2 font-semibold', t.muted && 'text-muted-foreground')}
            >
              <dt>{t.label}</dt>
              <dd className="tabular-nums">{t.value}</dd>
            </div>
          ))}
          {doc.balanceDue ? (
            <div className="mt-2 flex items-center justify-between gap-4 rounded-md bg-indigo-50 px-3 py-3 dark:bg-indigo-500/10">
              <dt className="font-semibold">Amount due</dt>
              <dd className="text-2xl font-bold tabular-nums text-indigo-600 dark:text-indigo-400">{doc.balanceDue}</dd>
            </div>
          ) : doc.paidNote ? (
            <div className="mt-2 rounded-md bg-emerald-50 px-3 py-2.5 text-center font-semibold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
              Paid in full
            </div>
          ) : null}
        </dl>
      </section>
    </article>
  )
}
