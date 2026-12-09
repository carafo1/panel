'use client'

/**
 * Shown to someone who accepted an operator invitation but has not turned on
 * two-factor yet: the role is granted only after that (lib/operator-team).
 */
import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { apiFetch, useAuthStore } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { roleLabel } from '@/lib/roles'

export function OperatorSetupBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const userId = useAuthStore((s) => s.user?.id)
  const twoFactor = useAuthStore((s) => s.user?.twoFactorEnabled)
  const [pendingRole, setPendingRole] = useState<string | null>(null)

  useEffect(() => {
    if (!userId) return
    let alive = true
    apiFetch<{ pendingRole: string | null }>('/operator-invite/status')
      .then((d) => alive && setPendingRole(d.pendingRole))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [userId, twoFactor])

  if (!pendingRole) return null
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b bg-indigo-50 px-4 py-2 text-sm text-indigo-950 dark:bg-indigo-950/50 dark:text-indigo-100">
      <ShieldCheck className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-medium">Finish your operator setup.</span> Turn on two-factor authentication to receive the {roleLabel(pendingRole)} role.
      </p>
      <Button size="sm" variant="outline" onClick={onOpenSettings}>
        Turn on two-factor
      </Button>
    </div>
  )
}
