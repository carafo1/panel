'use client'

/**
 * Result of a link the customer opened from an email (verify address,
 * confirm new address, accept team invitation) when it did NOT simply work.
 * Stays on screen until dismissed — a toast that vanishes in four seconds is
 * not enough to explain an expired link — and offers the next step.
 */
import { useState } from 'react'
import { AlertTriangle, Info, Loader2, MailCheck, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { apiFetch, useAuthStore } from '@/store/auth-store'

export interface LinkNoticeData {
  tone: 'error' | 'info'
  title: string
  message: string
  /** resend: offer "Resend verification email"; signin: offer "Sign in". */
  action?: 'resend' | 'signin'
}

export function LinkNotice({
  notice,
  onDismiss,
  onSignIn,
}: {
  notice: LinkNoticeData
  onDismiss: () => void
  onSignIn: () => void
}) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)

  const resend = async () => {
    setSending(true)
    try {
      await apiFetch('/auth/resend-verification', { method: 'POST' })
      setSent(true)
      toast.success('Verification email sent. Check your inbox.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send the email')
    } finally {
      setSending(false)
    }
  }

  const Icon = notice.tone === 'error' ? AlertTriangle : Info
  return (
    <div className="fixed inset-x-0 top-3 z-[60] flex justify-center px-3" role="alert" aria-live="assertive">
      <div
        className={`w-full max-w-lg rounded-xl border bg-card p-4 shadow-lg ${
          notice.tone === 'error' ? 'border-red-300 dark:border-red-900/60' : 'border-indigo-300 dark:border-indigo-900/60'
        }`}
      >
        <div className="flex items-start gap-3">
          <Icon
            className={`mt-0.5 size-5 shrink-0 ${notice.tone === 'error' ? 'text-red-600' : 'text-indigo-600'}`}
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{notice.title}</p>
            <p className="mt-1 text-sm text-muted-foreground">{notice.message}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {notice.action === 'resend' &&
                (isAuthenticated ? (
                  <Button size="sm" onClick={resend} disabled={sending || sent}>
                    {sending ? <Loader2 className="me-2 size-4 animate-spin" /> : <MailCheck className="me-2 size-4" />}
                    {sent ? 'Email sent' : 'Resend verification email'}
                  </Button>
                ) : (
                  <Button size="sm" onClick={onSignIn}>
                    Sign in to resend the email
                  </Button>
                ))}
              {notice.action === 'signin' && !isAuthenticated && (
                <Button size="sm" onClick={onSignIn}>
                  Sign in
                </Button>
              )}
            </div>
          </div>
          <Button variant="ghost" size="icon" className="size-8 shrink-0" onClick={onDismiss} aria-label="Dismiss message">
            <X className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  )
}
