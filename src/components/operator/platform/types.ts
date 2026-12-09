/** GET /api/admin/platform (lib/platform-settings, lib/platform-status). */
export interface PlatformIdentity {
  brandName: string
  supportEmail: string
  billingEmail: string
  legalName: string
  legalAddress: string
  taxId: string
}

export interface MaintenanceState {
  enabled: boolean
  message: string
  blockOrders: boolean
  blockSignups: boolean
  updatedAt: string | null
}

export interface IntegrationStatus {
  key: string
  label: string
  state: 'configured' | 'not_configured' | 'unhealthy'
  detail: string
  howTo: string
}

export interface FeatureFlag {
  key: string
  label: string
  enabled: boolean
  detail: string
  howTo: string
}

export interface PlatformResponse {
  canEdit: boolean
  identity: { saved: PlatformIdentity; defaults: PlatformIdentity }
  environment: Array<{ key: string; label: string; value: string }>
  maintenance: MaintenanceState
  flags: FeatureFlag[]
  integrations: IntegrationStatus[]
}
