'use client'

/**
 * Shows a freshly issued temporary mailbox password exactly once. The value
 * lives only in the parent's state and is dropped when the dialog closes.
 * Clicking outside does not close it, so the password is not lost by accident.
 */
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export function TemporaryPasswordDialog({
  value,
  onClose,
}: {
  value: { address: string; password: string } | null
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const copy = async () => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value.password)
      setCopied(true)
      toast.success('Temporary password copied')
    } catch {
      // Clipboard blocked (insecure context or permission): select it instead.
      inputRef.current?.select()
      toast.error('Could not copy automatically. The password is selected; copy it manually.')
    }
  }

  const close = () => {
    setCopied(false)
    onClose()
  }

  return (
    <Dialog open={value !== null} onOpenChange={(o) => !o && close()}>
      <DialogContent onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Temporary password issued</DialogTitle>
          <DialogDescription>
            Give this password to the owner of {value?.address}. They must choose a new
            password the next time they sign in.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="mail-temp-password">Temporary password</Label>
          <div className="flex gap-2">
            <Input
              id="mail-temp-password"
              ref={inputRef}
              value={value?.password ?? ''}
              readOnly
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => void copy()}
              aria-label="Copy temporary password"
            >
              {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
        <p
          role="note"
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300"
        >
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden />
          This password will not be shown again. If it is lost, reset the password again.
        </p>
        <DialogFooter>
          <Button onClick={close}>I have saved it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
