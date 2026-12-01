'use client'

/**
 * "Website email" card (Email area): outgoing mail for a WordPress / PHP
 * website, so its contact forms and password resets actually arrive.
 *
 *   GET  /api/hosting/[id]/mail                      status
 *   POST /api/hosting/[id]/mail  { action: 'enable' | 'disable' | 'rotate' | 'test' }
 *        enable { fromAddress?, fromName? } also saves the sender
 *
 * The website always sends FROM the customer's own domain (fromDomains). The
 * internal login the site authenticates with is never shown here. Without a
 * mail domain the card explains that email for the domain comes first: its
 * button opens the mailbox form on this same Email area when one of the
 * site's domains can have mailboxes there, else it links to Email Hosting.
 * It refreshes itself when the mailbox list changes (see mail-events.ts).
 *
 * A 404 (the endpoint is not deployed on this panel yet) is shown as a calm
 * "not available yet", not an error.
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { CheckCircle2, KeyRound, Loader2, Mail, MailCheck, Pencil, Power, Send, XCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useAppStore } from '@/store/app-store'
import { InlineError, formatDate, jsonHeaders, timeAgo } from './shared'
import { MAILBOXES_CHANGED, requestMailboxCreate, type MailboxesChangedDetail } from './mail-events'

interface MailStatus {
  supported?: boolean
  enabled: boolean
  fromAddress: string | null
  suggestedFromAddress?: string | null
  fromName?: string | null
  fromDomains?: string[]
  needsMailDomain?: boolean
  lastError?: string | null
  lastTest: { at: string; ok: boolean; message: string | null } | null
  appliesOn?: 'immediately' | 'redeploy' | null
}

type Action = 'enable' | 'disable' | 'rotate' | 'test'

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; status: MailStatus }
  | { kind: 'missing' }
  | { kind: 'error'; message: string }

const CONFIRM: Partial<Record<Action, { title: string; body: string; cta: string }>> = {
  disable: {
    title: 'Turn off website email?',
    body: 'Contact forms, order emails and password resets from this website stop being sent until you turn it on again.',
    cta: 'Turn off',
  },
  rotate: {
    title: 'Reset sending credentials?',
    body: 'The website gets new credentials for sending email and is updated with them. Anything else you set up with the old credentials stops working.',
    cta: 'Reset credentials',
  },
}

/** Same rules as the server (lib/site-mail-config validateFromAddress / cleanFromName). */
const LOCAL_PART_RE = /^[a-z0-9._+-]{1,64}$/
function localPartError(v: string): string | null {
  if (!v) return 'Enter the part before the @.'
  if (!LOCAL_PART_RE.test(v)) return 'Use only lowercase letters, digits and . _ + - (up to 64 characters).'
  if (!/^[a-z0-9]/.test(v) || !/[a-z0-9]$/.test(v) || v.includes('..')) return 'Start and end with a letter or digit.'
  return null
}
function fromNameError(v: string): string | null {
  if (v.trim().length > 100) return 'Use 100 characters or fewer.'
  if (/[\u0000-\u001f\u007f<>"]/.test(v)) return 'Remove < > " and line breaks.'
  return null
}

/** Pull a status out of a POST answer ({ status }) or a GET answer (the status itself). */
function readStatus(data: unknown): MailStatus | null {
  const d = data as { status?: unknown } | null
  const s = (d && typeof d.status === 'object' && d.status ? d.status : d) as Partial<MailStatus> | null
  if (!s || typeof s.enabled !== 'boolean') return null
  return {
    ...s,
    enabled: s.enabled,
    fromAddress: s.fromAddress ?? null,
    fromDomains: Array.isArray(s.fromDomains) ? s.fromDomains : [],
    lastTest: s.lastTest ?? null,
  }
}

export function SiteMailCard({ projectId }: { projectId: string }) {
  const url = `/api/hosting/${projectId}/mail`
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [busy, setBusy] = useState<Action | null>(null)
  const [confirm, setConfirm] = useState<Action | null>(null)
  // What the Email Accounts card on this page reported: the domains it can
  // create mailboxes on, and how many mailboxes exist.
  const [mailboxInfo, setMailboxInfo] = useState<{ domains: string[]; count: number } | null>(null)

  const load = useCallback(async (silent = false) => {
    if (!silent) setState({ kind: 'loading' })
    try {
      const res = await fetch(url, { headers: jsonHeaders(), cache: 'no-store' })
      if (res.status === 404) {
        setState({ kind: 'missing' })
        return
      }
      const data = await res.json().catch(() => null)
      const status = res.ok ? readStatus(data) : null
      if (!status) {
        setState({ kind: 'error', message: data?.error || `The server answered ${res.status}.` })
        return
      }
      setState({ kind: 'ready', status })
    } catch {
      setState({ kind: 'error', message: 'Network error. Check your connection and try again.' })
    }
  }, [url])

  useEffect(() => {
    load()
  }, [load])

  // Creating the first mailbox gives the owner a mail domain to send from, so
  // the card re-reads its status whenever the mailbox list changes.
  useEffect(() => {
    let lastCount: number | null = null
    const onChange = (e: Event) => {
      const d = (e as CustomEvent<MailboxesChangedDetail>).detail
      if (!d || d.projectId !== projectId) return
      setMailboxInfo({ domains: d.domains, count: d.count })
      if (lastCount !== null && lastCount !== d.count) void load(true)
      lastCount = d.count
    }
    window.addEventListener(MAILBOXES_CHANGED, onChange)
    return () => window.removeEventListener(MAILBOXES_CHANGED, onChange)
  }, [projectId, load])

  // "Set up email": open the mailbox form on this page when one of the site's
  // domains can have mailboxes here; otherwise Email Hosting is the way in.
  const canCreateMailboxHere = (mailboxInfo?.domains.length ?? 0) > 0
  const setDashboardTab = useAppStore((st) => st.setDashboardTab)
  const setUpEmail = useCallback(() => {
    if (canCreateMailboxHere) requestMailboxCreate(projectId)
    else setDashboardTab('email')
  }, [canCreateMailboxHere, projectId, setDashboardTab])

  /** POST one action. Returns null on success, else the error message (also toasted unless `quiet`). */
  const post = async (action: Action, extra: Record<string, unknown> = {}, quiet = false): Promise<string | null> => {
    setConfirm(null)
    setBusy(action)
    try {
      const res = await fetch(url, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ action, ...extra }) })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error(data?.error || `The server answered ${res.status}.`)
      const next = readStatus(data)
      if (next) setState({ kind: 'ready', status: next })
      else load()
      if (action === 'test') {
        const t = data?.test as { ok?: boolean; message?: string } | undefined
        if (t && t.ok === false) toast.error(t.message || 'The test email was not sent.')
        else toast.success(t?.message || 'Test email sent. Check your inbox.')
      } else {
        const apply = data?.apply as { ok?: boolean; message?: string } | undefined
        const done =
          action === 'enable' && Object.keys(extra).length
            ? 'Sender saved'
            : { enable: 'Website email turned on', disable: 'Website email turned off', rotate: 'Sending credentials reset' }[action]
        if (apply && apply.ok === false) toast.warning(`${done}, but the website was not updated yet`, { description: apply.message })
        else toast.success(done)
      }
      return null
    } catch (err) {
      const message = err instanceof Error ? err.message : 'That did not work. Try again.'
      if (!quiet) toast.error(message)
      return message
    } finally {
      setBusy(null)
    }
  }

  const request = (action: Action) => (CONFIRM[action] ? setConfirm(action) : void post(action))

  return (
    <section aria-labelledby="site-mail-heading" className="rounded-xl border bg-card">
      <div className="flex flex-col gap-1 border-b p-4 sm:p-5">
        <h3 id="site-mail-heading" className="flex items-center gap-2 text-base font-semibold">
          <MailCheck className="size-4 text-primary" aria-hidden />
          Website email
        </h3>
        <p className="text-sm text-muted-foreground">
          Lets your website send mail itself, from your own domain: contact forms, order confirmations and password resets.
        </p>
      </div>
      <div className="p-4 sm:p-5">
        {state.kind === 'loading' ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading website email">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : state.kind === 'missing' ? (
          <p role="status" className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
            Website email is not available on this panel yet. Your website keeps sending mail the way it does today.
          </p>
        ) : state.kind === 'error' ? (
          <InlineError title="Could not load website email" message={state.message} onRetry={() => load()} />
        ) : state.status.supported === false ? (
          <p role="status" className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
            Website email is available for WordPress and PHP websites. This website sends mail with its own settings.
          </p>
        ) : (
          <MailStatusView
            status={state.status}
            busy={busy}
            onAction={request}
            onSave={(extra) => post('enable', extra, true)}
            onSetUpEmail={setUpEmail}
            setUpHere={canCreateMailboxHere}
          />
        )}
      </div>

      <AlertDialog open={!!confirm} onOpenChange={(v) => !v && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm && CONFIRM[confirm]?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirm && CONFIRM[confirm]?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirm && post(confirm)}>{confirm && CONFIRM[confirm]?.cta}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

/** Calm notice shown when the owner hosts no mail domain with us. */
function NeedsMailDomain({ onSetUp, here }: { onSetUp: () => void; here: boolean }) {
  return (
    <div role="status" className="flex flex-col gap-3 rounded-lg border border-dashed bg-muted/30 p-4 text-sm sm:flex-row sm:items-center">
      <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <p className="min-w-0 flex-1 text-muted-foreground">
        {here
          ? 'To send email from your website, create a mailbox on your domain first (below). Your website then sends from an address on your own domain.'
          : 'To send email from your website, set up email for your domain first. Your website then sends from an address on your own domain.'}
      </p>
      <Button size="sm" variant="outline" className="shrink-0" onClick={onSetUp}>
        {here ? 'Create a mailbox' : 'Set up email'}
      </Button>
    </div>
  )
}

function MailStatusView({
  status,
  busy,
  onAction,
  onSave,
  onSetUpEmail,
  setUpHere,
}: {
  status: MailStatus
  busy: Action | null
  onAction: (a: Action) => void
  onSave: (extra: { fromAddress: string; fromName: string | null }) => Promise<string | null>
  onSetUpEmail: () => void
  setUpHere: boolean
}) {
  const [editing, setEditing] = useState(false)
  const spinner = (a: Action) => (busy === a ? <Loader2 className="animate-spin" aria-hidden /> : null)
  const needsDomain = !!status.needsMailDomain || !status.fromDomains?.length
  const sender = status.fromAddress ?? status.suggestedFromAddress ?? null

  if (!status.enabled) {
    return (
      <div className="grid gap-3">
        {needsDomain && <NeedsMailDomain onSetUp={onSetUpEmail} here={setUpHere} />}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <Badge variant="outline" className="mb-1.5">Off</Badge>
            {!needsDomain && (
              <p className="text-sm text-muted-foreground">
                Turn it on and your website sends as <span className="font-mono text-[13px] text-foreground">{sender}</span>
                {status.appliesOn === 'redeploy' ? ' from the next deploy.' : '.'} You can change the address afterwards.
              </p>
            )}
            {status.lastError && <p className="mt-1 text-xs text-red-700 dark:text-red-300">Last problem: {status.lastError}</p>}
          </div>
          <Button onClick={() => onAction('enable')} disabled={!!busy || needsDomain} className="shrink-0">
            {spinner('enable') ?? <Power aria-hidden />}
            Turn on
          </Button>
        </div>
      </div>
    )
  }

  const test = status.lastTest
  return (
    <div className="grid gap-4">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">Status</dt>
          <dd className="mt-0.5">
            <Badge className="bg-emerald-100 text-emerald-900 hover:bg-emerald-100 dark:bg-emerald-950 dark:text-emerald-200">On</Badge>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Last test</dt>
          <dd className="mt-0.5 flex items-center gap-1.5">
            {test ? (
              <>
                {test.ok ? (
                  <CheckCircle2 className="size-4 text-emerald-600" aria-hidden />
                ) : (
                  <XCircle className="size-4 text-red-600" aria-hidden />
                )}
                <span title={formatDate(test.at)}>
                  {test.ok ? 'Delivered' : 'Failed'} · {timeAgo(test.at)}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground">Not tested yet</span>
            )}
          </dd>
        </div>
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-xs text-muted-foreground">Sends as</dt>
          <dd className="mt-0.5">
            {needsDomain ? (
              <NeedsMailDomain onSetUp={onSetUpEmail} here={setUpHere} />
            ) : editing ? (
              <SenderForm
                status={status}
                busy={busy === 'enable'}
                onCancel={() => setEditing(false)}
                onSave={async (extra) => {
                  const err = await onSave(extra)
                  if (!err) setEditing(false)
                  return err
                }}
              />
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="min-w-0 truncate font-mono text-[13px]">
                  {status.fromName ? `${status.fromName} <${sender ?? '—'}>` : sender ?? '—'}
                </span>
                <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setEditing(true)} disabled={!!busy}>
                  <Pencil className="size-3.5" aria-hidden />
                  Edit
                  <span className="sr-only"> sender address</span>
                </Button>
                {!status.fromAddress && sender && (
                  <p className="basis-full text-xs text-muted-foreground">
                    Not in use yet.{' '}
                    <button
                      type="button"
                      className="font-medium text-foreground underline underline-offset-2 disabled:opacity-50"
                      disabled={!!busy}
                      onClick={() => onSave({ fromAddress: sender, fromName: status.fromName ?? null }).then((e) => e && toast.error(e))}
                    >
                      Use this address
                    </button>
                  </p>
                )}
              </div>
            )}
          </dd>
        </div>
      </dl>
      {status.lastError && <p className="text-xs text-red-700 dark:text-red-300">Last problem: {status.lastError}</p>}
      {test && !test.ok && test.message && <p className="text-xs text-red-700 dark:text-red-300">{test.message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onAction('test')} disabled={!!busy}>
          {spinner('test') ?? <Send aria-hidden />}
          Send a test email
        </Button>
        <Button size="sm" variant="outline" onClick={() => onAction('rotate')} disabled={!!busy}>
          {spinner('rotate') ?? <KeyRound aria-hidden />}
          Reset sending credentials
        </Button>
        <Button size="sm" variant="outline" className="text-red-700 hover:text-red-800 dark:text-red-300" onClick={() => onAction('disable')} disabled={!!busy}>
          {spinner('disable') ?? <Power aria-hidden />}
          Turn off
        </Button>
      </div>
    </div>
  )
}

function SenderForm({
  status,
  busy,
  onCancel,
  onSave,
}: {
  status: MailStatus
  busy: boolean
  onCancel: () => void
  onSave: (extra: { fromAddress: string; fromName: string | null }) => Promise<string | null>
}) {
  const ids = useId()
  const domains = status.fromDomains ?? []
  const current = status.fromAddress ?? status.suggestedFromAddress ?? ''
  const at = current.lastIndexOf('@')
  const [local, setLocal] = useState(at > 0 ? current.slice(0, at) : 'noreply')
  const [domain, setDomain] = useState(() => {
    const d = at > 0 ? current.slice(at + 1) : ''
    return domains.includes(d) ? d : domains[0] ?? ''
  })
  const [name, setName] = useState(status.fromName ?? '')
  const [touched, setTouched] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)

  const localErr = localPartError(local)
  const nameErr = fromNameError(name)
  const domainErr = domain ? null : 'Choose a domain.'

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    setServerError(null)
    if (localErr || nameErr || domainErr) return
    const err = await onSave({ fromAddress: `${local}@${domain}`, fromName: name.trim() || null })
    if (err) setServerError(err)
  }

  return (
    <form onSubmit={submit} noValidate className="mt-1 grid gap-3 rounded-lg border bg-muted/20 p-3">
      <div className="grid gap-1.5">
        <Label htmlFor={`${ids}-local`}>Address</Label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            id={`${ids}-local`}
            value={local}
            onChange={(e) => setLocal(e.target.value.trim().toLowerCase())}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            aria-invalid={touched && !!localErr}
            aria-describedby={touched && localErr ? `${ids}-local-err` : undefined}
            className="font-mono sm:max-w-[14rem]"
          />
          <span aria-hidden className="hidden text-muted-foreground sm:inline">@</span>
          <Select value={domain} onValueChange={setDomain}>
            <SelectTrigger aria-label="Domain" aria-invalid={touched && !!domainErr} className="font-mono sm:min-w-[12rem]">
              <SelectValue placeholder="Choose a domain" />
            </SelectTrigger>
            <SelectContent>
              {domains.map((d) => (
                <SelectItem key={d} value={d} className="font-mono">
                  {d}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {touched && (localErr || domainErr) && (
          <p id={`${ids}-local-err`} className="text-xs text-red-700 dark:text-red-300">
            {localErr || domainErr}
          </p>
        )}
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${ids}-name`}>
          Sender name <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id={`${ids}-name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Your website's name is used when empty"
          maxLength={120}
          aria-invalid={touched && !!nameErr}
          aria-describedby={touched && nameErr ? `${ids}-name-err` : undefined}
          className="sm:max-w-sm"
        />
        {touched && nameErr && (
          <p id={`${ids}-name-err`} className="text-xs text-red-700 dark:text-red-300">
            {nameErr}
          </p>
        )}
      </div>
      {serverError && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-300">
          {serverError}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          Save
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
