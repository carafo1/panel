'use client'

/**
 * Promise-based confirm built on the styled AlertDialog, replacing the
 * browser's window.confirm() in hosting screens.
 *
 *   const [confirm, confirmDialog] = useConfirmDialog()
 *   if (!(await confirm({ title: 'Turn off SFTP?', body: '…', cta: 'Turn off', destructive: true }))) return
 *   …
 *   return <>{…}{confirmDialog}</>
 */
import { useCallback, useRef, useState, type ReactNode } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'

/**
 * These dialogs open from code, not from a Radix Trigger, so Radix has no
 * element to give focus back to on close and it would land on <body>.
 * Remember what had focus when the dialog was requested and return there,
 * so keyboard and screen-reader users stay where they were.
 */
function useFocusReturn() {
  const opener = useRef<HTMLElement | null>(null)
  const remember = useCallback(() => {
    const el = typeof document !== 'undefined' ? document.activeElement : null
    opener.current = el instanceof HTMLElement && el !== document.body ? el : null
  }, [])
  const onCloseAutoFocus = useCallback((e: Event) => {
    const el = opener.current
    opener.current = null
    if (el && el.isConnected) {
      e.preventDefault()
      el.focus()
    }
  }, [])
  return { remember, onCloseAutoFocus }
}

export interface ConfirmOptions {
  title: string
  body?: ReactNode
  cta?: string
  cancel?: string
  destructive?: boolean
}

export function useConfirmDialog(): [(opts: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null)
  const resolver = useRef<((v: boolean) => void) | null>(null)
  const { remember: rememberFocus, onCloseAutoFocus: returnFocus } = useFocusReturn()

  const settle = useCallback((value: boolean) => {
    resolver.current?.(value)
    resolver.current = null
    setOpts(null)
  }, [])

  const confirm = useCallback((next: ConfirmOptions) => {
    // A second request replaces the first, which counts as cancelled.
    resolver.current?.(false)
    rememberFocus()
    setOpts(next)
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [rememberFocus])

  const dialog = (
    <AlertDialog open={opts !== null} onOpenChange={(open) => !open && settle(false)}>
      <AlertDialogContent onCloseAutoFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{opts?.title}</AlertDialogTitle>
          {opts?.body && <AlertDialogDescription>{opts.body}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => settle(false)}>{opts?.cancel ?? 'Cancel'}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => settle(true)}
            className={cn(opts?.destructive && 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600/40')}
          >
            {opts?.cta ?? 'Continue'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return [confirm, dialog]
}

export interface ReasonOptions extends ConfirmOptions {
  /** Label above the reason box. */
  label?: string
  placeholder?: string
  /** Shortest reason accepted (default 3 characters, as the server requires). */
  minLength?: number
}

/**
 * Like useConfirmDialog, but the action needs a written reason (support
 * access, mailbox password resets, transfers). Resolves with the trimmed
 * reason, or null when cancelled.
 */
export function useReasonDialog(): [(opts: ReasonOptions) => Promise<string | null>, ReactNode] {
  const [opts, setOpts] = useState<ReasonOptions | null>(null)
  const [reason, setReason] = useState('')
  const resolver = useRef<((v: string | null) => void) | null>(null)
  const { remember: rememberFocus, onCloseAutoFocus: returnFocus } = useFocusReturn()

  const settle = useCallback((value: string | null) => {
    resolver.current?.(value)
    resolver.current = null
    setOpts(null)
    setReason('')
  }, [])

  const ask = useCallback((next: ReasonOptions) => {
    resolver.current?.(null)
    rememberFocus()
    setReason('')
    setOpts(next)
    return new Promise<string | null>((resolve) => {
      resolver.current = resolve
    })
  }, [rememberFocus])

  const min = opts?.minLength ?? 3
  const valid = reason.trim().length >= min

  const dialog = (
    <AlertDialog open={opts !== null} onOpenChange={(open) => !open && settle(null)}>
      <AlertDialogContent onCloseAutoFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{opts?.title}</AlertDialogTitle>
          {opts?.body && <AlertDialogDescription>{opts.body}</AlertDialogDescription>}
        </AlertDialogHeader>
        <div className="space-y-1.5">
          <label htmlFor="reason-dialog-input" className="text-sm font-medium">
            {opts?.label ?? 'Reason (required)'}
          </label>
          <textarea
            id="reason-dialog-input"
            className="min-h-20 w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            placeholder={opts?.placeholder}
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            aria-required="true"
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => settle(null)}>{opts?.cancel ?? 'Cancel'}</AlertDialogCancel>
          <AlertDialogAction
            disabled={!valid}
            onClick={(e) => {
              if (!valid) {
                e.preventDefault()
                return
              }
              settle(reason.trim())
            }}
            className={cn(opts?.destructive && 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600/40')}
          >
            {opts?.cta ?? 'Continue'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return [ask, dialog]
}
