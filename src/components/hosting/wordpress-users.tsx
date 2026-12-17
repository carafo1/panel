'use client'

/**
 * Website → WordPress → Users. List, add, change the role of, set the
 * password of and remove WordPress users, and sign in to wp-admin as an
 * administrator with one click. Loaded on demand (its own call, not the
 * WordPress overview). Backed by /api/hosting/[id]/wordpress/users; every
 * rule (last administrator, content reassignment, roles, passwords) is
 * enforced there — the checks here only explain them early.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Loader2,
  RefreshCw,
  AlertTriangle,
  Users,
  UserPlus,
  MoreHorizontal,
  KeyRound,
  ShieldCheck,
  Trash2,
  LogIn,
  Copy,
  Search,
  Eye,
  EyeOff,
  ChevronLeft,
  ChevronRight,
  UserPen,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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

interface WpUser {
  id: number
  login: string
  displayName: string
  email: string
  roles: string[]
  registered: string
  superAdmin?: boolean
}
interface WpRole {
  role: string
  name: string
}
interface UserList {
  demo: boolean
  users: WpUser[]
  total: number
  page: number
  perPage: number
  pages: number
  roles: WpRole[]
  adminCount: number
  multisite?: boolean
  signInAvailable: boolean
}
interface ActionResult {
  message: string
  demo: boolean
  user?: { id: number; login: string }
  password?: string
  signInUrl?: string
}

const PASSWORD_MIN = 12
const ALL = '__all'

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

/** A rough guide only: the server enforces the minimum length and characters. */
export function passwordStrength(p: string): { label: string; tone: 'bad' | 'fair' | 'good' } {
  if (p.length < PASSWORD_MIN) return { label: `Too short — at least ${PASSWORD_MIN} characters`, tone: 'bad' }
  if (/['"\\]/.test(p)) return { label: 'Quotes and backslashes are not allowed', tone: 'bad' }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length
  if (p.length >= 20 && classes >= 3) return { label: 'Strong', tone: 'good' }
  if (p.length >= 16 || classes >= 3) return { label: 'Good', tone: 'good' }
  return { label: 'Fair — a longer password is safer', tone: 'fair' }
}

function formatDate(s: string): string {
  const d = new Date(s.replace(' ', 'T') + 'Z')
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

const isAdmin = (u: WpUser) => u.roles.includes('administrator')

/** Password choice used by the add-user and set-password dialogs. */
function PasswordChoice({
  idPrefix,
  mode,
  value,
  onMode,
  onValue,
}: {
  idPrefix: string
  mode: 'generate' | 'type'
  value: string
  onMode: (m: 'generate' | 'type') => void
  onValue: (v: string) => void
}) {
  const [show, setShow] = useState(false)
  const strength = passwordStrength(value)
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Password</legend>
      <RadioGroup value={mode} onValueChange={(v) => onMode(v as 'generate' | 'type')} className="gap-2">
        <div className="flex items-center gap-2">
          <RadioGroupItem value="generate" id={`${idPrefix}-gen`} />
          <Label htmlFor={`${idPrefix}-gen`} className="font-normal">
            Generate a strong password (shown once)
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem value="type" id={`${idPrefix}-type`} />
          <Label htmlFor={`${idPrefix}-type`} className="font-normal">
            Choose a password
          </Label>
        </div>
      </RadioGroup>
      {mode === 'type' && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Input
              id={`${idPrefix}-pw`}
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              aria-label="New password"
              aria-describedby={`${idPrefix}-pw-hint`}
              value={value}
              maxLength={128}
              onChange={(e) => onValue(e.target.value)}
              className="font-mono"
            />
            <Button type="button" variant="outline" size="icon" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>
              {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </Button>
          </div>
          <p
            id={`${idPrefix}-pw-hint`}
            className={
              strength.tone === 'bad'
                ? 'text-xs text-destructive'
                : strength.tone === 'fair'
                  ? 'text-xs text-amber-700 dark:text-amber-400'
                  : 'text-xs text-emerald-700 dark:text-emerald-400'
            }
          >
            {value ? strength.label : `At least ${PASSWORD_MIN} characters. No quotes or backslashes.`}
          </p>
        </div>
      )}
    </fieldset>
  )
}

const typedOk = (mode: 'generate' | 'type', pw: string) => mode === 'generate' || passwordStrength(pw).tone !== 'bad'

export function WordPressUsers({ projectId }: { projectId: string }) {
  const base = `/api/hosting/${projectId}/wordpress/users`
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<UserList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [role, setRole] = useState(ALL)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')

  const [adding, setAdding] = useState<{
    login: string
    email: string
    displayName: string
    role: string
    mode: 'generate' | 'type'
    password: string
    sendEmail: boolean
  } | null>(null)
  const [roleFor, setRoleFor] = useState<{ user: WpUser; role: string } | null>(null)
  const [pwFor, setPwFor] = useState<{ user: WpUser; mode: 'generate' | 'type'; password: string } | null>(null)
  const [editFor, setEditFor] = useState<{ user: WpUser; displayName: string; email: string } | null>(null)
  const [removing, setRemoving] = useState<{ user: WpUser; reassignTo: string; candidates: WpUser[] } | null>(null)
  const [shown, setShown] = useState<{ login: string; password: string } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = new URLSearchParams({ page: String(page) })
      if (role !== ALL) qs.set('role', role)
      if (search) qs.set('search', search)
      setData(await call<UserList>(`${base}?${qs}`))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the WordPress users')
    } finally {
      setLoading(false)
    }
  }, [base, page, role, search])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  // Search as you type, after a short pause.
  useEffect(() => {
    const t = setTimeout(() => {
      if (searchInput.trim() !== search) {
        setPage(1)
        setSearch(searchInput.trim())
      }
    }, 350)
    return () => clearTimeout(t)
  }, [searchInput, search])

  const roleName = useMemo(() => {
    const m = new Map((data?.roles || []).map((r) => [r.role, r.name]))
    return (r: string) => m.get(r) || r
  }, [data?.roles])

  const post = async (key: string, body: Record<string, unknown>): Promise<ActionResult | null> => {
    setBusy(key)
    try {
      return await call<ActionResult>(base, { method: 'POST', body: JSON.stringify(body) })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Action failed')
      return null
    } finally {
      setBusy(null)
    }
  }

  const done = async (r: ActionResult, login?: string) => {
    if (r.password) setShown({ login: login || r.user?.login || '', password: r.password })
    else toast.success(r.message)
    await load()
  }

  const signIn = async (u: WpUser) => {
    // Opened before the request so the browser does not block it as a popup;
    // closed again if the panel refuses.
    const win = data?.demo ? null : window.open('', '_blank')
    if (win) win.opener = null
    const r = await post(`signin:${u.id}`, { action: 'user_sign_in', userId: u.id })
    if (!r?.signInUrl) {
      win?.close()
      return
    }
    if (r.demo) {
      toast.success(`Demo server: a single-use sign-in link for ${u.login} was created but not opened.`)
    } else if (win) {
      win.location.href = r.signInUrl
    } else {
      toast.error('Your browser blocked the new tab. Allow pop-ups for this panel and try again.')
    }
  }

  const openRemove = async (u: WpUser) => {
    // Candidates: everyone on this page plus all administrators.
    let admins: WpUser[] = []
    try {
      admins = (await call<UserList>(`${base}?role=administrator&perPage=100`)).users
    } catch {
      /* the page's users still work */
    }
    const byId = new Map<number, WpUser>()
    for (const c of [...admins, ...(data?.users || [])]) if (c.id !== u.id) byId.set(c.id, c)
    const candidates = [...byId.values()]
    const first = candidates.find(isAdmin) || candidates[0]
    setRemoving({ user: u, reassignTo: first ? String(first.id) : '', candidates })
  }

  // Dialogs opened from a row menu give focus back to that row's menu button.
  const focusBack = useRef<string | null>(null)
  const fromRow = (u: WpUser, open: () => void) => {
    focusBack.current = `wp-user-actions-${u.id}`
    open()
  }
  const returnFocus = (e: Event) => {
    const el = focusBack.current ? document.getElementById(focusBack.current) : null
    focusBack.current = null
    if (el) {
      e.preventDefault()
      el.focus()
    }
  }

  const lastAdmin = (u: WpUser) => isAdmin(u) && (data?.adminCount ?? 0) <= 1

  if (!open) {
    return (
      <section className="space-y-2" aria-labelledby="wp-users-heading">
        <div className="flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 id="wp-users-heading" className="flex items-center gap-2 text-sm font-semibold">
              <Users className="size-4" /> Users
            </h3>
            <p className="text-xs text-muted-foreground">Add people, change roles and passwords, remove users or sign in to wp-admin.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            Manage users
          </Button>
        </div>
      </section>
    )
  }

  const users = data?.users || []

  return (
    <section className="space-y-3" aria-labelledby="wp-users-heading" aria-busy={loading}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="wp-users-heading" className="flex items-center gap-2 text-sm font-semibold">
          <Users className="size-4" /> Users{data ? ` (${data.total})` : ''}
        </h3>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" aria-label="Refresh users" disabled={loading || !!busy} onClick={() => void load()}>
            <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />
          </Button>
          <Button
            size="sm"
            disabled={!data || !!busy}
            onClick={() =>
              setAdding({
                login: '',
                email: '',
                displayName: '',
                role: data?.roles.some((r) => r.role === 'subscriber') ? 'subscriber' : data?.roles[0]?.role || '',
                mode: 'generate',
                password: '',
                sendEmail: false,
              })
            }
          >
            <UserPlus className="me-1.5 size-3.5" /> Add user
          </Button>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-[1fr_12rem]">
        <div className="relative">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            aria-label="Search users"
            placeholder="Search by username, name or email"
            className="ps-8"
            value={searchInput}
            maxLength={60}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>
        <Select
          value={role}
          onValueChange={(v) => {
            setPage(1)
            setRole(v)
          }}
        >
          <SelectTrigger aria-label="Filter by role" className="w-full">
            <SelectValue placeholder="All roles" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All roles</SelectItem>
            {(data?.roles || []).map((r) => (
              <SelectItem key={r.role} value={r.role}>
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {error ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" /> {error}
          </span>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : !data ? (
        <div className="flex items-center justify-center gap-2 rounded-md border py-8 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Reading users from WordPress…
        </div>
      ) : (
        <>
        {data.multisite && (
          <p className="rounded-md border border-indigo-200 bg-indigo-50/60 p-3 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200" data-testid="wp-multisite-note">
            This WordPress is a multisite network. These are the main site&rsquo;s users. Super admins and network
            accounts are managed in WordPress: My Sites → Network Admin → Users.
          </p>
        )}
        <ul className="divide-y rounded-md border" aria-label="WordPress users">
          {users.length === 0 && (
            <li className="p-3 text-sm text-muted-foreground">
              {search || role !== ALL ? 'No users match this search.' : 'This site has no users.'}
            </li>
          )}
          {users.map((u) => (
            <li key={u.id} className="flex items-start justify-between gap-2 p-3 sm:items-center">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{u.displayName || u.login}</span>
                  {u.superAdmin && (
                    <Badge variant="outline" className="border-amber-300 text-amber-800 dark:border-amber-800 dark:text-amber-300">
                      Super admin
                    </Badge>
                  )}
                  {u.roles.length === 0 && <Badge variant="outline">No role</Badge>}
                  {u.roles.map((r) => (
                    <Badge
                      key={r}
                      variant="outline"
                      className={r === 'administrator' ? 'border-indigo-300 text-indigo-700 dark:border-indigo-800 dark:text-indigo-300' : ''}
                    >
                      {roleName(r)}
                    </Badge>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere] sm:truncate">
                  <span className="font-mono">{u.login}</span> · {u.email}
                  {u.registered && <> · joined {formatDate(u.registered)}</>}
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {isAdmin(u) && data.signInAvailable && (
                  <Button size="sm" variant="outline" disabled={!!busy} aria-label={`Sign in to wp-admin as ${u.login}`} onClick={() => void signIn(u)}>
                    {busy === `signin:${u.id}` ? <Loader2 className="size-3.5 animate-spin" /> : <LogIn className="size-3.5" />}
                    <span className="ms-1.5 hidden sm:inline">Sign in</span>
                  </Button>
                )}
                {/* Not modal: a modal menu that opens a dialog leaves Radix's
                    pointer-events: none on <body> after the dialog closes. */}
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button id={`wp-user-actions-${u.id}`} size="sm" variant="ghost" aria-label={`Actions for ${u.login}`} disabled={!!busy}>
                      {busy?.endsWith(`:${u.id}`) && !busy.startsWith('signin') ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <MoreHorizontal className="size-4" />
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      disabled={u.superAdmin}
                      onSelect={() => fromRow(u, () => setRoleFor({ user: u, role: u.roles[0] || '' }))}
                    >
                      <ShieldCheck className="size-4" /> {u.superAdmin ? 'Super admin — change in Network Admin' : 'Change role'}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => fromRow(u, () => setEditFor({ user: u, displayName: u.displayName, email: u.email }))}>
                      <UserPen className="size-4" /> Edit name &amp; email
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => fromRow(u, () => setPwFor({ user: u, mode: 'generate', password: '' }))}>
                      <KeyRound className="size-4" /> Set password
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      disabled={lastAdmin(u) || u.superAdmin}
                      onSelect={() => fromRow(u, () => void openRemove(u))}
                    >
                      <Trash2 className="size-4" />{' '}
                      {u.superAdmin
                        ? 'Super admin — remove in Network Admin'
                        : lastAdmin(u)
                          ? 'Only administrator — cannot remove'
                          : data.multisite
                            ? 'Remove from this site'
                            : 'Remove user'}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </li>
          ))}
        </ul>
        </>
      )}

      {data && data.pages > 1 && (
        <nav className="flex items-center justify-between gap-2 text-sm" aria-label="Users pages">
          <span className="text-muted-foreground">
            Page {data.page} of {data.pages}
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>
              <ChevronLeft className="me-1 size-3.5" /> Previous
            </Button>
            <Button size="sm" variant="outline" disabled={loading || page >= data.pages} onClick={() => setPage(page + 1)}>
              Next <ChevronRight className="ms-1 size-3.5" />
            </Button>
          </div>
        </nav>
      )}

      {/* Add user */}
      <Dialog open={!!adding} onOpenChange={(o) => !o && setAdding(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add a WordPress user</DialogTitle>
            <DialogDescription>The user can sign in at wp-admin with the username or email and the password.</DialogDescription>
          </DialogHeader>
          {adding && (
            <form
              id="wp-add-user"
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault()
                const r = await post('add', {
                  action: 'user_create',
                  login: adding.login.trim(),
                  email: adding.email.trim(),
                  displayName: adding.displayName.trim() || undefined,
                  role: adding.role,
                  password: adding.mode === 'type' ? adding.password : undefined,
                  sendEmail: adding.sendEmail,
                })
                if (r) {
                  setAdding(null)
                  await done(r, adding.login.trim())
                }
              }}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="wp-new-login">Username</Label>
                  <Input id="wp-new-login" autoFocus autoComplete="off" maxLength={60} value={adding.login} onChange={(e) => setAdding({ ...adding, login: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wp-new-email">Email</Label>
                  <Input id="wp-new-email" type="email" autoComplete="off" maxLength={100} value={adding.email} onChange={(e) => setAdding({ ...adding, email: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wp-new-name">
                    Display name <span className="text-muted-foreground">(optional)</span>
                  </Label>
                  <Input id="wp-new-name" maxLength={100} value={adding.displayName} onChange={(e) => setAdding({ ...adding, displayName: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wp-new-role">Role</Label>
                  <Select value={adding.role} onValueChange={(v) => setAdding({ ...adding, role: v })}>
                    <SelectTrigger id="wp-new-role" className="w-full">
                      <SelectValue placeholder="Choose a role" />
                    </SelectTrigger>
                    <SelectContent>
                      {(data?.roles || []).map((r) => (
                        <SelectItem key={r.role} value={r.role}>
                          {r.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <PasswordChoice
                idPrefix="wp-new"
                mode={adding.mode}
                value={adding.password}
                onMode={(mode) => setAdding({ ...adding, mode })}
                onValue={(password) => setAdding({ ...adding, password })}
              />
              <div className="flex items-start justify-between gap-3 rounded-md border p-3">
                <div>
                  <Label htmlFor="wp-new-send">Email the user their sign-in details</Label>
                  <p className="text-xs text-muted-foreground">WordPress sends its “new account” email with a link to set a password.</p>
                </div>
                <Switch id="wp-new-send" checked={adding.sendEmail} onCheckedChange={(v) => setAdding({ ...adding, sendEmail: v })} />
              </div>
            </form>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="wp-add-user"
              disabled={!adding || !adding.login.trim() || !adding.email.trim() || !adding.role || !typedOk(adding.mode, adding.password) || !!busy}
            >
              {busy === 'add' && <Loader2 className="me-2 size-4 animate-spin" />}
              Add user
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Change role */}
      <Dialog open={!!roleFor} onOpenChange={(o) => !o && setRoleFor(null)}>
        <DialogContent onCloseAutoFocus={returnFocus}>
          <DialogHeader>
            <DialogTitle>Change role of {roleFor?.user.login}</DialogTitle>
            <DialogDescription>The new role replaces the user’s current role{(roleFor?.user.roles.length ?? 0) > 1 ? 's' : ''}.</DialogDescription>
          </DialogHeader>
          {roleFor && (
            <div className="space-y-2">
              <Label htmlFor="wp-role-select">Role</Label>
              <Select value={roleFor.role} onValueChange={(v) => setRoleFor({ ...roleFor, role: v })}>
                <SelectTrigger id="wp-role-select" className="w-full">
                  <SelectValue placeholder="Choose a role" />
                </SelectTrigger>
                <SelectContent>
                  {(data?.roles || []).map((r) => (
                    <SelectItem key={r.role} value={r.role}>
                      {r.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {lastAdmin(roleFor.user) && roleFor.role !== 'administrator' && (
                <p className="flex items-start gap-1.5 text-xs text-destructive" role="alert">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> This is the only administrator. Make another user an administrator first.
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRoleFor(null)}>
              Cancel
            </Button>
            <Button
              disabled={
                !roleFor ||
                !roleFor.role ||
                (roleFor.user.roles.length === 1 && roleFor.user.roles[0] === roleFor.role) ||
                (lastAdmin(roleFor.user) && roleFor.role !== 'administrator') ||
                !!busy
              }
              onClick={async () => {
                if (!roleFor) return
                const r = await post(`role:${roleFor.user.id}`, { action: 'user_set_role', userId: roleFor.user.id, role: roleFor.role })
                if (r) {
                  setRoleFor(null)
                  await done(r)
                }
              }}
            >
              {busy?.startsWith('role:') && <Loader2 className="me-2 size-4 animate-spin" />}
              Change role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit name & email */}
      <Dialog open={!!editFor} onOpenChange={(o) => !o && setEditFor(null)}>
        <DialogContent onCloseAutoFocus={returnFocus}>
          <DialogHeader>
            <DialogTitle>Edit {editFor?.user.login}</DialogTitle>
            <DialogDescription>
              The username “{editFor?.user.login}” cannot be changed in WordPress. To use a different username, add a new user and remove this one,
              giving their content to the new user. WordPress does not email the old address about this change.
            </DialogDescription>
          </DialogHeader>
          {editFor && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wp-edit-name">Display name</Label>
                <Input id="wp-edit-name" maxLength={100} value={editFor.displayName} onChange={(e) => setEditFor({ ...editFor, displayName: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wp-edit-email">Email address</Label>
                <Input id="wp-edit-email" type="email" autoComplete="off" maxLength={100} value={editFor.email} onChange={(e) => setEditFor({ ...editFor, email: e.target.value })} />
                <p className="text-xs text-muted-foreground">Password resets and WordPress notices for this user go here.</p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditFor(null)}>
              Cancel
            </Button>
            <Button
              disabled={
                !editFor ||
                !!busy ||
                !editFor.email.trim() ||
                (editFor.displayName.trim() === editFor.user.displayName && editFor.email.trim() === editFor.user.email)
              }
              onClick={async () => {
                if (!editFor) return
                const name = editFor.displayName.trim()
                const email = editFor.email.trim()
                const r = await post(`edit:${editFor.user.id}`, {
                  action: 'user_update',
                  userId: editFor.user.id,
                  displayName: name && name !== editFor.user.displayName ? name : undefined,
                  email: email !== editFor.user.email ? email : undefined,
                })
                if (r) {
                  const login = editFor.user.login
                  setEditFor(null)
                  await done(r, login)
                }
              }}
            >
              {busy?.startsWith('edit:') && <Loader2 className="me-2 size-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Set password */}
      <Dialog open={!!pwFor} onOpenChange={(o) => !o && setPwFor(null)}>
        <DialogContent onCloseAutoFocus={returnFocus}>
          <DialogHeader>
            <DialogTitle>Set a new password for {pwFor?.user.login}</DialogTitle>
            <DialogDescription>The old password stops working immediately. WordPress does not email the user about this change.</DialogDescription>
          </DialogHeader>
          {pwFor && (
            <PasswordChoice
              idPrefix="wp-setpw"
              mode={pwFor.mode}
              value={pwFor.password}
              onMode={(mode) => setPwFor({ ...pwFor, mode })}
              onValue={(password) => setPwFor({ ...pwFor, password })}
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPwFor(null)}>
              Cancel
            </Button>
            <Button
              disabled={!pwFor || !typedOk(pwFor.mode, pwFor.password) || !!busy}
              onClick={async () => {
                if (!pwFor) return
                const r = await post(`pw:${pwFor.user.id}`, {
                  action: 'user_set_password',
                  userId: pwFor.user.id,
                  password: pwFor.mode === 'type' ? pwFor.password : undefined,
                })
                if (r) {
                  const login = pwFor.user.login
                  setPwFor(null)
                  await done(r, login)
                }
              }}
            >
              {busy?.startsWith('pw:') && <Loader2 className="me-2 size-4 animate-spin" />}
              Set password
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove */}
      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent onCloseAutoFocus={returnFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.user.displayName || removing?.user.login}?</AlertDialogTitle>
            <AlertDialogDescription>
              “{removing?.user.login}” ({removing?.user.email}) can no longer sign in. Their posts, pages and media are kept and given to the user you
              choose below. This cannot be undone without a backup.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removing && (
            <div className="space-y-1.5">
              <Label htmlFor="wp-reassign">Give their content to</Label>
              {removing.candidates.length === 0 ? (
                <p className="text-sm text-destructive">There is no other user to receive the content. Add one first.</p>
              ) : (
                <Select value={removing.reassignTo} onValueChange={(v) => setRemoving({ ...removing, reassignTo: v })}>
                  <SelectTrigger id="wp-reassign" className="w-full">
                    <SelectValue placeholder="Choose a user" />
                  </SelectTrigger>
                  <SelectContent>
                    {removing.candidates.map((c) => (
                      <SelectItem key={c.id} value={String(c.id)}>
                        {c.login}
                        {c.displayName && c.displayName !== c.login ? ` (${c.displayName})` : ''} — {c.roles.map(roleName).join(', ') || 'no role'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600/40"
              disabled={!removing?.reassignTo || !!busy}
              onClick={async (e) => {
                e.preventDefault()
                if (!removing) return
                const r = await post(`del:${removing.user.id}`, {
                  action: 'user_delete',
                  userId: removing.user.id,
                  reassignTo: Number(removing.reassignTo),
                })
                if (r) {
                  setRemoving(null)
                  if (users.length === 1 && page > 1) setPage(page - 1)
                  await done(r)
                }
              }}
            >
              {busy?.startsWith('del:') && <Loader2 className="me-2 size-4 animate-spin" />}
              Remove user
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Generated password, shown once */}
      <Dialog open={!!shown} onOpenChange={(o) => !o && setShown(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Password for {shown?.login}</DialogTitle>
            <DialogDescription>Copy it now — it is not shown again.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input readOnly value={shown?.password || ''} className="font-mono" aria-label="Generated password" onFocus={(e) => e.target.select()} />
            <Button
              variant="outline"
              size="icon"
              aria-label="Copy password"
              onClick={() => {
                void navigator.clipboard
                  .writeText(shown?.password || '')
                  .then(() => toast.success('Copied'))
                  .catch(() => toast.error('Could not copy — select the password and copy it yourself.'))
              }}
            >
              <Copy className="size-4" />
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => setShown(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
