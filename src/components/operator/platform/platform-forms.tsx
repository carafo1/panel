'use client'

/**
 * The two editable parts of Settings → Platform. Each save asks for a reason
 * (reason dialog) and sends PATCH /api/admin/platform; the server validates
 * and audits. Read-only (disabled fields) for plain admins.
 */
import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { apiFetch } from '@/store/auth-store'
import { useReasonDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ToneBadge, fmtDateTime } from '../ui'
import type { MaintenanceState, PlatformIdentity } from './types'

const textareaClass =
  'w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-70'

function useSave(onSaved: () => Promise<void> | void) {
  const [askReason, dialog] = useReasonDialog()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (section: 'identity' | 'maintenance', values: unknown, title: string, body: string) => {
    setError(null)
    const reason = await askReason({ title, body, cta: 'Save', placeholder: 'e.g. Database upgrade tonight 22:00–23:00 UTC' })
    if (!reason) return
    setBusy(true)
    try {
      const r = await apiFetch<{ message?: string }>('/admin/platform', { method: 'PATCH', body: JSON.stringify({ section, values, reason }) })
      toast.success(r.message || 'Saved')
      await onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save')
    } finally {
      setBusy(false)
    }
  }
  return { save, busy, error, dialog }
}

export function MaintenanceForm({ value, canEdit, onSaved }: { value: MaintenanceState; canEdit: boolean; onSaved: () => Promise<void> | void }) {
  const [enabled, setEnabled] = useState(value.enabled)
  const [message, setMessage] = useState(value.message)
  const [blockOrders, setBlockOrders] = useState(value.blockOrders)
  const [blockSignups, setBlockSignups] = useState(value.blockSignups)
  const { save, busy, error, dialog } = useSave(onSaved)
  const dirty = enabled !== value.enabled || message !== value.message || blockOrders !== value.blockOrders || blockSignups !== value.blockSignups

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        void save(
          'maintenance',
          { enabled, message, blockOrders, blockSignups },
          enabled ? (value.enabled ? 'Update maintenance mode?' : 'Turn maintenance mode on?') : 'Turn maintenance mode off?',
          enabled
            ? `Every customer sees the banner${blockOrders || blockSignups ? ` and ${[blockOrders && 'new orders', blockSignups && 'new sign-ups'].filter(Boolean).join(' and ')} are refused with your message` : ''}. Operators are not affected.`
            : 'The banner disappears and orders and sign-ups work again.'
        )
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm">Currently</span>
        <ToneBadge tone={value.enabled ? 'warning' : 'success'}>{value.enabled ? 'On' : 'Off'}</ToneBadge>
        {value.updatedAt && <span className="text-xs text-muted-foreground">changed {fmtDateTime(value.updatedAt)}</span>}
      </div>
      <label className="flex cursor-pointer items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 size-4 accent-indigo-600" checked={enabled} disabled={!canEdit} onChange={(e) => setEnabled(e.target.checked)} />
        <span>
          <span className="font-medium">Maintenance mode</span>
          <span className="block text-xs text-muted-foreground">Shows the banner below to every signed-in customer.</span>
        </span>
      </label>
      <div className="space-y-1.5">
        <Label htmlFor="mm-message">Message for customers</Label>
        <textarea
          id="mm-message"
          rows={2}
          maxLength={300}
          className={textareaClass}
          disabled={!canEdit}
          placeholder="We are doing scheduled maintenance. Your websites and email keep running."
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{message.length}/300 · empty uses the default above.</p>
      </div>
      <fieldset className="space-y-2" disabled={!canEdit || !enabled}>
        <legend className="text-sm font-medium">While it is on</legend>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-indigo-600" checked={enabled && blockOrders} onChange={(e) => setBlockOrders(e.target.checked)} />
          Pause new orders (hosting, domains, transfers)
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-indigo-600" checked={enabled && blockSignups} onChange={(e) => setBlockSignups(e.target.checked)} />
          Pause new sign-ups
        </label>
        <p className="text-xs text-muted-foreground">Existing invoices can still be paid; sites, email and renewals keep running.</p>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {canEdit && (
        <Button type="submit" disabled={busy || !dirty}>
          {busy && <Loader2 className="size-4 animate-spin" />} Save maintenance settings
        </Button>
      )}
      {dialog}
    </form>
  )
}

const FIELDS: Array<{ key: keyof PlatformIdentity; label: string; type?: string; multiline?: boolean; max: number }> = [
  { key: 'brandName', label: 'Brand name', max: 80 },
  { key: 'supportEmail', label: 'Support email', type: 'email', max: 120 },
  { key: 'billingEmail', label: 'Billing email (on invoices)', type: 'email', max: 120 },
  { key: 'legalName', label: 'Legal company name (on invoices)', max: 120 },
  { key: 'legalAddress', label: 'Registered address (on invoices)', multiline: true, max: 300 },
  { key: 'taxId', label: 'Tax / VAT number (on invoices)', max: 60 },
]

export function IdentityForm({ saved, defaults, canEdit, onSaved }: { saved: PlatformIdentity; defaults: PlatformIdentity; canEdit: boolean; onSaved: () => Promise<void> | void }) {
  const [values, setValues] = useState<PlatformIdentity>(saved)
  const { save, busy, error, dialog } = useSave(onSaved)
  const dirty = FIELDS.some((f) => values[f.key] !== saved[f.key])
  const emailProblem = FIELDS.filter((f) => f.type === 'email').find((f) => values[f.key].trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values[f.key].trim()))

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        if (emailProblem) return
        void save('identity', values, 'Save the platform identity?', 'New invoice PDFs use these details from now on. Invoices already downloaded are not changed.')
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {FIELDS.map((f) => {
          const id = `pi-${f.key}`
          const invalid = emailProblem?.key === f.key
          const placeholder = defaults[f.key] ? `Default: ${defaults[f.key]}` : 'Not set'
          return (
            <div key={f.key} className={`space-y-1.5 ${f.multiline ? 'sm:col-span-2' : ''}`}>
              <Label htmlFor={id}>{f.label}</Label>
              {f.multiline ? (
                <textarea
                  id={id}
                  rows={3}
                  maxLength={f.max}
                  className={textareaClass}
                  disabled={!canEdit}
                  placeholder={placeholder}
                  value={values[f.key]}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                />
              ) : (
                <Input
                  id={id}
                  type={f.type ?? 'text'}
                  maxLength={f.max}
                  disabled={!canEdit}
                  placeholder={placeholder}
                  value={values[f.key]}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? `${id}-error` : undefined}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                />
              )}
              {invalid && (
                <p id={`${id}-error`} className="text-xs text-destructive">
                  Enter a valid email address, or leave it empty for the default.
                </p>
              )}
            </div>
          )
        })}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {canEdit && (
        <Button type="submit" disabled={busy || !dirty || !!emailProblem}>
          {busy && <Loader2 className="size-4 animate-spin" />} Save identity
        </Button>
      )}
      {dialog}
    </form>
  )
}
