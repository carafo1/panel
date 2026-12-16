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
import type { InvoiceDocument, InvoiceTone } from '@/lib/invoice-document'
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
      <DialogContent className="max-h-[92vh] w-[96vw] gap-0 overflow-y-auto p-0 sm:max-w-3xl">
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
        <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t bg-background/95 px-6 py-3 backdrop-blur sm:px-8">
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
          {doc?.balanceDue && onPay && (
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
  const total = doc.totals.find((t) => t.strong)?.value ?? ''
  const due = doc.dates.find((d) => d.label === 'Due')
  return (
    <article className="space-y-7 p-6 sm:p-8">
      {/* Header */}
      <header className="flex flex-col-reverse gap-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="text-lg font-semibold tracking-tight">{doc.seller.name}</p>
          <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {doc.seller.lines.map((l) => (
              <p key={l}>{l}</p>
            ))}
            <p>{doc.seller.domain}</p>
            {doc.seller.email && <p>{doc.seller.email}</p>}
          </div>
        </div>
        <div className="sm:text-end">
          <DialogTitle className="text-2xl font-bold uppercase tracking-tight text-indigo-600 dark:text-indigo-400">
            {doc.title}
          </DialogTitle>
          <DialogDescription className="mt-0.5 font-mono text-sm font-semibold text-foreground">{doc.number}</DialogDescription>
          <span
            className={cn(
              'mt-2 inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide ring-1 ring-inset',
              TONE[doc.status.tone]
            )}
          >
            {doc.status.label}
          </span>
        </div>
      </header>

      {/* Summary */}
      <section className="grid gap-5 rounded-xl bg-muted/50 p-5 sm:grid-cols-[1.1fr_1.3fr_1fr]">
        <div className="min-w-0">
          <Label>Billed to</Label>
          <p className="mt-1.5 truncate font-semibold">{doc.billTo.name}</p>
          {doc.billTo.email !== doc.billTo.name && <p className="truncate text-sm text-muted-foreground">{doc.billTo.email}</p>}
        </div>
        <dl className="grid grid-cols-[auto_1fr] content-start gap-x-4 gap-y-1 text-sm">
          {doc.dates.map((d) => (
            <div key={d.label} className="contents">
              <dt className="text-muted-foreground">{d.label}</dt>
              <dd className="font-medium">{d.value}</dd>
            </div>
          ))}
        </dl>
        <div className="sm:text-end">
          <Label>{doc.balanceDue ? 'Amount due' : doc.title === 'Credit note' ? 'Credit' : 'Total'}</Label>
          <p className={cn('mt-1 text-3xl font-bold tabular-nums tracking-tight', doc.balanceDue && 'text-indigo-600 dark:text-indigo-400')}>
            {doc.balanceDue ?? total}
          </p>
          {doc.paidNote ? (
            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">{doc.paidNote}</p>
          ) : due ? (
            <p className={cn('text-xs', doc.status.tone === 'overdue' ? 'font-medium text-red-600 dark:text-red-400' : 'text-muted-foreground')}>
              {doc.status.tone === 'overdue' ? `Was due ${due.value}` : `Due ${due.value}`}
            </p>
          ) : null}
        </div>
      </section>

      {/* Lines */}
      <section>
        <table className="w-full text-sm">
          <caption className="sr-only">Invoice items</caption>
          <thead>
            <tr className="border-b border-foreground/80 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">
              <th scope="col" className="pb-2 text-start font-semibold">Description</th>
              <th scope="col" className="hidden pb-2 text-end font-semibold sm:table-cell">Qty</th>
              <th scope="col" className="hidden pb-2 text-end font-semibold sm:table-cell">Unit price</th>
              <th scope="col" className="pb-2 text-end font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((l, i) => (
              <tr key={i} className="border-b align-top">
                <td className="py-3 pe-4">
                  <p className="font-medium">{l.description}</p>
                  {l.detail && <p className="text-xs text-muted-foreground">{l.detail}</p>}
                  {l.quantity !== 1 && <p className="text-xs text-muted-foreground sm:hidden">{l.quantity} × {l.unitPrice}</p>}
                </td>
                <td className="hidden py-3 text-end tabular-nums text-muted-foreground sm:table-cell">{l.quantity}</td>
                <td className="hidden py-3 text-end tabular-nums text-muted-foreground sm:table-cell">{l.unitPrice}</td>
                <td className="py-3 text-end font-semibold tabular-nums">{l.amount}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <dl className="ms-auto mt-4 w-full max-w-xs space-y-1.5 text-sm">
          {doc.totals.map((t) => (
            <div
              key={t.label}
              className={cn('flex justify-between gap-4', t.strong && 'border-t pt-2 text-base font-semibold', t.muted && 'text-muted-foreground')}
            >
              <dt>{t.label}</dt>
              <dd className="tabular-nums">{t.value}</dd>
            </div>
          ))}
          {doc.balanceDue ? (
            <div className="mt-2 flex justify-between gap-4 rounded-lg bg-indigo-50 px-3 py-2 font-semibold text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300">
              <dt>Amount due</dt>
              <dd className="tabular-nums">{doc.balanceDue}</dd>
            </div>
          ) : doc.paidNote ? (
            <div className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-center font-semibold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
              {doc.paidNote}
            </div>
          ) : null}
        </dl>
      </section>

      {/* How to pay */}
      {doc.payment && (doc.payment.accounts.length > 0 || doc.payment.instructions || !doc.payment.online) && (
        <section className="rounded-xl border p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <Label>Pay by transfer</Label>
            <p className="text-xs text-muted-foreground">
              Reference <span className="font-mono font-semibold text-foreground">{doc.payment.reference}</span>
            </p>
          </div>
          {doc.payment.accounts.length > 0 ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {doc.payment.accounts.map((a) => (
                <div key={a.label} className="rounded-lg bg-muted/40 p-3 text-sm">
                  <p className="mb-1.5 font-semibold">{a.label}</p>
                  <dl className="space-y-1">
                    {a.rows.map((r) => (
                      <div key={r.label} className="flex justify-between gap-3">
                        <dt className="shrink-0 text-muted-foreground">{r.label}</dt>
                        <dd className="break-all text-end font-mono text-xs leading-5">{r.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
          ) : (
            !doc.payment.online && (
              <p className="mt-2 text-sm text-muted-foreground">
                Online payment is not available right now. Contact billing and quote the reference above; we will tell you how to pay.
              </p>
            )
          )}
          {doc.payment.instructions && <p className="mt-3 whitespace-pre-line text-sm text-muted-foreground">{doc.payment.instructions}</p>}
        </section>
      )}

      {doc.notes && (
        <section>
          <Label>Notes</Label>
          <p className="mt-1.5 whitespace-pre-line text-sm">{doc.notes}</p>
        </section>
      )}
    </article>
  )
}
