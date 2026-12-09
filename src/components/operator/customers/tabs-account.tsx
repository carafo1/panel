'use client'

/**
 * Customer 360 account tabs: overview, active sessions, audit trail and
 * internal notes.
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { Loader2, LogOut } from 'lucide-react'
import { apiFetch } from '@/store/auth-store'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { roleLabel } from '@/lib/roles'
import { EmptyState, FieldList, StatusBadge, ToneBadge, fmtDate, fmtDateTime, relTime } from '../ui'
import type { Customer360 } from './types'

type Props = { data: Customer360; reload: () => Promise<void> }

// ── Overview ─────────────────────────────────────────────────────────────

export function OverviewTab({ data, onOpenTab }: { data: Customer360; onOpenTab: (tab: string) => void }) {
  const c = data.customer
  const latestNote = data.notes[0]
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Profile</CardTitle>
        </CardHeader>
        <CardContent>
          <FieldList
            items={[
              ['Name', c.name],
              ['Email', c.email],
              ['Role', roleLabel(c.role)],
              ['Account status', <StatusBadge key="s" status={c.status} />],
              ['Email verified', c.emailVerified ? 'Yes' : 'No'],
              ['Two-factor authentication', c.twoFactorEnabled ? 'On' : 'Off'],
              ['Created', fmtDateTime(c.createdAt)],
              ['Last sign-in', c.lastSignInAt ? `${fmtDateTime(c.lastSignInAt)} (${relTime(c.lastSignInAt)})` : 'Never signed in'],
              ['Status changed', c.statusChangedAt ? fmtDateTime(c.statusChangedAt) : '—'],
              ['Tax', c.taxExempt ? 'Exempt' : c.taxCountry ? `Country ${c.taxCountry}` : 'Not set'],
              ['Customer ID', <span key="id" className="font-mono text-xs">{c.id}</span>],
            ]}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-sm">Latest note</CardTitle>
          <Button variant="ghost" size="sm" onClick={() => onOpenTab('notes')}>
            {data.notes.length ? `All ${data.notes.length}` : 'Add note'}
          </Button>
        </CardHeader>
        <CardContent>
          {latestNote ? (
            <div className="space-y-1 text-sm">
              <p className="whitespace-pre-wrap break-words">{latestNote.body}</p>
              <p className="text-xs text-muted-foreground">
                {latestNote.author?.email ?? 'Former operator'} · {fmtDateTime(latestNote.createdAt)}
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No internal notes yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ── Sessions ─────────────────────────────────────────────────────────────

function deviceOf(ua: string | null): string {
  if (!ua) return 'Unknown device'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
}

export function SessionsTab({ data, reload }: Props) {
  const [confirm, confirmDialog] = useConfirmDialog()
  const [busy, setBusy] = useState<string | null>(null)

  const revoke = async (id: string, label: string) => {
    if (!(await confirm({ title: `End this session?`, body: `${label} is signed out on its next request. Other devices stay signed in.`, cta: 'End session', destructive: true }))) return
    setBusy(id)
    try {
      const res = await apiFetch<{ message?: string }>(`/admin/customers/${data.customer.id}/actions`, {
        method: 'POST',
        body: JSON.stringify({ action: 'revoke_session', sessionId: id }),
      })
      toast.success(res.message || 'Session ended')
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not end the session')
    } finally {
      setBusy(null)
    }
  }

  if (!data.sessions.length) return <EmptyState title="No active sessions" body="The customer is not signed in anywhere." />

  return (
    <>
      <ul className="divide-y rounded-lg border text-sm">
        {data.sessions.map((s) => {
          const label = deviceOf(s.userAgent)
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2 font-medium">
                  {label}
                  {s.impersonatedBy && <ToneBadge tone="warning">Support access by {s.impersonatedBy}</ToneBadge>}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {s.ipAddress ?? 'IP unknown'} · signed in {fmtDateTime(s.createdAt)} · last seen {relTime(s.lastSeenAt)} · expires {fmtDate(s.expiresAt)}
                </span>
              </span>
              <Button size="sm" variant="outline" disabled={busy === s.id} onClick={() => void revoke(s.id, label)} aria-label={`End session: ${label}`}>
                {busy === s.id ? <Loader2 className="size-4 animate-spin" /> : <LogOut className="size-4" />} End
              </Button>
            </li>
          )
        })}
      </ul>
      {confirmDialog}
    </>
  )
}

// ── Audit ────────────────────────────────────────────────────────────────

export function AuditTab({ data }: { data: Customer360 }) {
  const [filter, setFilter] = useState<'all' | 'on' | 'by'>('all')
  const rows = data.audit.filter((a) => filter === 'all' || a.direction === filter)
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter audit events">
        {(
          [
            ['all', 'All'],
            ['on', 'Done to this account'],
            ['by', 'Done by the customer'],
          ] as const
        ).map(([id, label]) => (
          <Button key={id} size="sm" variant={filter === id ? 'default' : 'outline'} aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {label}
          </Button>
        ))}
      </div>
      {!rows.length ? (
        <EmptyState title="No audit events" />
      ) : (
        <ul className="divide-y rounded-lg border text-sm">
          {rows.map((a) => (
            <li key={`${a.direction}-${a.id}`} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs">{a.action}</span>
                {a.status !== 'success' && <ToneBadge tone="danger">{a.status}</ToneBadge>}
                <span className="ms-auto text-xs text-muted-foreground" title={fmtDateTime(a.at)}>
                  {relTime(a.at)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {a.direction === 'on' ? `by ${a.actor ?? 'system'}` : 'by the customer'} · {a.resource}
                {a.metadata && typeof a.metadata.reason === 'string' && a.metadata.reason ? ` · reason: ${a.metadata.reason}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── Notes ────────────────────────────────────────────────────────────────

const NOTE_MAX = 2000

export function NotesTab({ data, reload }: Props) {
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!body.trim()) {
      setError('Write the note first.')
      return
    }
    setError(null)
    setSaving(true)
    try {
      await apiFetch(`/admin/customers/${data.customer.id}/notes`, { method: 'POST', body: JSON.stringify({ body }) })
      setBody('')
      toast.success('Note added')
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the note')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <form onSubmit={submit} className="space-y-2 rounded-lg border bg-card p-4" noValidate>
        <Label htmlFor="c360-note">New internal note</Label>
        <Textarea
          id="c360-note"
          rows={5}
          maxLength={NOTE_MAX}
          placeholder="Only operators see notes. E.g. Prefers WhatsApp; pays by Salaam Bank at month end."
          value={body}
          onChange={(e) => setBody(e.target.value)}
          aria-invalid={!!error}
          aria-describedby="c360-note-help"
        />
        <p id="c360-note-help" className={error ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
          {error ?? `${body.length} / ${NOTE_MAX}. Notes cannot be edited; add a new one to correct.`}
        </p>
        <Button type="submit" disabled={saving} className="w-full">
          {saving && <Loader2 className="size-4 animate-spin" />} Add note
        </Button>
      </form>
      {!data.notes.length ? (
        <EmptyState title="No notes yet" body="Record context other operators should know: agreements, payment habits, warnings." />
      ) : (
        <ul className="space-y-2">
          {data.notes.map((n) => (
            <li key={n.id} className="rounded-lg border bg-card p-3 text-sm">
              <p className="whitespace-pre-wrap break-words">{n.body}</p>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {n.author?.email ?? 'Former operator'} · {fmtDateTime(n.createdAt)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
