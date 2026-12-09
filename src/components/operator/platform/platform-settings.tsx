'use client'

/**
 * Settings → Platform. Super admins edit the platform identity and
 * maintenance mode (each save asks for a reason and is audited); admins see
 * the same values read-only. Below: values fixed by the environment, feature
 * flags and integration status (read-only, with how to change each).
 */
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/store/auth-store'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ErrorState, LoadingRows } from '../ui'
import { IdentityForm, MaintenanceForm } from './platform-forms'
import { EnvironmentCard, FlagsCard, IntegrationsCard } from './platform-status'
import type { PlatformResponse } from './types'

export function PlatformSettings() {
  const [data, setData] = useState<PlatformResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      setData(await apiFetch<PlatformResponse>('/admin/platform'))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load platform settings')
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  if (error) return <ErrorState message={error} onRetry={() => void load()} />
  if (!data) return <LoadingRows rows={8} label="Loading platform settings" />

  return (
    <div className="space-y-4">
      {!data.canEdit && (
        <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          Read-only: only a super admin can change platform settings.
        </p>
      )}
      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Maintenance mode</CardTitle>
            <CardDescription>A banner for every customer and, if you choose, a pause on new orders and sign-ups. Operators are never blocked.</CardDescription>
          </CardHeader>
          <CardContent>
            <MaintenanceForm key={data.maintenance.updatedAt ?? 'off'} value={data.maintenance} canEdit={data.canEdit} onSaved={load} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Platform identity</CardTitle>
            <CardDescription>Shown on invoice PDFs and in the maintenance banner. An empty field uses the value from the environment.</CardDescription>
          </CardHeader>
          <CardContent>
            <IdentityForm key={JSON.stringify(data.identity.saved)} saved={data.identity.saved} defaults={data.identity.defaults} canEdit={data.canEdit} onSaved={load} />
          </CardContent>
        </Card>
      </div>
      <IntegrationsCard items={data.integrations} />
      <div className="grid gap-4 xl:grid-cols-2">
        <FlagsCard flags={data.flags} />
        <EnvironmentCard items={data.environment} />
      </div>
    </div>
  )
}
