'use client'

/**
 * /operator-invite?token=… — joining the operator team, in three steps:
 *   1. check the invitation (who it is for, which role);
 *   2. set a name and password: the account is created and signed in, with
 *      no operator role yet;
 *   3. turn on two-factor (authenticator app): the server grants the role
 *      at that moment (POST /api/auth/2fa/verify → operatorRole), and the
 *      backup codes are shown once.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Loader2, ShieldCheck } from 'lucide-react'
import { apiFetch, useAuthStore, type User } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Logo } from '@/components/ui/logo'
import { roleLabel } from '@/lib/roles'

interface Preview {
  email: string
  role: string
  invitedBy: string | null
  expiresAt: string
}

type Step = 'loading' | 'invalid' | 'account' | 'twofactor' | 'done'

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

function Steps({ step }: { step: Step }) {
  const items = [
    { id: 'account', label: 'Password' },
    { id: 'twofactor', label: 'Two-factor' },
    { id: 'done', label: 'Ready' },
  ]
  const at = items.findIndex((i) => i.id === step)
  return (
    <ol className="mb-4 flex items-center gap-2 text-xs" aria-label="Setup steps">
      {items.map((i, n) => (
        <li key={i.id} className="flex items-center gap-2" aria-current={n === at ? 'step' : undefined}>
          <span
            className={`flex size-6 items-center justify-center rounded-full border text-[11px] font-medium ${
              n < at ? 'border-emerald-600 bg-emerald-600 text-white' : n === at ? 'border-foreground' : 'text-muted-foreground'
            }`}
          >
            {n < at ? <Check className="size-3.5" aria-hidden /> : n + 1}
          </span>
          <span className={n === at ? 'font-medium' : 'text-muted-foreground'}>{i.label}</span>
          {n < items.length - 1 && <span className="h-px w-6 bg-border" aria-hidden />}
        </li>
      ))}
    </ol>
  )
}

export function AcceptOperatorInvite({ token }: { token: string }) {
  const setAuth = useAuthStore((s) => s.setAuth)
  const loadUser = useAuthStore((s) => s.loadUser)
  const [step, setStep] = useState<Step>(token ? 'loading' : 'invalid')
  const [invite, setInvite] = useState<Preview | null>(null)
  const [problem, setProblem] = useState<string | null>(token ? null : 'This invitation link is incomplete. Open the link from the email again.')

  // Step 2
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Step 3
  const [setup, setSetup] = useState<{ secret: string; qrCode: string } | null>(null)
  const [code, setCode] = useState('')
  const [backupCodes, setBackupCodes] = useState<string[]>([])
  const [grantedRole, setGrantedRole] = useState<string | null>(null)

  useEffect(() => {
    if (!token) return
    let alive = true
    fetch(`/api/operator-invite?token=${encodeURIComponent(token)}`, { cache: 'no-store', credentials: 'same-origin' })
      .then(async (r) => {
        const d = await r.json().catch(() => ({}))
        if (!alive) return
        if (!r.ok) {
          setProblem(d.error || 'This invitation link is not valid.')
          setStep('invalid')
          return
        }
        setInvite(d.invitation)
        setStep('account')
      })
      .catch(() => {
        if (!alive) return
        setProblem('Could not reach the server. Check your connection and reload the page.')
        setStep('invalid')
      })
    return () => {
      alive = false
    }
  }, [token])

  const startTwoFactor = async () => {
    setFormError(null)
    try {
      setSetup(await apiFetch<{ secret: string; qrCode: string }>('/auth/2fa/setup', { method: 'POST' }))
    } catch (e) {
      setFormError(errText(e, 'Could not start two-factor setup'))
    }
  }

  const createAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    if (!name.trim()) return setFormError('Enter your name.')
    if (password.length < 8) return setFormError('Use at least 8 characters, with letters and numbers.')
    if (password !== confirm) return setFormError('The two passwords do not match.')
    setBusy(true)
    try {
      const r = await apiFetch<{ user: User }>('/operator-invite', { method: 'POST', body: JSON.stringify({ token, name: name.trim(), password }) })
      setAuth(r.user)
      setPassword('')
      setConfirm('')
      setStep('twofactor')
      await startTwoFactor()
    } catch (err) {
      setFormError(errText(err, 'Could not create your account'))
    } finally {
      setBusy(false)
    }
  }

  const verify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!setup) return
    setFormError(null)
    if (!/^\d{6}$/.test(code.trim())) return setFormError('Enter the 6-digit code from your authenticator app.')
    setBusy(true)
    try {
      const r = await apiFetch<{ backupCodes: string[]; operatorRole?: string }>('/auth/2fa/verify', {
        method: 'POST',
        body: JSON.stringify({ secret: setup.secret, token: code.trim() }),
      })
      setBackupCodes(r.backupCodes ?? [])
      setGrantedRole(r.operatorRole ?? null)
      setStep('done')
      void loadUser()
    } catch (err) {
      setFormError(errText(err, 'That code did not work'))
    } finally {
      setBusy(false)
    }
  }

  const role = roleLabel(invite?.role)

  return (
    <main className="flex min-h-dvh items-start justify-center bg-muted/30 px-4 py-10 sm:items-center">
      <div className="w-full max-w-md space-y-6">
        <Logo className="mx-auto h-8" />
        <Card>
          {step === 'loading' && (
            <CardContent className="flex items-center gap-2 py-10 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Checking your invitation…
            </CardContent>
          )}

          {step === 'invalid' && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-lg">
                  <AlertTriangle className="size-5 text-amber-600" aria-hidden /> Invitation unavailable
                </CardTitle>
                <CardDescription role="alert">{problem}</CardDescription>
              </CardHeader>
              <CardContent>
                <Button asChild variant="outline">
                  <a href="/">Go to sign in</a>
                </Button>
              </CardContent>
            </>
          )}

          {step === 'account' && invite && (
            <>
              <CardHeader>
                <Steps step={step} />
                <CardTitle className="text-lg">Join the operator team</CardTitle>
                <CardDescription>
                  {invite.invitedBy ? `${invite.invitedBy} invited ` : 'You are invited '}
                  <span className="font-medium text-foreground">{invite.email}</span> as <span className="font-medium text-foreground">{role}</span>. Set a password; next you turn on
                  two-factor, and the role is granted then.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form className="space-y-4" onSubmit={(e) => void createAccount(e)} noValidate>
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-email">Email</Label>
                    <Input id="oi-email" value={invite.email} readOnly disabled autoComplete="username" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-name">Your name</Label>
                    <Input id="oi-name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-password">Password</Label>
                    <Input id="oi-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required aria-describedby="oi-password-hint" />
                    <p id="oi-password-hint" className="text-xs text-muted-foreground">At least 8 characters, with letters and numbers. Not a common password.</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-confirm">Repeat password</Label>
                    <Input id="oi-confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
                  </div>
                  {formError && (
                    <p role="alert" className="text-sm text-destructive">
                      {formError}
                    </p>
                  )}
                  <Button type="submit" className="w-full" disabled={busy}>
                    {busy && <Loader2 className="size-4 animate-spin" />} Create account and continue
                  </Button>
                </form>
              </CardContent>
            </>
          )}

          {step === 'twofactor' && (
            <>
              <CardHeader>
                <Steps step={step} />
                <CardTitle className="text-lg">Turn on two-factor authentication</CardTitle>
                <CardDescription>
                  Operators must use an authenticator app. Scan the code, then enter the 6-digit number it shows. Your {role} role is granted as soon as this is done.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {!setup ? (
                  formError ? (
                    <div className="space-y-3">
                      <p role="alert" className="text-sm text-destructive">{formError}</p>
                      <Button variant="outline" onClick={() => void startTwoFactor()}>Try again</Button>
                    </div>
                  ) : (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                      <Loader2 className="size-4 animate-spin" aria-hidden /> Preparing your code…
                    </p>
                  )
                ) : (
                  <form className="space-y-4" onSubmit={(e) => void verify(e)} noValidate>
                    {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL QR code */}
                    <img src={setup.qrCode} alt="QR code to scan with your authenticator app" className="mx-auto size-48 rounded-md border bg-white p-2" />
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">Can’t scan? Enter this key in the app:</p>
                      <code className="block break-all rounded-md border bg-muted/40 px-2 py-1.5 text-center font-mono text-sm">{setup.secret}</code>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="oi-code">6-digit code</Label>
                      <Input
                        id="oi-code"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]*"
                        maxLength={6}
                        value={code}
                        onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                        className="text-center font-mono tracking-[0.4em]"
                      />
                    </div>
                    {formError && (
                      <p role="alert" className="text-sm text-destructive">
                        {formError}
                      </p>
                    )}
                    <Button type="submit" className="w-full" disabled={busy}>
                      {busy && <Loader2 className="size-4 animate-spin" />} Turn on two-factor
                    </Button>
                  </form>
                )}
                <p className="text-xs text-muted-foreground">
                  Stopping here is safe: your account exists without operator access. Sign in later and turn on two-factor under Settings → Security to finish.
                </p>
              </CardContent>
            </>
          )}

          {step === 'done' && (
            <>
              <CardHeader>
                <Steps step={step} />
                <CardTitle className="flex items-center gap-2 text-lg">
                  <ShieldCheck className="size-5 text-emerald-600" aria-hidden />
                  {grantedRole ? `You are now ${roleLabel(grantedRole)}` : 'Two-factor is on'}
                </CardTitle>
                <CardDescription>
                  {grantedRole
                    ? 'Save your backup codes, then open the operator console.'
                    : 'The invitation was withdrawn or already used, so no operator role was granted. Ask a super admin if this is unexpected.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {backupCodes.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-sm font-medium">Backup codes (shown once)</p>
                    <p className="text-xs text-muted-foreground">Each works once if you lose your phone. Keep them somewhere safe, away from this device.</p>
                    <ul className="grid grid-cols-2 gap-1.5 rounded-md border bg-muted/40 p-3 font-mono text-sm">
                      {backupCodes.map((c) => (
                        <li key={c}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <Button className="w-full" onClick={() => window.location.assign('/')}>
                  {grantedRole ? 'Open the operator console' : 'Continue'}
                </Button>
              </CardContent>
            </>
          )}
        </Card>
      </div>
    </main>
  )
}
