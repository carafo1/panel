'use client'

/**
 * Website → WordPress → Automatic updates.
 *
 * Per-site opt-in for nightly WordPress updates (lib/wp-auto-update.ts):
 * core minor/security releases, all or chosen plugins, optionally themes.
 * Shows the pause after an update had to be undone, and the recent runs with
 * what changed (from → to). Backed by /api/hosting/[id]/wordpress/auto-updates.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, History, Loader2, PlayCircle, RotateCcw, ShieldCheck, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'

type PluginMode = 'all' | 'selected' | 'none'
interface Settings {
  enabled: boolean
  core: boolean
  plugins: PluginMode
  pluginList: string[]
  themes: boolean
}
interface Change {
  kind: 'core' | 'plugin' | 'theme'
  name: string
  title?: string
  from: string
  to: string
}
interface Run {
  id: string
  trigger: string
  status: string
  message: string | null
  changes: Change[]
  restored: boolean | null
  startedAt: string
  finishedAt: string | null
}
interface State {
  settings: Settings
  paused: { at: string; reason: string | null } | null
  running: boolean
  runs: Run[]
  schedule: { note: string }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error || `Request failed (${res.status})`)
  return data as T
}

const STATUS: Record<string, { label: string; className: string; Icon: typeof CheckCircle2 }> = {
  running: { label: 'Running', className: 'border-indigo-300 text-indigo-700 dark:text-indigo-300', Icon: Loader2 },
  updated: { label: 'Updated', className: 'border-emerald-300 text-emerald-700 dark:text-emerald-400', Icon: CheckCircle2 },
  no_updates: { label: 'Up to date', className: 'text-muted-foreground', Icon: CheckCircle2 },
  skipped: { label: 'Skipped', className: 'border-amber-300 text-amber-800 dark:text-amber-300', Icon: Clock },
  failed: { label: 'Failed', className: 'border-destructive/50 text-destructive', Icon: XCircle },
}

const same = (a: Settings, b: Settings) =>
  a.enabled === b.enabled &&
  a.core === b.core &&
  a.plugins === b.plugins &&
  a.themes === b.themes &&
  [...a.pluginList].sort().join(',') === [...b.pluginList].sort().join(',')

function changeText(c: Change): string {
  const what = c.kind === 'core' ? 'WordPress' : c.title || c.name
  return `${what} ${c.from} → ${c.to}`
}

export function WordPressAutoUpdates({
  projectId,
  plugins,
}: {
  projectId: string
  /** Installed plugins (from the WordPress overview), for "choose plugins". */
  plugins: Array<{ name: string; title: string }>
}) {
  const base = `/api/hosting/${projectId}/wordpress/auto-updates`
  const [state, setState] = useState<State | null>(null)
  const [draft, setDraft] = useState<Settings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [starting, setStarting] = useState(false)
  const [ask, confirmDialog] = useConfirmDialog()

  const load = useCallback(
    async (keepDraft = false) => {
      try {
        const s = await call<State>(base)
        setState(s)
        if (!keepDraft) setDraft(s.settings)
        setError(null)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not load automatic updates')
      }
    },
    [base]
  )
  useEffect(() => {
    void load()
  }, [load])

  // Poll while a run is going, so the result appears without a reload.
  const running = !!state?.running || !!state?.runs.some((r) => r.status === 'running')
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => void load(true), 5000)
    return () => clearInterval(t)
  }, [running, load])

  const dirty = useMemo(() => !!state && !!draft && !same(state.settings, draft), [state, draft])
  const choicesInvalid = !!draft && draft.plugins === 'selected' && draft.pluginList.length === 0

  const save = async (next: Settings, success?: string) => {
    setSaving(true)
    try {
      const s = await call<State & { message: string }>(base, { method: 'PUT', body: JSON.stringify(next) })
      setState(s)
      setDraft(s.settings)
      toast.success(success ?? s.message)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save')
    } finally {
      setSaving(false)
    }
  }

  const runNow = async () => {
    const ok = await ask({
      title: 'Update now?',
      body: 'A fresh backup is taken first. Then the selected updates are installed and the site is checked. If it does not answer normally, the backup is restored. This can take several minutes.',
      cta: 'Back up and update',
    })
    if (!ok) return
    setStarting(true)
    try {
      const s = await call<State & { message: string }>(base, { method: 'POST', body: JSON.stringify({ action: 'run_now' }) })
      setState(s)
      toast.success(s.message)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not start the updates')
    } finally {
      setStarting(false)
    }
  }

  return (
    <section id="wordpress-auto-updates" aria-labelledby="wp-auto-heading" className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 id="wp-auto-heading" className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck className="size-4" aria-hidden /> Automatic updates
            {state && (
              <Badge
                variant="outline"
                className={
                  state.paused
                    ? 'border-amber-300 text-amber-800 dark:text-amber-300'
                    : state.settings.enabled
                      ? 'border-emerald-300 text-emerald-700 dark:text-emerald-400'
                      : ''
                }
              >
                {state.paused ? 'Paused' : state.settings.enabled ? 'On' : 'Off'}
              </Badge>
            )}
          </h3>
          <p className="max-w-prose text-xs text-muted-foreground">
            {state?.schedule.note ?? 'Runs every night after the site’s backup.'} Major WordPress versions are never installed
            automatically. If the site does not answer normally afterwards, the backup from before the update is restored.
            WordPress’s own background updates are turned off, so nothing is updated without a backup.
          </p>
        </div>
        {state && (
          <Button
            size="sm"
            variant="outline"
            disabled={!state.settings.enabled || !!state.paused || running || starting || dirty}
            title={dirty ? 'Save your changes first' : undefined}
            onClick={() => void runNow()}
          >
            {running || starting ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <PlayCircle className="size-3.5" aria-hidden />}
            <span className="ms-1.5">{running ? 'Updating…' : 'Update now'}</span>
          </Button>
        )}
      </div>

      {error && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4" aria-hidden /> {error}
          </span>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      )}

      {!state || !draft ? (
        !error && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading automatic updates…
          </p>
        )
      ) : (
        <>
          {state.paused && (
            <div role="status" className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <span className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>
                  Paused since {new Date(state.paused.at).toLocaleDateString()}. {state.paused.reason}
                </span>
              </span>
              <Button size="sm" variant="outline" disabled={saving} onClick={() => void save({ ...state.settings, enabled: true }, 'Automatic updates are on again.')}>
                <RotateCcw className="me-1.5 size-3.5" aria-hidden /> Turn back on
              </Button>
            </div>
          )}

          <div className="flex items-start justify-between gap-3">
            <div>
              <Label htmlFor="wp-auto-enabled">Update automatically</Label>
              <p className="text-xs text-muted-foreground">Off by default. You get an email when something was updated or went wrong.</p>
            </div>
            <Switch id="wp-auto-enabled" checked={draft.enabled} disabled={saving} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} />
          </div>

          <fieldset disabled={!draft.enabled || saving} className="space-y-3 disabled:opacity-60">
            <legend className="sr-only">What to update</legend>
            <div className="flex items-start gap-2">
              <Checkbox id="wp-auto-core" checked={draft.core} onCheckedChange={(v) => setDraft({ ...draft, core: v === true })} />
              <div className="grid gap-0.5">
                <Label htmlFor="wp-auto-core">WordPress core — minor and security releases</Label>
                <p className="text-xs text-muted-foreground">For example 6.6.1 → 6.6.2. A new major version (6.7) is left for you to install.</p>
              </div>
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium" id="wp-auto-plugins-label">
                Plugins
              </p>
              <RadioGroup
                aria-labelledby="wp-auto-plugins-label"
                value={draft.plugins}
                onValueChange={(v) => setDraft({ ...draft, plugins: v as PluginMode })}
                className="gap-2"
              >
                {(
                  [
                    ['all', 'All plugins'],
                    ['selected', 'Only the plugins I choose'],
                    ['none', 'No plugins'],
                  ] as const
                ).map(([value, label]) => (
                  <div key={value} className="flex items-center gap-2">
                    <RadioGroupItem id={`wp-auto-plugins-${value}`} value={value} />
                    <Label htmlFor={`wp-auto-plugins-${value}`} className="font-normal">
                      {label}
                    </Label>
                  </div>
                ))}
              </RadioGroup>
              {draft.plugins === 'selected' && (
                <div className="ms-6 space-y-1.5" role="group" aria-label="Plugins to update automatically">
                  {plugins.length === 0 && <p className="text-xs text-muted-foreground">No plugins are installed.</p>}
                  {plugins.map((p) => {
                    const id = `wp-auto-plugin-${p.name}`
                    const checked = draft.pluginList.includes(p.name)
                    return (
                      <div key={p.name} className="flex items-center gap-2">
                        <Checkbox
                          id={id}
                          checked={checked}
                          onCheckedChange={(v) =>
                            setDraft({
                              ...draft,
                              pluginList: v === true ? [...draft.pluginList, p.name] : draft.pluginList.filter((n) => n !== p.name),
                            })
                          }
                        />
                        <Label htmlFor={id} className="font-normal">
                          {p.title || p.name}
                        </Label>
                      </div>
                    )
                  })}
                  {choicesInvalid && <p className="text-xs text-destructive">Choose at least one plugin.</p>}
                </div>
              )}
            </div>

            <div className="flex items-start gap-2">
              <Checkbox id="wp-auto-themes" checked={draft.themes} onCheckedChange={(v) => setDraft({ ...draft, themes: v === true })} />
              <div className="grid gap-0.5">
                <Label htmlFor="wp-auto-themes">Themes</Label>
                <p className="text-xs text-muted-foreground">Leave off if you edited your theme’s files directly: an update replaces them.</p>
              </div>
            </div>
          </fieldset>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!dirty || saving || choicesInvalid} onClick={() => void save(draft)}>
              {saving && <Loader2 className="me-1.5 size-3.5 animate-spin" aria-hidden />}
              Save
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(state.settings)}>
                Cancel
              </Button>
            )}
          </div>

          <div className="space-y-2 border-t pt-3">
            <h4 className="flex items-center gap-2 text-sm font-medium">
              <History className="size-4" aria-hidden /> Recent runs
            </h4>
            {state.runs.length === 0 ? (
              <p className="text-xs text-muted-foreground">No runs yet.</p>
            ) : (
              <ul className="divide-y rounded-md border" aria-label="Automatic update runs">
                {state.runs.map((r) => {
                  const st = STATUS[r.status] ?? STATUS.skipped
                  return (
                    <li key={r.id} className="space-y-1 p-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className={st.className}>
                          <st.Icon className={`me-1 size-3 ${r.status === 'running' ? 'animate-spin' : ''}`} aria-hidden />
                          {st.label}
                        </Badge>
                        {r.restored === true && (
                          <Badge variant="outline" className="border-amber-300 text-amber-800 dark:text-amber-300">
                            Backup restored
                          </Badge>
                        )}
                        <span className="text-xs text-muted-foreground">
                          {new Date(r.startedAt).toLocaleString()} · {r.trigger === 'manual' ? 'Started from the panel' : 'Nightly'}
                        </span>
                      </div>
                      {r.changes.length > 0 && (
                        <ul className="ms-1 list-inside list-disc text-xs">
                          {r.changes.map((c) => (
                            <li key={`${c.kind}:${c.name}`}>{changeText(c)}</li>
                          ))}
                        </ul>
                      )}
                      {r.message && <p className="text-xs text-muted-foreground">{r.message}</p>}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </>
      )}
      {confirmDialog}
    </section>
  )
}
