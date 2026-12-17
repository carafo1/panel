'use client'

/** Billing → Invoices: open an invoice, download its PDF, and "Pay now" for anything still due. */
import { Download, Eye, FileText } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { tidyItemText } from '@/lib/invoice-document'
import { formatDate, formatMoney, type InvoiceRow } from './billing-types'
import { SERVICE_KIND_CLASS } from './invoice-viewer'
import { cn } from '@/lib/utils'

/** "Web hosting", "Email hosting", "Domain renewal" … above the description. */
function KindLabel({ inv }: { inv: InvoiceRow }) {
  if (!inv.kindLabel) return null
  return (
    <span className={cn('block text-[10px] font-bold uppercase tracking-wider', SERVICE_KIND_CLASS[inv.kind ?? 'other'])}>
      {inv.kindLabel}
    </span>
  )
}

function statusOf(inv: InvoiceRow): { label: string; className: string } {
  if (inv.status === 'paid') return { label: 'Paid', className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' }
  if (inv.status === 'void' || inv.status === 'cancelled') return { label: 'Void', className: 'bg-muted text-muted-foreground' }
  if (inv.status === 'refunded') return { label: 'Refunded', className: 'bg-muted text-muted-foreground' }
  if (inv.overdue) return { label: 'Overdue', className: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400' }
  if (inv.status === 'partially_paid') return { label: 'Part paid', className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400' }
  return { label: 'Due', className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400' }
}

function describe(inv: InvoiceRow): string {
  const first = inv.items?.[0]?.description
  if (first) return tidyItemText(first)
  if (inv.domainName) return `Domain ${inv.domainName}`
  return inv.planName || 'Invoice'
}

export function InvoicesCard({
  invoices,
  loading,
  error,
  onRetry,
  onPay,
  onView,
}: {
  invoices: InvoiceRow[]
  loading: boolean
  error: string | null
  onRetry: () => void
  onPay: (inv: InvoiceRow) => void
  onView: (inv: InvoiceRow) => void
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileText className="size-5 text-indigo-600" aria-hidden="true" /> Invoices
        </CardTitle>
        <CardDescription>Every bill on your account. Open one to see it in full, download the PDF, or pay what is due.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-2" role="status" aria-label="Loading invoices">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : error ? (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
            <p>{error}</p>
            <Button size="sm" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : invoices.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No invoices yet.</p>
        ) : (
          <>
            {/* Phones: stacked rows; wider screens: a table. */}
            <ul className="divide-y sm:hidden">
              {invoices.map((inv) => {
                const st = statusOf(inv)
                return (
                  <li key={inv.id} className="space-y-2 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button type="button" onClick={() => onView(inv)} className="font-mono text-sm font-medium text-indigo-600 underline-offset-4 hover:underline focus-visible:underline dark:text-indigo-400">{inv.number}</button>
                        <KindLabel inv={inv} />
                        <p className="truncate text-xs text-muted-foreground">{describe(inv)}</p>
                      </div>
                      <Badge variant="outline" className={st.className}>
                        {st.label}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span>
                        {formatMoney(inv.total, inv.currency)}
                        <span className="ms-2 text-xs text-muted-foreground">{formatDate(inv.createdAt)}</span>
                      </span>
                      <span className="flex gap-2">
                        <Button asChild size="sm" variant="ghost">
                          <a href={`/api/invoices/${inv.id}/pdf?download=1`} download aria-label={`Download invoice ${inv.number} as PDF`}>
                            <Download className="size-4" aria-hidden="true" />
                          </a>
                        </Button>
                        {inv.payable && (
                          <Button size="sm" onClick={() => onPay(inv)}>
                            Pay {formatMoney(inv.balanceDue, inv.currency)}
                          </Button>
                        )}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
            <div className="hidden sm:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Invoice</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="hidden md:table-cell">Description</TableHead>
                    <TableHead className="text-end">Amount</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-end">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invoices.map((inv) => {
                    const st = statusOf(inv)
                    return (
                      <TableRow key={inv.id}>
                        <TableCell className="font-mono text-sm">
                          <button type="button" onClick={() => onView(inv)} className="font-medium text-indigo-600 underline-offset-4 hover:underline focus-visible:underline dark:text-indigo-400" aria-label={`View invoice ${inv.number}`}>
                            {inv.number}
                          </button>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{formatDate(inv.createdAt)}</TableCell>
                        <TableCell className="hidden max-w-[280px] truncate md:table-cell" title={describe(inv)}>
                          <KindLabel inv={inv} />
                          <span className="block truncate">{describe(inv)}</span>
                        </TableCell>
                        <TableCell className="text-end font-medium">{formatMoney(inv.total, inv.currency)}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className={st.className}>
                            {st.label}
                          </Badge>
                          {inv.payable && inv.dueDate && (
                            <span className="ms-2 text-xs text-muted-foreground">due {formatDate(inv.dueDate)}</span>
                          )}
                        </TableCell>
                        <TableCell className="text-end">
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => onView(inv)} aria-label={`View invoice ${inv.number}`}>
                              <Eye className="size-4" aria-hidden="true" />
                              <span className="ms-1 hidden lg:inline">View</span>
                            </Button>
                            <Button asChild size="sm" variant="ghost">
                              <a href={`/api/invoices/${inv.id}/pdf?download=1`} download aria-label={`Download invoice ${inv.number} as PDF`}>
                                <Download className="size-4" aria-hidden="true" />
                                <span className="ms-1 hidden lg:inline">PDF</span>
                              </a>
                            </Button>
                            {inv.payable && (
                              <Button size="sm" onClick={() => onPay(inv)}>
                                Pay now
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
