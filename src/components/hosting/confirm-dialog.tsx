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

  const settle = useCallback((value: boolean) => {
    resolver.current?.(value)
    resolver.current = null
    setOpts(null)
  }, [])

  const confirm = useCallback((next: ConfirmOptions) => {
    // A second request replaces the first, which counts as cancelled.
    resolver.current?.(false)
    setOpts(next)
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [])

  const dialog = (
    <AlertDialog open={opts !== null} onOpenChange={(open) => !open && settle(false)}>
      <AlertDialogContent>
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
