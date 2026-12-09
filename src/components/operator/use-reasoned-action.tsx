'use client'

/**
 * Run an operator action that needs a written reason: ask for it in the
 * styled reason dialog, POST { action, reason, ...extra } to the endpoint,
 * toast the server's answer and reload. The server enforces every rule; the
 * dialog only explains what is about to happen.
 */
import { useCallback, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { useReasonDialog, type ReasonOptions } from '@/components/hosting/confirm-dialog'

interface ActionResponse {
  success?: boolean
  message?: string
  /** Verification re-check: false = ran fine, domain still not proven. */
  verified?: boolean
}

export function useReasonedAction(
  url: string,
  reload: () => Promise<void> | void
): { run: (action: string, dialog: ReasonOptions, extra?: Record<string, unknown>) => Promise<void>; busy: string | null; dialog: ReactNode } {
  const [askReason, dialog] = useReasonDialog()
  const [busy, setBusy] = useState<string | null>(null)

  const run = useCallback(
    async (action: string, opts: ReasonOptions, extra: Record<string, unknown> = {}) => {
      const reason = await askReason(opts)
      if (!reason) return
      setBusy(action)
      try {
        const res = await apiFetch<ActionResponse>(url, { method: 'POST', body: JSON.stringify({ action, reason, ...extra }) })
        if (res.verified === false) toast.info(res.message || 'Not verified yet')
        else toast.success(res.message || 'Done')
        await reload()
      } catch (e) {
        toast.error(e instanceof Error ? e.message : 'Action failed')
      } finally {
        setBusy(null)
      }
    },
    [askReason, url, reload]
  )

  return { run, busy, dialog }
}
