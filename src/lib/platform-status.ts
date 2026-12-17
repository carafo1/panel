/**
 * Settings → Platform, read-only half: feature flags already in the code and
 * the state of every integration. Each answer is configured / not configured
 * / unhealthy plus a plain detail and where to change it. Built only from
 * presence checks and status files the panel already keeps: no secret value,
 * key hint or credential is ever returned, and nothing calls a third party.
 */
import { adminTwoFactorRequired } from '@/lib/auth'
import { arabicEnabled } from '@/i18n/config'
import { isClaudeConfigured } from '@/lib/ai-claude'
import { isMailcowConfigured } from '@/lib/mailcow'
import { isDnsHostingConfigured } from '@/lib/dns-zones'
import { isVpsDemoMode } from '@/lib/vps/ssh'
import { cloudflareMode } from '@/lib/cloudflare'
import { dynadotApiKey } from '@/lib/dynadot'
import { getAllGatewayStatuses } from '@/lib/gateways'
import { getAllPaymentMethods } from '@/lib/payment-methods'
import { readOffsiteStatus } from '@/lib/offsite-status'
import { offsiteHealth } from '@/lib/offsite-backups'

export type IntegrationState = 'configured' | 'not_configured' | 'unhealthy'

export interface IntegrationStatus {
  key: string
  label: string
  state: IntegrationState
  detail: string
  /** Where an operator changes it. */
  howTo: string
}

export interface FeatureFlag {
  key: string
  label: string
  enabled: boolean
  detail: string
  howTo: string
}

const env = (name: string) => (process.env[name] || '').trim()

export async function featureFlags(): Promise<FeatureFlag[]> {
  const cdn = await cloudflareMode().catch(() => 'off' as const)
  return [
    {
      key: 'arabic',
      label: 'Arabic language',
      enabled: arabicEnabled(),
      detail: arabicEnabled() ? 'Visitors can switch the panel to Arabic.' : 'English only; the language switcher is hidden.',
      howTo: 'NEXT_PUBLIC_ENABLE_ARABIC=true in .env, then rebuild (a build-time value).',
    },
    {
      key: 'cdn',
      label: 'CDN for customer sites',
      enabled: cdn !== 'off',
      detail: cdn === 'live' ? 'Customers can put sites behind the CDN.' : cdn === 'demo' ? 'Simulated (development only).' : 'Not offered: no Cloudflare account is connected.',
      howTo: 'Connect Cloudflare under Domains → Registrar & DNS.',
    },
    {
      key: 'assistant',
      label: 'AI assistant',
      enabled: isClaudeConfigured(),
      detail: isClaudeConfigured() ? 'The in-panel assistant answers with the AI provider.' : 'The assistant is unavailable to customers.',
      howTo: 'ANTHROPIC_API_KEY in .env, then restart the panel.',
    },
    {
      key: 'admin_2fa',
      label: 'Two-factor required for operators',
      enabled: adminTwoFactorRequired(),
      detail: adminTwoFactorRequired() ? 'An admin without two-factor gets no admin powers.' : 'Operators work without two-factor (not for production).',
      howTo: 'On by default in production; REQUIRE_ADMIN_2FA=true|false in .env overrides it.',
    },
    {
      key: 'vps_demo',
      label: 'Simulated server operations',
      enabled: isVpsDemoMode(),
      detail: isVpsDemoMode() ? 'Deployments and backups are simulated: nothing runs on a server.' : 'Server work runs for real.',
      howTo: 'VPS_DEMO_MODE in .env (leave unset in production).',
    },
    {
      key: 'cron',
      label: 'Customer cron scheduler',
      enabled: env('DISABLE_CRON_SCHEDULER') !== '1',
      detail: env('DISABLE_CRON_SCHEDULER') === '1' ? 'Customer cron jobs do not run on this panel.' : 'Customer cron jobs run on the panel’s scheduler.',
      howTo: 'DISABLE_CRON_SCHEDULER=1 in .env turns it off.',
    },
  ]
}

const BACKUP_DIR = () => process.env.BACKUP_DIR || '/opt/apsamo/backups'

export async function integrationStatuses(): Promise<IntegrationStatus[]> {
  const out: IntegrationStatus[] = []

  // Outbound email: an HTTPS provider or SMTP.
  const provider = env('EMAIL_PROVIDER')
  const providerKey = !!(env('EMAIL_API_KEY') || env('RESEND_API_KEY'))
  const smtp = !!(env('SMTP_HOST') && env('SMTP_PORT') && env('SMTP_USER') && env('SMTP_PASS'))
  out.push({
    key: 'email',
    label: 'Outgoing email',
    state: (provider && providerKey) || smtp ? 'configured' : provider && !providerKey ? 'unhealthy' : 'not_configured',
    detail:
      provider && providerKey
        ? `Sent through the ${provider} API.`
        : smtp
          ? 'Sent over SMTP.'
          : provider
            ? `EMAIL_PROVIDER is ${provider} but no API key is set: mail is not delivered.`
            : 'No mail transport: invoices, resets and alerts are not delivered.',
    howTo: 'EMAIL_PROVIDER + EMAIL_API_KEY, or SMTP_HOST/PORT/USER/PASS in .env.',
  })

  out.push({
    key: 'mailcow',
    label: 'Mail server (Mailcow)',
    state: isMailcowConfigured() ? 'configured' : 'not_configured',
    detail: isMailcowConfigured() ? 'Customer mailboxes are created on the mail server.' : 'Email hosting cannot create mailboxes.',
    howTo: 'MAILCOW_API_URL and MAILCOW_API_KEY in .env; manage it under Email.',
  })

  out.push({
    key: 'powerdns',
    label: 'DNS hosting (PowerDNS)',
    state: isDnsHostingConfigured() ? 'configured' : 'not_configured',
    detail: isDnsHostingConfigured() ? 'Customer zones are served by our nameservers.' : 'Zones on our nameservers cannot be created.',
    howTo: 'PDNS_API_URL and PDNS_API_KEY in .env.',
  })

  out.push({
    key: 'registrar',
    label: 'Domain registrar (Dynadot)',
    state: dynadotApiKey() ? 'configured' : 'not_configured',
    detail: dynadotApiKey() ? 'Domains can be searched, registered and renewed.' : 'Domain search answers “couldn’t check” and nothing can be registered.',
    howTo: 'Domains → Registrar & DNS (saved encrypted), or DYNADOT_API_KEY in .env.',
  })

  const cdn = await cloudflareMode().catch(() => 'off' as const)
  out.push({
    key: 'cloudflare',
    label: 'Cloudflare',
    state: cdn === 'live' ? 'configured' : 'not_configured',
    detail: cdn === 'live' ? 'Connected.' : cdn === 'demo' ? 'Simulated (development only).' : 'Not connected.',
    howTo: 'Domains → Registrar & DNS.',
  })

  const methods = await getAllPaymentMethods().catch(() => [])
  for (const g of getAllGatewayStatuses().filter((g) => g.implemented)) {
    const enabled = !!methods.find((m) => m.method === g.id)?.active
    const state: IntegrationState = !g.configured ? 'not_configured' : enabled && !g.usable ? 'unhealthy' : 'configured'
    out.push({
      key: `gateway.${g.id}`,
      label: `Payments: ${g.label}`,
      state,
      detail: !g.configured
        ? `Missing ${g.missingEnv.length} setting(s).${enabled ? ' It is enabled for customers but cannot take payments.' : ''}`
        : `${g.mode === 'test' ? 'TEST credentials: no real money is taken.' : g.mode === 'live' ? 'Live credentials.' : 'Credentials present.'} ${enabled ? 'Offered to customers.' : 'Not offered to customers.'}`,
      howTo: 'Credentials in .env; offer or hide it under Billing → Payment methods.',
    })
  }

  out.push({
    key: 'ai',
    label: 'AI provider',
    state: isClaudeConfigured() ? 'configured' : 'not_configured',
    detail: isClaudeConfigured() ? 'The assistant uses the AI provider.' : 'No AI provider key.',
    howTo: 'ANTHROPIC_API_KEY in .env.',
  })

  const offsite = await readOffsiteStatus(BACKUP_DIR()).catch(() => ({ state: 'unknown', detail: 'Status could not be read.' }))
  out.push({
    key: 'offsite',
    label: 'Off-site backup',
    state: offsite.state === 'ok' ? 'configured' : offsite.state === 'unknown' ? 'not_configured' : 'unhealthy',
    detail: offsite.detail,
    howTo: 'Reported by the nightly server-config backup (/usr/local/sbin/apsamo-config-backup); details under Infrastructure → Backups.',
  })

  // Bunny Storage for every backup (presence checks + upload results in the DB; no network call, no secret).
  const bunny = await offsiteHealth().catch(() => null)
  out.push({
    key: 'bunny_storage',
    label: 'Backup storage (Bunny)',
    state: !bunny || !bunny.configured ? 'not_configured' : !bunny.ready || bunny.failedUploads > 0 || bunny.systemLate ? 'unhealthy' : 'configured',
    detail: !bunny
      ? 'Status could not be read.'
      : !bunny.configured
        ? 'Not configured: backups stay on this server only.'
        : !bunny.ready
          ? bunny.problem ?? 'Not ready.'
          : bunny.failedUploads > 0
            ? `${bunny.failedUploads} upload(s) failed; they are retried automatically. Details under Infrastructure → Backups.`
            : bunny.systemLate
              ? 'The newest system backup has not been uploaded.'
              : bunny.encryption === 'off'
                ? "Every backup is copied to Bunny Storage. Not encrypted (owner's choice): readable with the storage zone password."
                : 'Every backup is encrypted and copied to Bunny Storage.',
    howTo:
      'BUNNY_STORAGE_ZONE, BUNNY_STORAGE_KEY (zone password), BUNNY_STORAGE_HOST and BACKUP_ENCRYPTION_KEY in .env (or BACKUP_ENCRYPTION=off to store plain files, no key).',
  })

  return out
}
