'use client'

/**
 * Maintenance mode (Settings → Platform), from the public /api/platform/notice.
 * Customers see the operator's message and whether orders / sign-ups are
 * paused. In the operator console (`operator`) it is a reminder that the
 * banner is live, with a link to switch it off; operators are never blocked.
 */
import { useEffect, useState } from 'react'
import { Wrench } from 'lucide-react'

export interface MaintenanceNotice {
  message: string
  ordersPaused: boolean
  signupsPaused: boolean
  supportEmail: string
}

export function useMaintenanceNotice(): MaintenanceNotice | null {
  const [notice, setNotice] = useState<MaintenanceNotice | null>(null)
  useEffect(() => {
    let alive = true
    const load = () =>
      fetch('/api/platform/notice', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { maintenance?: MaintenanceNotice | null } | null) => alive && setNotice(d?.maintenance ?? null))
        .catch(() => {})
    void load()
    const t = setInterval(load, 2 * 60_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])
  return notice
}

export function MaintenanceBanner({ operator = false, onOpenSettings }: { operator?: boolean; onOpenSettings?: () => void }) {
  const notice = useMaintenanceNotice()
  if (!notice) return null
  const paused = [notice.ordersPaused && 'new orders', notice.signupsPaused && 'new sign-ups'].filter(Boolean).join(' and ')
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-sky-50 px-4 py-2 text-sm text-sky-950 dark:bg-sky-950/50 dark:text-sky-100">
      <Wrench className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{operator ? 'Maintenance mode is on. ' : 'Maintenance: '}</span>
        {operator ? `Customers see: “${notice.message}”` : notice.message}
        {paused && <span className="font-medium"> {paused.charAt(0).toUpperCase() + paused.slice(1)} are paused{operator ? ' for customers' : ''}.</span>}
        {!operator && notice.supportEmail && (
          <>
            {' '}Questions:{' '}
            <a className="font-medium underline underline-offset-2" href={`mailto:${notice.supportEmail}`}>
              {notice.supportEmail}
            </a>
          </>
        )}
      </p>
      {operator && onOpenSettings && (
        <button type="button" onClick={onOpenSettings} className="shrink-0 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Platform settings
        </button>
      )}
    </div>
  )
}
