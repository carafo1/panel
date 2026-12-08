'use client'

/** "Contact support" that actually goes somewhere: opens the Support tab. */
import { LifeBuoy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/store/app-store'

export function ContactSupportButton({
  label = 'Contact support',
  onBeforeOpen,
}: {
  label?: string
  /** e.g. close the dialog the button sits in. */
  onBeforeOpen?: () => void
}) {
  const { setDashboardTab } = useAppStore()
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="h-auto p-0 text-indigo-600"
      onClick={() => {
        onBeforeOpen?.()
        setDashboardTab('support')
      }}
    >
      <LifeBuoy className="me-1 size-3.5" aria-hidden="true" />
      {label}
    </Button>
  )
}
