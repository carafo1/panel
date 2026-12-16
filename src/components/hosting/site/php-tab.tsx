'use client'

/**
 * Advanced → PHP on the website page: PHP version and limits, password-
 * protected folders, and the PHP error log.
 *
 * Every rule is enforced by the API (lib/php-settings, lib/folder-protection,
 * lib/php-error-log); this page shows the same limits so the customer is told
 * before they press Save, and explains when a change takes effect: right away
 * (folder passwords on WordPress), on "Apply settings" (WordPress PHP
 * settings) or with the next deploy (coded PHP sites).
 */
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  FileWarning,
  FolderLock,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  Wand2,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'
import { cn } from '@/lib/utils'
import { postMaxMB, type PhpIniField, type PhpIniValues, type PhpLimits, type PhpSiteKind } from '@/lib/php-settings'
import {
  normalizeProtectedPath,
  validateProtectionPassword,
  validateProtectionUsername,
  type ProtectionSupport,
} from '@/lib/folder-protection'
import { lineSeverity, type PhpLogSource } from '@/lib/php-error-log'
import { EmptyState, InlineError, LoadingRows, jsonHeaders, timeAgo } from './shared'

// ── Types (API shapes) ─────────────────────────────────────────────────────

interface PhpSettingsView {
  kind: PhpSiteKind
  version: { current: string; previous: string | null; available: string[] }
  values: PhpIniValues
  defaults: PhpIniValues
  limits: PhpLimits
  postMaxMB: number
  ramMB: number
  pending: boolean
  updatedAt: string | null
  appliesWith: 'apply-settings' | 'redeploy'
}

interface ProtectedFolderUser {
  id: string
  username: string
  createdAt: string
}
interface ProtectedFolder {
  path: string
  label: string
  users: ProtectedFolderUser[]
  warning: string | null
}

interface PhpErrorLog {
  source: PhpLogSource
  lines: string[]
  matched: number
  lineLimit: number
  query: string | null
  fetchedAt: string
  note: string | null
}

export interface PhpTabProps {
  projectId: string
  /** "Apply settings" for WordPress, "Redeploy" for a coded site (lib/site-type siteWords). */
  applyLabel: string
  /** Starts the run that applies saved settings (the page's own deploy action). */
  onApply: () => void
  /** A run is starting or in progress. */
  applyBusy: boolean
  /** Changes when a run finishes, so "not applied yet" is re-read. */
  lastDeployedAt?: string | null
}

const FIELDS: Array<{ id: PhpIniField; label: string; unit: string; hint: string }> = [
  { id: 'uploadMaxMB', label: 'Largest upload', unit: 'MB', hint: 'upload_max_filesize. The request limit (post_max_size) follows it.' },
  { id: 'memoryLimitMB', label: 'Memory per request', unit: 'MB', hint: 'memory_limit. One page load may use this much, not the whole website.' },
  { id: 'maxExecutionTime', label: 'Time per request', unit: 'seconds', hint: 'max_execution_time. Long imports and backups may need more.' },
  { id: 'maxInputVars', label: 'Form fields per request', unit: 'fields', hint: 'max_input_vars. Large menus and page builders may need more.' },
]

async function readJson<T>(res: Response): Promise<T & { error?: string }> {
  return (await res.json().catch(() => ({}))) as T & { error?: string }
}

// ── The tab ────────────────────────────────────────────────────────────────

export function PhpTab(props: PhpTabProps) {
  return (
    <div className="space-y-6">
      <PhpSettingsCard {...props} />
      <ProtectedFoldersCard projectId={props.projectId} />
      <PhpErrorLogCard projectId={props.projectId} />
    </div>
  )
}

// ── 1. PHP settings ────────────────────────────────────────────────────────

type FormValues = { version: string } & Record<PhpIniField, string>

function toForm(v: PhpSettingsView): FormValues {
  return {
    version: v.version.current,
    uploadMaxMB: String(v.values.uploadMaxMB),
    memoryLimitMB: String(v.values.memoryLimitMB),
    maxExecutionTime: String(v.values.maxExecutionTime),
    maxInputVars: String(v.values.maxInputVars),
  }
}

/** Client-side check with the server's limits (the server checks again). */
function fieldError(f: PhpIniField, raw: string, limits: PhpLimits): string | null {
  if (!/^\d{1,7}$/.test(raw.trim())) return 'Enter a whole number.'
  const n = parseInt(raw, 10)
  const { min, max } = limits[f]
  if (n < min || n > max) return `Between ${min} and ${max} on this plan.`
  return null
}

function PhpSettingsCard({ projectId, applyLabel, onApply, applyBusy, lastDeployedAt }: PhpTabProps) {
  const [view, setView] = useState<PhpSettingsView | null>(null)
  const [form, setForm] = useState<FormValues | null>(null)
  const [canEdit, setCanEdit] = useState(true)
  const [canApply, setCanApply] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [serverErrors, setServerErrors] = useState<Partial<Record<PhpIniField | 'version', string>>>({})
  const [confirm, confirmDialog] = useConfirmDialog()
  const ids = useId()

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/php`, { headers: jsonHeaders() })
      const data = await readJson<{ settings: PhpSettingsView; canEdit: boolean; canApply: boolean }>(res)
      if (!res.ok || !data.settings) {
        setLoadError(data.error || `The server answered ${res.status}.`)
        return
      }
      setView(data.settings)
      setForm(toForm(data.settings))
      setCanEdit(data.canEdit !== false)
      setCanApply(!!data.canApply)
    } catch {
      setLoadError('Network error. Check your connection and try again.')
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load, lastDeployedAt])

  const errors = useMemo(() => {
    const out: Partial<Record<PhpIniField, string>> = {}
    if (!form || !view) return out
    for (const f of FIELDS) {
      const e = fieldError(f.id, form[f.id], view.limits)
      if (e) out[f.id] = e
    }
    return out
  }, [form, view])

  if (loadError) return <InlineError title="PHP settings could not be loaded" message={loadError} onRetry={load} />
  if (!view || !form) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">PHP settings</CardTitle>
        </CardHeader>
        <CardContent>
          <LoadingRows rows={4} />
        </CardContent>
      </Card>
    )
  }

  const wp = view.appliesWith === 'apply-settings'
  const dirty =
    form.version !== view.version.current || FIELDS.some((f) => form[f.id].trim() !== String(view.values[f.id]))
  const versionChanging = form.version !== view.version.current
  const hasErrors = Object.keys(errors).length > 0
  const uploadNow = /^\d+$/.test(form.uploadMaxMB) ? parseInt(form.uploadMaxMB, 10) : view.values.uploadMaxMB
  const atDefaults = FIELDS.every((f) => form[f.id].trim() === String(view.defaults[f.id]))
  const set = (patch: Partial<FormValues>) => {
    setForm((cur) => (cur ? { ...cur, ...patch } : cur))
    setServerErrors({})
  }

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!dirty || hasErrors || saving) return
    if (versionChanging) {
      const ok = await confirm({
        title: `Switch to PHP ${form.version}?`,
        body: `Plugins, themes and your own code must support PHP ${form.version}; ones that do not can stop the website with an error. Take a backup first (Backups tab). You can come back to PHP ${view.version.current} here at any time.`,
        cta: `Save PHP ${form.version}`,
      })
      if (!ok) return
    }
    setSaving(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/php`, {
        method: 'PUT',
        headers: jsonHeaders(),
        body: JSON.stringify({
          version: form.version,
          uploadMaxMB: Number(form.uploadMaxMB),
          memoryLimitMB: Number(form.memoryLimitMB),
          maxExecutionTime: Number(form.maxExecutionTime),
          maxInputVars: Number(form.maxInputVars),
        }),
      })
      const data = await readJson<{
        settings: PhpSettingsView
        message: string
        changed: boolean
        canApply: boolean
        errors?: Array<{ field: PhpIniField | 'version'; message: string }>
      }>(res)
      if (!res.ok) {
        const byField: Partial<Record<PhpIniField | 'version', string>> = {}
        for (const er of data.errors || []) if (er.field !== ('body' as string)) byField[er.field] = er.message
        setServerErrors(byField)
        toast.error(data.error || 'The PHP settings could not be saved.')
        return
      }
      setView(data.settings)
      setForm(toForm(data.settings))
      setCanApply(!!data.canApply)
      toast.success(data.changed ? 'PHP settings saved' : 'Nothing to save', { description: data.message })
    } catch {
      toast.error('Network error. The PHP settings were not saved.')
    } finally {
      setSaving(false)
    }
  }

  const apply = async () => {
    const ok = await confirm({
      title: wp ? 'Apply settings now?' : 'Redeploy now?',
      body: wp
        ? 'Your website restarts with the saved PHP settings and is unavailable for a few seconds. Files, content and the database are not changed.'
        : 'Your website is built and released again with the saved PHP settings. Visitors keep seeing the current version until it finishes.',
      cta: applyLabel,
    })
    if (ok) onApply()
  }

  return (
    <Card id="php-settings" className="scroll-mt-32">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-lg">
              <SlidersHorizontal className="size-5 text-indigo-600" aria-hidden />
              PHP settings
            </CardTitle>
            <CardDescription className="mt-1">
              Version and limits for this website. Limits follow your plan ({view.ramMB >= 1024 ? `${+(view.ramMB / 1024).toFixed(1)} GB` : `${view.ramMB} MB`} of memory).
            </CardDescription>
          </div>
          <Badge variant="outline" className="font-mono">
            PHP {view.version.current}
          </Badge>
        </div>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-6" aria-label="PHP settings">
          {view.pending && (
            <div
              role="status"
              className="flex flex-col gap-3 rounded-lg border border-amber-300/70 bg-amber-50 p-4 text-sm text-amber-950 sm:flex-row sm:items-center dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100"
            >
              <AlertTriangle className="size-4 shrink-0 text-amber-600" aria-hidden />
              <p className="flex-1">
                <span className="font-medium">Saved, not applied yet.</span>{' '}
                {wp
                  ? 'The website keeps its current PHP settings until you apply settings.'
                  : 'The website keeps its current PHP settings until its next deploy.'}
              </p>
              {canApply && (
                <Button type="button" size="sm" onClick={apply} disabled={applyBusy} className="shrink-0">
                  {applyBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <RotateCcw className="size-3.5" aria-hidden />}
                  {applyBusy ? 'Running…' : `${applyLabel} now`}
                </Button>
              )}
            </div>
          )}

          {/* Version */}
          <div className="grid gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] md:items-start">
            <div className="space-y-2">
              <Label htmlFor={`${ids}-version`}>PHP version</Label>
              <Select value={form.version} onValueChange={(v) => set({ version: v })} disabled={!canEdit}>
                <SelectTrigger id={`${ids}-version`} className="w-full" aria-describedby={`${ids}-version-hint`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([...view.version.available, view.version.current])].map((v) => (
                    <SelectItem key={v} value={v}>
                      PHP {v}
                      {v === view.version.current ? ' (running now)' : v === view.version.previous ? ' (previous)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {serverErrors.version && <p className="text-xs text-red-600 dark:text-red-400">{serverErrors.version}</p>}
            </div>
            <div id={`${ids}-version-hint`} className="space-y-2 text-sm text-muted-foreground md:pt-7">
              {versionChanging ? (
                <p className="flex gap-2 rounded-md border border-amber-300/70 bg-amber-50 p-3 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
                  <span>
                    Check that your plugins, theme and code support PHP {form.version}, and take a backup first. You can switch
                    back to PHP {view.version.current} here at any time.
                  </span>
                </p>
              ) : view.version.previous ? (
                <p className="flex flex-wrap items-center gap-2">
                  <span>Previous version: PHP {view.version.previous}.</span>
                  {canEdit && (
                    <Button
                      type="button"
                      variant="link"
                      className="h-auto p-0 text-sm"
                      onClick={() => set({ version: view.version.previous! })}
                    >
                      Switch back to PHP {view.version.previous}
                    </Button>
                  )}
                </p>
              ) : (
                <p>Newer versions are faster. Most WordPress plugins support all the versions offered here.</p>
              )}
            </div>
          </div>

          {/* Limits */}
          <div className="grid gap-x-6 gap-y-5 sm:grid-cols-2">
            {FIELDS.map((f) => {
              const err = errors[f.id] || serverErrors[f.id]
              const { min, max } = view.limits[f.id]
              const inputId = `${ids}-${f.id}`
              return (
                <div key={f.id} className="space-y-1.5">
                  <Label htmlFor={inputId}>{f.label}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id={inputId}
                      inputMode="numeric"
                      value={form[f.id]}
                      onChange={(e) => set({ [f.id]: e.target.value } as Partial<FormValues>)}
                      disabled={!canEdit}
                      aria-invalid={!!err}
                      aria-describedby={`${inputId}-hint`}
                      className="w-full max-w-[10rem] font-mono tabular-nums"
                    />
                    <span className="text-sm text-muted-foreground">{f.unit}</span>
                  </div>
                  <p id={`${inputId}-hint`} className={cn('text-xs', err ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground')}>
                    {err || `${f.hint} ${min}–${max} ${f.unit}.`}
                    {!err && f.id === 'uploadMaxMB' && ` Request limit: ${postMaxMB(uploadNow)} MB.`}
                  </p>
                </div>
              )
            })}
          </div>

          {canEdit ? (
            <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={atDefaults || saving}
                onClick={() =>
                  set({
                    uploadMaxMB: String(view.defaults.uploadMaxMB),
                    memoryLimitMB: String(view.defaults.memoryLimitMB),
                    maxExecutionTime: String(view.defaults.maxExecutionTime),
                    maxInputVars: String(view.defaults.maxInputVars),
                  })
                }
              >
                <RotateCcw className="size-3.5" aria-hidden />
                Use recommended limits
              </Button>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <p className="text-xs text-muted-foreground sm:text-end">
                  {wp ? 'Saved settings apply when you apply settings.' : 'Saved settings apply with the next deploy.'}
                </p>
                <Button type="submit" disabled={!dirty || hasErrors || saving}>
                  {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
                  Save PHP settings
                </Button>
              </div>
            </div>
          ) : (
            <p className="border-t pt-4 text-xs text-muted-foreground">Your team role can view these settings but not change them.</p>
          )}
        </form>
      </CardContent>
      {confirmDialog}
    </Card>
  )
}

// ── 2. Password-protected folders ──────────────────────────────────────────

function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = new Uint32Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')
}

function ProtectedFoldersCard({ projectId }: { projectId: string }) {
  const [folders, setFolders] = useState<ProtectedFolder[] | null>(null)
  const [support, setSupport] = useState<ProtectionSupport | null>(null)
  const [canEdit, setCanEdit] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [confirm, confirmDialog] = useConfirmDialog()

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/php/protected-folders`, { headers: jsonHeaders() })
      const data = await readJson<{ folders: ProtectedFolder[]; support: ProtectionSupport; canEdit: boolean }>(res)
      if (!res.ok) {
        setLoadError(data.error || `The server answered ${res.status}.`)
        return
      }
      setFolders(data.folders || [])
      setSupport(data.support)
      setCanEdit(!!data.canEdit)
    } catch {
      setLoadError('Network error. Check your connection and try again.')
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  // Sites where Apache does not read .htaccess (Laravel on Nginx) get no card.
  if (support && !support.supported) return null
  if (loadError) return <InlineError title="Protected folders could not be loaded" message={loadError} onRetry={load} />

  const remove = async (folder: ProtectedFolder, user: ProtectedFolderUser) => {
    const last = folder.users.length === 1
    const ok = await confirm({
      title: last ? `Remove the password from ${folder.label}?` : `Remove ${user.username}?`,
      body: last
        ? `Anyone will be able to open ${folder.label} again.`
        : `${user.username} will no longer be able to open ${folder.label}. The other users keep their access.`,
      cta: last ? 'Remove password' : 'Remove user',
      destructive: true,
    })
    if (!ok) return
    setRemoving(user.id)
    try {
      const res = await fetch(`/api/hosting/${projectId}/php/protected-folders/${user.id}`, {
        method: 'DELETE',
        headers: jsonHeaders(),
      })
      const data = await readJson<{ message: string }>(res)
      if (!res.ok) {
        toast.error(data.error || 'The protection could not be removed.')
        return
      }
      toast.success(last ? 'Password removed' : 'User removed', { description: data.message })
      await load()
    } catch {
      toast.error('Network error. Nothing was changed.')
    } finally {
      setRemoving(null)
    }
  }

  return (
    <Card id="protected-folders" className="scroll-mt-32">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-lg">
              <FolderLock className="size-5 text-indigo-600" aria-hidden />
              Password-protected folders
            </CardTitle>
            <CardDescription className="mt-1">
              Visitors must enter a username and password to open these folders.
              {support && !support.live && ' Changes take effect with the next deploy of this website.'}
            </CardDescription>
          </div>
          {canEdit && folders && (
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" aria-hidden />
              Protect a folder
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {!folders ? (
          <LoadingRows rows={2} />
        ) : folders.length === 0 ? (
          <EmptyState icon={<FolderLock />} title="No folders are password-protected">
            Protect a folder such as /private or wp-content/uploads/reports to keep it away from the public.
          </EmptyState>
        ) : (
          <ul className="divide-y rounded-lg border" aria-label="Protected folders">
            {folders.map((folder) => (
              <li key={folder.path} className="space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <FolderLock className="size-4 text-muted-foreground" aria-hidden />
                  <span className="font-mono text-sm font-medium break-all">{folder.path ? `/${folder.path}` : '/ (whole website)'}</span>
                  <Badge variant="secondary" className="text-[11px]">
                    {folder.users.length} {folder.users.length === 1 ? 'user' : 'users'}
                  </Badge>
                </div>
                {folder.warning && (
                  <p className="flex gap-2 text-xs text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    <span>{folder.warning}</span>
                  </p>
                )}
                <ul className="flex flex-wrap gap-2" aria-label={`Users of ${folder.label}`}>
                  {folder.users.map((u) => (
                    <li
                      key={u.id}
                      className="flex items-center gap-1 rounded-md border bg-muted/40 py-0.5 ps-2 pe-0.5 text-sm"
                      title={`Added ${timeAgo(u.createdAt)}`}
                    >
                      <KeyRound className="size-3 text-muted-foreground" aria-hidden />
                      <span className="font-mono">{u.username}</span>
                      {canEdit && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-red-600"
                          onClick={() => remove(folder, u)}
                          disabled={removing === u.id}
                          aria-label={`Remove ${u.username} from ${folder.label}`}
                        >
                          {removing === u.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      {addOpen && (
        <ProtectFolderDialog
          projectId={projectId}
          live={!!support?.live}
          onClose={() => setAddOpen(false)}
          onDone={async () => {
            setAddOpen(false)
            await load()
          }}
        />
      )}
      {confirmDialog}
    </Card>
  )
}

function ProtectFolderDialog({
  projectId,
  live,
  onClose,
  onDone,
}: {
  projectId: string
  live: boolean
  onClose: () => void
  onDone: () => void | Promise<void>
}) {
  const ids = useId()
  const [path, setPath] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [warning, setWarning] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const pathCheck = normalizeProtectedPath(path)
  const userCheck = validateProtectionUsername(username)
  const passCheck = validateProtectionPassword(password)
  const touched = { path: path !== '', username: username !== '', password: password !== '' }
  const ready = pathCheck.ok && userCheck.ok && passCheck.ok && (!warning || acknowledged)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/php/protected-folders`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ path, username, password, acknowledgeWarning: warning ? acknowledged : false }),
      })
      const data = await readJson<{ message: string; code?: string; warning?: string; updated?: boolean }>(res)
      if (res.status === 409 && data.code === 'CONFIRM_REQUIRED' && data.warning) {
        setWarning(data.warning)
        setAcknowledged(false)
        return
      }
      if (!res.ok) {
        setError(data.error || 'The folder could not be protected.')
        return
      }
      toast.success(data.updated ? 'Password changed' : 'Folder protected', { description: data.message })
      await onDone()
    } catch {
      setError('Network error. Nothing was changed.')
    } finally {
      setBusy(false)
    }
  }

  const hint = (id: string, ok: boolean, show: boolean, err: string | undefined, text: ReactNode) => (
    <p id={id} className={cn('text-xs', show && !ok ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground')}>
      {show && !ok ? err : text}
    </p>
  )

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Protect a folder</DialogTitle>
            <DialogDescription>
              The browser asks for this username and password before showing anything in the folder.
              {live ? ' It works right away.' : ' It takes effect with the next deploy.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <Label htmlFor={`${ids}-path`}>Folder</Label>
            <div className="flex items-center rounded-md border focus-within:ring-2 focus-within:ring-ring/50">
              <span className="ps-3 font-mono text-sm text-muted-foreground" aria-hidden>
                /
              </span>
              <Input
                id={`${ids}-path`}
                value={path}
                onChange={(e) => {
                  setPath(e.target.value)
                  setWarning(null)
                }}
                placeholder="private"
                autoComplete="off"
                spellCheck={false}
                className="border-0 font-mono shadow-none focus-visible:ring-0"
                aria-describedby={`${ids}-path-hint`}
                aria-invalid={touched.path && !pathCheck.ok}
              />
            </div>
            {hint(
              `${ids}-path-hint`,
              pathCheck.ok,
              touched.path,
              !pathCheck.ok ? pathCheck.error : undefined,
              'A folder that already exists in your website, e.g. private or wp-content/uploads/reports. Leave empty for the whole website.'
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${ids}-user`}>Username</Label>
            <Input
              id={`${ids}-user`}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={`${ids}-user-hint`}
              aria-invalid={touched.username && !userCheck.ok}
            />
            {hint(
              `${ids}-user-hint`,
              userCheck.ok,
              touched.username,
              !userCheck.ok ? userCheck.error : undefined,
              'Letters, numbers, dots, dashes and underscores. An existing user of this folder gets the new password.'
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${ids}-pass`}>Password</Label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input
                  id={`${ids}-pass`}
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  className="pe-10 font-mono"
                  aria-describedby={`${ids}-pass-hint`}
                  aria-invalid={touched.password && !passCheck.ok}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute end-0.5 top-1/2 size-8 -translate-y-1/2"
                  onClick={() => setShowPassword((s) => !s)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                </Button>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setPassword(generatePassword())
                  setShowPassword(true)
                }}
              >
                <Wand2 className="size-4" aria-hidden />
                Generate
              </Button>
            </div>
            {hint(
              `${ids}-pass-hint`,
              passCheck.ok,
              touched.password,
              !passCheck.ok ? passCheck.error : undefined,
              'At least 8 characters. Stored only as a secure hash: note it down now, it cannot be shown again.'
            )}
          </div>

          {warning && (
            <div
              role="alert"
              className="space-y-3 rounded-lg border border-amber-300/70 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100"
            >
              <p className="flex gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
                <span>{warning}</span>
              </p>
              <div className="flex items-center gap-2">
                <Checkbox id={`${ids}-ack`} checked={acknowledged} onCheckedChange={(v) => setAcknowledged(v === true)} />
                <Label htmlFor={`${ids}-ack`} className="font-normal">
                  I understand, protect it anyway
                </Label>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
              Protect folder
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ── 3. PHP error log ───────────────────────────────────────────────────────

const LINE_CHOICES = ['100', '200', '500', '1000', '2000']

const SOURCE_LABEL: Record<PhpLogSource, string> = {
  file: 'From the website’s PHP error log',
  container: 'From the website’s output since it last started',
  demo: 'Sample log (demo mode)',
  none: 'No log available',
}

function highlight(line: string, query: string | null): ReactNode {
  if (!query) return line
  const lower = line.toLowerCase()
  const q = query.toLowerCase()
  const parts: ReactNode[] = []
  let from = 0
  let i = lower.indexOf(q)
  while (i !== -1) {
    if (i > from) parts.push(line.slice(from, i))
    parts.push(
      <mark key={i} className="rounded-sm bg-amber-200 px-0.5 text-inherit dark:bg-amber-500/40">
        {line.slice(i, i + q.length)}
      </mark>
    )
    from = i + q.length
    i = lower.indexOf(q, from)
  }
  if (from < line.length) parts.push(line.slice(from))
  return parts
}

const SEVERITY_CLASS = {
  fatal: 'text-red-700 dark:text-red-300',
  warning: 'text-amber-800 dark:text-amber-300',
  notice: 'text-sky-800 dark:text-sky-300',
  other: 'text-foreground/80',
} as const

function PhpErrorLogCard({ projectId }: { projectId: string }) {
  const ids = useId()
  const [log, setLog] = useState<PhpErrorLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [lines, setLines] = useState('200')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = new URLSearchParams({ lines })
      if (query) qs.set('q', query)
      const res = await fetch(`/api/hosting/${projectId}/php/error-log?${qs}`, { headers: jsonHeaders() })
      const data = await readJson<PhpErrorLog>(res)
      if (!res.ok) {
        setError(data.error || `The server answered ${res.status}.`)
        return
      }
      setLog(data)
    } catch {
      setError('Network error. Check your connection and try again.')
    } finally {
      setLoading(false)
    }
  }, [projectId, lines, query])

  useEffect(() => {
    void load()
  }, [load])

  const downloadHref = `/api/hosting/${projectId}/php/error-log?download=1${query ? `&q=${encodeURIComponent(query)}` : ''}`

  return (
    <Card id="php-error-log" className="scroll-mt-32">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-lg">
              <FileWarning className="size-5 text-indigo-600" aria-hidden />
              PHP error log
            </CardTitle>
            <CardDescription className="mt-1">The latest errors and warnings PHP reported for this website.</CardDescription>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
              Refresh
            </Button>
            <Button variant="outline" size="sm" asChild>
              <a href={downloadHref} download>
                <Download className="size-3.5" aria-hidden />
                Download
              </a>
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          role="search"
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
          onSubmit={(e) => {
            e.preventDefault()
            setQuery(search.trim())
          }}
        >
          <Label htmlFor={`${ids}-q`} className="sr-only">
            Search the log
          </Label>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              id={`${ids}-q`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search, e.g. Fatal or a plugin name"
              className="ps-8"
              maxLength={200}
            />
          </div>
          <div className="flex gap-2">
            <Button type="submit" variant="secondary" size="sm" className="h-9">
              Search
            </Button>
            {query && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9"
                onClick={() => {
                  setSearch('')
                  setQuery('')
                }}
              >
                Clear
              </Button>
            )}
            <Label htmlFor={`${ids}-lines`} className="sr-only">
              Lines to show
            </Label>
            <Select value={lines} onValueChange={setLines}>
              <SelectTrigger id={`${ids}-lines`} className="h-9 w-[8.5rem]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LINE_CHOICES.map((n) => (
                  <SelectItem key={n} value={n}>
                    Last {n} lines
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </form>

        {error ? (
          <InlineError title="The PHP error log could not be read" message={error} onRetry={load} />
        ) : !log ? (
          <LoadingRows rows={3} />
        ) : log.lines.length === 0 ? (
          <EmptyState icon={<CheckCircle2 />} title={query ? `No lines contain “${query}”` : 'No PHP errors'}>
            {query ? 'Try another word, or clear the search.' : log.note}
          </EmptyState>
        ) : (
          <>
            <div
              role="log"
              aria-label="PHP error log lines"
              tabIndex={0}
              className="max-h-[28rem] overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed focus-visible:outline-2 focus-visible:outline-ring"
            >
              {log.lines.map((line, i) => (
                <div key={i} className={cn('whitespace-pre-wrap break-all', SEVERITY_CLASS[lineSeverity(line)])}>
                  {highlight(line, log.query)}
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {SOURCE_LABEL[log.source]} · {log.query ? `${log.matched} matching, ` : ''}showing {log.lines.length}
              {log.matched > log.lines.length ? ` of ${log.matched}` : ''} · read {timeAgo(log.fetchedAt)}
              {log.note && log.source !== 'demo' ? ` · ${log.note}` : ''}
            </p>
          </>
        )}
      </CardContent>
    </Card>
  )
}
