'use client'

/**
 * Super admin actions on another operator. Each goes to the endpoint that
 * owns the rule (the server enforces them all; this menu only hides what it
 * would refuse) and asks for a written reason first:
 *
 *   change role       PATCH /api/admin/users/[id]/role   (never the last super admin)
 *   reset 2FA         POST  /api/admin/customers/[id]/actions { reset_2fa }
 *   suspend / restore PATCH /api/admin/users              (a super admin cannot be suspended)
 *   remove access     POST  /api/admin/team/actions       { remove_access }
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { Ban, ChevronDown, KeyRound, Loader2, LogOut, RotateCcw, ShieldOff, UserMinus, UserCog } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useReasonDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useOperatorNav } from '../ui'
import type { Operator } from './types'

export function MemberActions({ op, reload }: { op: Operator; reload: () => Promise<void> }) {
  const navigate = useOperatorNav()
  const [askReason, reasonDialog] = useReasonDialog()
  const [busy, setBusy] = useState(false)
  const superAdmin = op.role === 'super_admin'
  const suspended = op.status !== 'active'

  const act = async (opts: Parameters<typeof askReason>[0], call: (reason: string) => Promise<{ message?: string }>, fallback: string) => {
    const reason = await askReason(opts)
    if (!reason) return
    setBusy(true)
    try {
      const r = await call(reason)
      toast.success(r?.message || fallback)
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Action failed')
    } finally {
      setBusy(false)
    }
  }

  const changeRole = () => {
    const next = superAdmin ? 'admin' : 'super_admin'
    return act(
      {
        title: superAdmin ? `Make ${op.email} an admin?` : `Make ${op.email} a super admin?`,
        body: superAdmin
          ? 'They keep the console but can no longer manage operators, platform settings or support access. Their API keys are revoked.'
          : 'They can then manage operators, platform settings, support access and every other super admin action. Their API keys are revoked.',
        cta: superAdmin ? 'Make admin' : 'Make super admin',
        destructive: superAdmin,
        placeholder: superAdmin ? 'e.g. Moving to the support rota' : 'e.g. Taking over platform operations',
      },
      (reason) => apiFetch(`/admin/users/${op.id}/role`, { method: 'PATCH', body: JSON.stringify({ role: next, reason }) }),
      'Role changed'
    )
  }

  return (
    <>
      {/* Non-modal: an item opens a dialog; a modal menu would leave the page inert after it closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={busy} aria-label={`Actions for ${op.email}`}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            Manage <ChevronDown className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="truncate">{op.email}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void changeRole()}>
            <UserCog className="size-4" /> {superAdmin ? 'Make admin…' : 'Make super admin…'}
          </DropdownMenuItem>
          {op.twoFactorEnabled && (
            <DropdownMenuItem
              onClick={() =>
                void act(
                  {
                    title: `Reset two-factor for ${op.email}?`,
                    body: 'Their authenticator and backup codes stop working. Until they turn two-factor on again they have no admin powers where the platform requires it. They are notified.',
                    cta: 'Reset 2FA',
                    destructive: true,
                    placeholder: 'e.g. Lost phone, identity confirmed by video call',
                  },
                  (reason) => apiFetch(`/admin/customers/${op.id}/actions`, { method: 'POST', body: JSON.stringify({ action: 'reset_2fa', reason }) }),
                  'Two-factor reset'
                )
              }
            >
              <ShieldOff className="size-4" /> Reset two-factor…
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => navigate({ section: 'security', sub: 'sessions' })}>
            <LogOut className="size-4" /> Sessions…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => navigate({ section: 'customers', customerId: op.id, customerTab: 'audit' })}>
            <KeyRound className="size-4" /> Activity in Customer 360
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {suspended ? (
            <DropdownMenuItem
              onClick={() =>
                void act(
                  { title: `Restore ${op.email}?`, body: 'They can sign in again with their current role.', cta: 'Restore account', placeholder: 'e.g. Investigation closed' },
                  (reason) => apiFetch('/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: op.id, status: 'active', reason }) }),
                  'Account restored'
                )
              }
            >
              <RotateCcw className="size-4" /> Restore account…
            </DropdownMenuItem>
          ) : (
            !superAdmin && (
              <DropdownMenuItem
                onClick={() =>
                  void act(
                    {
                      title: `Suspend ${op.email}?`,
                      body: 'Sign-in is blocked at once and every session ends. Their role stays, so restoring brings them straight back.',
                      cta: 'Suspend',
                      destructive: true,
                      placeholder: 'e.g. Account under investigation',
                    },
                    (reason) => apiFetch('/admin/users', { method: 'PATCH', body: JSON.stringify({ userId: op.id, status: 'suspended', reason }) }),
                    'Operator suspended'
                  )
                }
              >
                <Ban className="size-4" /> Suspend…
              </DropdownMenuItem>
            )
          )}
          <DropdownMenuItem
            variant="destructive"
            onClick={() =>
              void act(
                {
                  title: `Remove operator access from ${op.email}?`,
                  body: 'Their role goes back to customer, every session ends and their API keys are deleted. The account itself stays.',
                  cta: 'Remove access',
                  destructive: true,
                  placeholder: 'e.g. Left the company',
                },
                (reason) => apiFetch('/admin/team/actions', { method: 'POST', body: JSON.stringify({ action: 'remove_access', userId: op.id, reason }) }),
                'Operator access removed'
              )
            }
          >
            <UserMinus className="size-4" /> Remove operator access…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {reasonDialog}
    </>
  )
}
