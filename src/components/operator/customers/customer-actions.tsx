'use client'

/**
 * Account actions for Customer 360. Each goes to an existing endpoint with
 * its own server-side rules; the menu only hides what the server would refuse
 * and asks for confirmation — with a written reason wherever money or access
 * is involved.
 *
 *   standing (suspend / fraud / close / restore) → PATCH /api/admin/users
 *   sign out everywhere                          → POST  /api/admin/users/[id]/sessions
 *   role                                         → PATCH /api/admin/users/[id]/role
 *   support access                               → POST  /api/admin/impersonate
 *   verify email, password reset, reset 2FA      → POST  /api/admin/customers/[id]/actions
 */
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Ban,
  ChevronDown,
  KeyRound,
  LifeBuoy,
  Loader2,
  LogOut,
  MailCheck,
  RotateCcw,
  ShieldAlert,
  ShieldOff,
  UserCog,
  Wallet,
  XCircle,
} from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useAuthStore } from '@/store/auth-store'
import { useConfirmDialog, useReasonDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isOperator, roleLabel } from '@/lib/roles'
import type { Customer360 } from './types'

const ROLES = ['user', 'client', 'admin', 'super_admin'] as const

export function CustomerActions({ data, reload, onOpenTab }: { data: Customer360; reload: () => Promise<void>; onOpenTab: (tab: string) => void }) {
  const c = data.customer
  const viewerId = useAuthStore((s) => s.user?.id)
  const superAdmin = data.viewer.role === 'super_admin'
  const self = c.id === (viewerId ?? data.viewer.id)
  const targetOperator = isOperator(c.role)
  // Operator accounts are a super admin's business (the server enforces it).
  const canManage = !self && (!targetOperator || superAdmin)

  const [confirm, confirmDialog] = useConfirmDialog()
  const [askReason, reasonDialog] = useReasonDialog()
  const [busy, setBusy] = useState(false)
  const [roleOpen, setRoleOpen] = useState(false)
  const [role, setRole] = useState(c.role)
  const [roleReason, setRoleReason] = useState('')
  const operatorChange = isOperator(role) || isOperator(c.role)

  const run = async (fn: () => Promise<{ message?: string } | void>, fallback: string, after: 'reload' | 'leave' = 'reload') => {
    setBusy(true)
    try {
      const res = await fn()
      toast.success((res && res.message) || fallback)
      if (after === 'reload') await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Action failed')
    } finally {
      setBusy(false)
    }
  }

  const setStanding = async (status: 'suspended' | 'fraud' | 'closed' | 'active') => {
    let reason: string | null = null
    if (status === 'active') {
      const ok = await confirm({
        title: `Restore ${c.email}?`,
        body: 'They can sign in again, and websites and mail stopped by the suspension are brought back.',
        cta: 'Restore account',
      })
      if (!ok) return
    } else {
      const copy = {
        suspended: { title: `Suspend ${c.email}?`, cta: 'Suspend account' },
        fraud: { title: `Mark ${c.email} as fraud?`, cta: 'Mark as fraud' },
        closed: { title: `Close ${c.email}?`, cta: 'Close account' },
      }[status]
      reason = await askReason({
        ...copy,
        body: 'Sign-in is blocked at once, every session ends, and their websites and mail are stopped (not deleted). The customer is emailed the reason, and it is kept in the audit log.',
        destructive: true,
        placeholder: status === 'fraud' ? 'e.g. Chargeback on invoice INV-2026-0042, stolen card' : 'e.g. Invoice INV-2026-0042 unpaid for 30 days',
      })
      if (!reason) return
    }
    await run(
      () => apiFetch('/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: c.id, status, reason }) }),
      'Account updated'
    )
  }

  const accountAction = async (action: 'verify_email' | 'send_password_reset' | 'reset_2fa') => {
    let reason: string | null = null
    if (action === 'verify_email') {
      if (!(await confirm({ title: `Mark ${c.email} as verified?`, body: 'Only when you have confirmed they own this address (for example they wrote from it to support).', cta: 'Mark verified' }))) return
    } else if (action === 'send_password_reset') {
      if (!(await confirm({ title: `Send a password reset email to ${c.email}?`, body: 'They get the normal reset link, valid for 1 hour. Their current password keeps working until they use it.', cta: 'Send reset link' }))) return
    } else {
      reason = await askReason({
        title: `Reset two-factor authentication for ${c.email}?`,
        body: 'Their authenticator and backup codes stop working and they sign in with the password alone until they turn 2FA on again. Only do this after verifying their identity. They are notified by email and in the panel.',
        cta: 'Reset 2FA',
        destructive: true,
        placeholder: 'e.g. Ticket #1234: lost phone, identity checked against invoice details',
      })
      if (!reason) return
    }
    await run(
      () => apiFetch(`/admin/customers/${c.id}/actions`, { method: 'POST', body: JSON.stringify({ action, reason }) }),
      'Done'
    )
  }

  const signOutEverywhere = async () => {
    if (!(await confirm({ title: `Sign ${c.email} out on every device?`, body: 'They will need their password to sign in again. The account stays active.', cta: 'Sign out everywhere', destructive: true }))) return
    await run(() => apiFetch(`/admin/users/${c.id}/sessions`, { method: 'POST' }), 'Signed out everywhere')
  }

  const startSupport = async () => {
    const reason = await askReason({
      title: `Log in as ${c.email}?`,
      body: 'You will see the panel exactly as they do for up to 1 hour. Everything you do is logged against your admin account, and the customer is notified with your reason. Use "Return to admin" to come back.',
      cta: 'Start support access',
      placeholder: 'e.g. Ticket #1234: customer cannot see their invoices',
    })
    if (!reason) return
    setBusy(true)
    try {
      await apiFetch('/admin/impersonate', { method: 'POST', body: JSON.stringify({ userId: c.id, switchSession: true, reason }) })
      window.location.assign('/')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not start support access')
      setBusy(false)
    }
  }

  const saveRole = async () => {
    setRoleOpen(false)
    if (role === c.role) return
    await run(
      () => apiFetch(`/admin/users/${c.id}/role`, { method: 'PATCH', body: JSON.stringify({ role, reason: roleReason.trim() || undefined }) }),
      `Role changed to ${roleLabel(role)}`
    )
  }

  const suspended = c.status !== 'active'

  return (
    <>
      {superAdmin && !self && !targetOperator && (
        <Button variant="outline" size="sm" onClick={() => void startSupport()} disabled={busy}>
          <LifeBuoy className="size-4" /> Support access
        </Button>
      )}
      <Button variant="outline" size="sm" onClick={() => onOpenTab('credit')}>
        <Wallet className="size-4" /> Adjust credit
      </Button>
      {/* Non-modal: the menu opens a dialog; a modal menu left the page unclickable after that dialog closed. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="sm" disabled={busy || self} title={self ? 'Use Settings for your own account' : undefined}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            Account actions <ChevronDown className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="truncate">{c.email}</DropdownMenuLabel>
          {!canManage && (
            <p className="px-2 pb-2 text-xs text-muted-foreground">Only a super admin can act on an admin account.</p>
          )}
          <DropdownMenuSeparator />
          {!c.emailVerified && (
            <DropdownMenuItem disabled={!canManage} onClick={() => void accountAction('verify_email')}>
              <MailCheck className="size-4" /> Mark email verified
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={!canManage} onClick={() => void accountAction('send_password_reset')}>
            <KeyRound className="size-4" /> Send password reset email
          </DropdownMenuItem>
          {superAdmin && c.twoFactorEnabled && (
            <DropdownMenuItem disabled={!canManage} onClick={() => void accountAction('reset_2fa')}>
              <ShieldOff className="size-4" /> Reset two-factor…
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={!canManage} onClick={() => void signOutEverywhere()}>
            <LogOut className="size-4" /> Sign out all devices
          </DropdownMenuItem>
          {superAdmin && (
            <DropdownMenuItem disabled={!canManage} onClick={() => { setRole(c.role); setRoleReason(''); setRoleOpen(true) }}>
              <UserCog className="size-4" /> Change role…
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {suspended ? (
            <DropdownMenuItem disabled={!canManage} onClick={() => void setStanding('active')}>
              <RotateCcw className="size-4" /> Restore account
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={!canManage} onClick={() => void setStanding('suspended')}>
              <Ban className="size-4" /> Suspend…
            </DropdownMenuItem>
          )}
          {c.status !== 'fraud' && (
            <DropdownMenuItem variant="destructive" disabled={!canManage} onClick={() => void setStanding('fraud')}>
              <ShieldAlert className="size-4" /> Mark as fraud…
            </DropdownMenuItem>
          )}
          {c.status !== 'closed' && (
            <DropdownMenuItem variant="destructive" disabled={!canManage} onClick={() => void setStanding('closed')}>
              <XCircle className="size-4" /> Close account…
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={roleOpen} onOpenChange={setRoleOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Change role</DialogTitle>
            <DialogDescription>
              {c.email}. Admin roles grant access to this console; an admin without two-factor gets no admin powers until they turn it on. Their API keys are revoked on any role change.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="c360-role">Role</Label>
            <select
              id="c360-role"
              className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
              value={role}
              onChange={(e) => setRole(e.target.value)}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r)}
                </option>
              ))}
            </select>
          </div>
          {operatorChange && (
            <div className="space-y-1.5">
              <Label htmlFor="c360-role-reason">Reason (kept in the audit log)</Label>
              <textarea
                id="c360-role-reason"
                rows={2}
                maxLength={500}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                placeholder="e.g. Joining the support rota from Monday"
                value={roleReason}
                onChange={(e) => setRoleReason(e.target.value)}
              />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRoleOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void saveRole()} disabled={role === c.role || (operatorChange && roleReason.trim().length < 3)}>
              Save role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {confirmDialog}
      {reasonDialog}
    </>
  )
}
