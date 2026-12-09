'use client'

/**
 * Invite an operator (super admin). The invitee gets a single-use link,
 * sets a password and must turn on two-factor before the role is granted.
 * When the email could not be sent, the link is shown here once to hand
 * over another way.
 */
import { useState } from 'react'
import { Check, Copy, Loader2, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { selectClass } from '../ui'

interface InviteResult {
  message: string
  emailSent: boolean
  inviteUrl?: string
}

export function InviteDialog({ onInvited }: { onInvited: () => void }) {
  const [open, setOpen] = useState(false)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<'admin' | 'super_admin'>('admin')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<InviteResult | null>(null)
  const [copied, setCopied] = useState(false)

  const reset = () => {
    setEmail('')
    setRole('admin')
    setError(null)
    setResult(null)
    setCopied(false)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Enter a valid email address.')
      return
    }
    setBusy(true)
    try {
      const r = await apiFetch<InviteResult>('/admin/team/actions', { method: 'POST', body: JSON.stringify({ action: 'invite', email: email.trim(), role }) })
      setResult(r)
      if (r.emailSent) toast.success(r.message)
      onInvited()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the invitation')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!result?.inviteUrl) return
    try {
      await navigator.clipboard.writeText(result.inviteUrl)
      setCopied(true)
    } catch {
      toast.error('Copy failed: select the link and copy it by hand.')
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) reset()
      }}
    >
      <Button size="sm" onClick={() => setOpen(true)}>
        <UserPlus className="size-4" /> Invite operator
      </Button>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Invite an operator</DialogTitle>
          <DialogDescription>
            They get a link that works once for 72 hours, set a password and must turn on two-factor authentication. The role is granted only after that.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="space-y-3">
            <p className="text-sm" role="status">{result.message}</p>
            {result.inviteUrl && (
              <div className="space-y-1.5">
                <Label htmlFor="invite-link">Invitation link (shown once)</Label>
                <div className="flex gap-2">
                  <Input id="invite-link" readOnly value={result.inviteUrl} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
                  <Button type="button" variant="outline" size="icon" onClick={() => void copy()} aria-label="Copy invitation link">
                    {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">Send it over a channel only the invitee reads. Anyone with the link can claim the invitation.</p>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={reset}>Invite someone else</Button>
              <Button onClick={() => setOpen(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(e) => void submit(e)} noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="invite-email">Email address</Label>
              <Input
                id="invite-email"
                type="email"
                autoComplete="off"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                aria-invalid={!!error}
                aria-describedby={error ? 'invite-error' : undefined}
                placeholder="name@company.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invite-role">Role</Label>
              <select id="invite-role" className={selectClass} value={role} onChange={(e) => setRole(e.target.value as 'admin' | 'super_admin')}>
                <option value="admin">Admin: runs customers, billing and support</option>
                <option value="super_admin">Super admin: also manages operators and platform settings</option>
              </select>
            </div>
            {error && (
              <p id="invite-error" role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" />} Send invitation
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
