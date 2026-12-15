'use client'

import { Info } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/store/app-store'
import { HIDDEN_SECTION_NOTE, type DeveloperSection } from '@/lib/developer-sections'

/**
 * Shown above a developer section that is not in the customer's menu but was
 * opened anyway (a deep link, an old bookmark). The section itself still
 * renders below, so nothing is a blank page and nothing is hidden for good.
 */
export function HiddenSectionNote({ section }: { section: DeveloperSection }) {
  const setDashboardTab = useAppStore((s) => s.setDashboardTab)
  const note = HIDDEN_SECTION_NOTE[section]
  return (
    <Alert role="note" className="mb-5" data-testid="hidden-section-note">
      <Info aria-hidden />
      <AlertTitle className="line-clamp-none">{note.title}</AlertTitle>
      <AlertDescription>
        <p>{note.body}</p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => setDashboardTab('hosting')}>
          Go to your websites
        </Button>
      </AlertDescription>
    </Alert>
  )
}
