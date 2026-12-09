'use client'

/** Read-only cards of Settings → Platform: integrations, feature flags, environment values. */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ToneBadge } from '../ui'
import type { FeatureFlag, IntegrationStatus } from './types'

const STATE = {
  configured: { label: 'Configured', tone: 'success' },
  not_configured: { label: 'Not configured', tone: 'neutral' },
  unhealthy: { label: 'Needs attention', tone: 'danger' },
} as const

export function IntegrationsCard({ items }: { items: IntegrationStatus[] }) {
  const attention = items.filter((i) => i.state === 'unhealthy').length
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Integrations</CardTitle>
        <CardDescription>
          {attention ? `${attention} need${attention === 1 ? 's' : ''} attention. ` : ''}Whether each service is set up. No key or secret is ever shown here.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="grid gap-x-6 sm:grid-cols-2">
          {items.map((i) => (
            <li key={i.key} className="border-t py-3">
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-medium">{i.label}</span>
                <ToneBadge tone={STATE[i.state].tone}>{STATE[i.state].label}</ToneBadge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{i.detail}</p>
              <p className="mt-1 text-xs">
                <span className="text-muted-foreground">Change: </span>
                {i.howTo}
              </p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

export function FlagsCard({ flags }: { flags: FeatureFlag[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Feature flags</CardTitle>
        <CardDescription>Set by the environment; shown here so you can see what customers get.</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {flags.map((f) => (
            <li key={f.key} className="py-3">
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-medium">{f.label}</span>
                <ToneBadge tone={f.enabled ? 'info' : 'neutral'}>{f.enabled ? 'On' : 'Off'}</ToneBadge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{f.detail}</p>
              <p className="mt-1 text-xs">
                <span className="text-muted-foreground">Change: </span>
                {f.howTo}
              </p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

export function EnvironmentCard({ items }: { items: Array<{ key: string; label: string; value: string }> }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Set by the environment</CardTitle>
        <CardDescription>These come from .env on the server and need a restart to change. They are not secrets.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="divide-y">
          {items.map((i) => (
            <div key={i.key} className="grid gap-1 py-2 sm:grid-cols-[10rem_1fr]">
              <dt className="text-xs text-muted-foreground">
                {i.label}
                <span className="block font-mono text-[11px]">{i.key}</span>
              </dt>
              <dd className="break-all text-sm">{i.value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  )
}
