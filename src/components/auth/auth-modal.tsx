'use client'

/**
 * The sign-in screen: sign in, two-factor step, sign up, forgot password and
 * reset password. Rendered full-page by home-client whenever the visitor is
 * signed out and asks to sign in (or always, on the panel host).
 *
 * Errors are shown inline in the card (role="alert", the offending fields get
 * aria-invalid) and server errors are also sent to the toast, as before.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, AtSign, CheckCircle2, KeyRound, Lock, Mail, Shield, User } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslations } from 'next-intl'
import { ApiRequestError, useAuthStore } from '@/store/auth-store'
import type { AuthMode } from '@/store/app-store'
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp'
import { AuthLayout } from './auth-layout'
import { passwordProblem } from '@/lib/password-policy'
import {
  AuthAlert,
  AuthField,
  AuthLink,
  AuthNotice,
  AuthPasswordField,
  AuthSecondary,
  AuthSubmit,
} from './auth-fields'

interface AuthModalProps {
  mode: AuthMode
  onModeChange: (mode: AuthMode) => void
  /** Called after a successful sign-in, and by "Back to home" when dismissible. */
  onClose: () => void
  /** Token from a password-reset email link; pre-fills (and hides) the token field. */
  initialResetToken?: string
  /**
   * Whether the visitor can leave the sign-in screen (there is a landing page
   * behind it). False on the panel host, where signing in is required.
   */
  dismissible?: boolean
}

type FieldName =
  | 'loginEmail'
  | 'loginPassword'
  | 'twoFactorCode'
  | 'backupCode'
  | 'registerName'
  | 'registerEmail'
  | 'registerPassword'
  | 'registerConfirmPassword'
  | 'forgotEmail'
  | 'resetToken'
  | 'resetPassword'
  | 'resetConfirmPassword'

/** An error belongs to the view it was raised in, so switching views hides it. */
interface FormError {
  mode: AuthMode
  backup?: boolean
  message: string
  fields: FieldName[]
}

const SLOT = 'size-11 text-lg border-(--auth-input-bd) bg-(--auth-input) text-(--auth-text) dark:bg-(--auth-input)'

export function AuthModal({ mode, onModeChange, onClose, initialResetToken, dismissible = false }: AuthModalProps) {
  const { login, register, completeTwoFactorLogin, loginWithBackupCode } = useAuthStore()
  const t = useTranslations('auth')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<FormError | null>(null)

  const [loginEmail, setLoginEmail] = useState('')
  const [loginPassword, setLoginPassword] = useState('')

  // ── 2FA state ─────────────────────────────────────────────────────────
  // When login() returns requiresTwoFactor we transition into the
  // 'two-factor' mode (local UI mode, not the global app-store one) and
  // prompt for the 6-digit code. `tempToken` is the short-lived JWT
  // returned by /api/auth/login.
  const [twoFactorTempToken, setTwoFactorTempToken] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [twoFactorEmail, setTwoFactorEmail] = useState('')
  const [backupCode, setBackupCode] = useState('')
  const [showBackupInput, setShowBackupInput] = useState(false)

  const [registerName, setRegisterName] = useState('')
  const [registerEmail, setRegisterEmail] = useState('')
  const [registerPassword, setRegisterPassword] = useState('')
  const [registerConfirmPassword, setRegisterConfirmPassword] = useState('')
  const [registerSuccess, setRegisterSuccess] = useState(false)

  const [forgotEmail, setForgotEmail] = useState('')
  const [forgotSuccess, setForgotSuccess] = useState(false)

  const [resetToken, setResetToken] = useState(initialResetToken ?? '')
  const tokenFromLink = !!initialResetToken && resetToken === initialResetToken
  // The screen can already be open (panel host) when the link's token arrives.
  // (Adjusted during render rather than in an effect, as React recommends.)
  const [seenResetToken, setSeenResetToken] = useState(initialResetToken)
  if (initialResetToken !== seenResetToken) {
    setSeenResetToken(initialResetToken)
    if (initialResetToken) setResetToken(initialResetToken)
  }
  const [resetPassword, setResetPassword] = useState('')
  const [resetConfirmPassword, setResetConfirmPassword] = useState('')

  // ── Focus ──────────────────────────────────────────────────────────────
  // First paint: put the cursor in the email field on devices with a mouse
  // (on phones that would pop the keyboard over the page). After a view
  // change: move focus to the new title so screen readers announce it.
  const titleRef = useRef<HTMLHeadingElement>(null)
  const loginEmailRef = useRef<HTMLInputElement>(null)
  const lastView = useRef<string | null>(null)
  const viewKey = `${mode}:${showBackupInput}:${registerSuccess}`
  useEffect(() => {
    const previous = lastView.current
    lastView.current = viewKey
    if (previous === viewKey) return // effect re-run (Strict Mode), same view
    if (previous === null) {
      if (mode === 'login' && window.matchMedia?.('(pointer: fine)').matches) loginEmailRef.current?.focus()
      return
    }
    // The two-factor views focus their own code input.
    if (mode !== 'two-factor') titleRef.current?.focus()
  }, [viewKey, mode])

  const shownError = error && error.mode === mode && (mode !== 'two-factor' || !!error.backup === showBackupInput) ? error : null
  const invalid = (f: FieldName) => !!shownError?.fields.includes(f)

  /** Show a validation problem next to the form and focus the first bad field. */
  const fail = (message: string, fields: FieldName[] = [], backup?: boolean) => {
    setError({ mode, backup, message, fields })
    const first = fields[0]
    if (first) {
      const id = FIELD_IDS[first]
      requestAnimationFrame(() => document.getElementById(id)?.focus())
    }
  }
  /** A refusal from the server: inline, plus the toast the app uses everywhere. */
  const failFromServer = (err: unknown, fallback: string, fields: FieldName[] = [], backup?: boolean) => {
    const message = err instanceof Error && err.message ? err.message : fallback
    setError({ mode, backup, message, fields })
    toast.error(message)
  }
  const go = (next: AuthMode) => {
    setError(null)
    onModeChange(next)
  }

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!loginEmail || !loginPassword) {
      const missing: FieldName[] = []
      if (!loginEmail) missing.push('loginEmail')
      if (!loginPassword) missing.push('loginPassword')
      fail(!loginEmail && !loginPassword ? t('fillAll') : !loginEmail ? t('enterEmail') : t('enterPassword'), missing)
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      const result = await login(loginEmail.trim(), loginPassword)
      if (result.requiresTwoFactor) {
        // Stash the temp token + email so the second-factor form can use
        // them, and flip the screen into 2FA mode.
        setTwoFactorTempToken(result.tempToken)
        setTwoFactorEmail(loginEmail)
        setTwoFactorCode('')
        setBackupCode('')
        setShowBackupInput(false)
        go('two-factor')
        return
      }
      toast.success(t('welcome'))
      onClose()
    } catch (err) {
      // Only a refused email/password marks the fields; a rate limit or an
      // outage is not the visitor's typing.
      const wrongDetails = err instanceof ApiRequestError && err.status === 401
      failFromServer(err, t('loginFailed'), wrongDetails ? ['loginEmail', 'loginPassword'] : [])
      // The inputs were disabled while waiting, which dropped focus; put the
      // cursor back in the password field for the next attempt.
      requestAnimationFrame(() => document.getElementById('login-password')?.focus())
    } finally {
      setIsLoading(false)
    }
  }

  const handleTwoFactorVerify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (twoFactorCode.length !== 6) {
      fail(t('tfaNeedCode'), ['twoFactorCode'], false)
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      await completeTwoFactorLogin(twoFactorTempToken, twoFactorCode)
      toast.success(t('welcome'))
      onClose()
    } catch (err) {
      failFromServer(err, t('tfaFailed'), ['twoFactorCode'], false)
    } finally {
      setIsLoading(false)
    }
  }

  const handleBackupCodeVerify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!backupCode.trim()) {
      fail(t('backupNeed'), ['backupCode'], true)
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      // The tempToken proves the password step; the backup code replaces
      // only the 6-digit code.
      await loginWithBackupCode(twoFactorTempToken, backupCode.trim())
      toast.success(t('welcome'))
      onClose()
    } catch (err) {
      failFromServer(err, t('backupFailed'), ['backupCode'], true)
    } finally {
      setIsLoading(false)
    }
  }

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!registerName || !registerEmail || !registerPassword || !registerConfirmPassword) {
      const missing = (
        [
          ['registerName', registerName],
          ['registerEmail', registerEmail],
          ['registerPassword', registerPassword],
          ['registerConfirmPassword', registerConfirmPassword],
        ] as const
      )
        .filter(([, v]) => !v)
        .map(([k]) => k)
      fail(t('fillAll'), missing)
      return
    }
    if (registerPassword !== registerConfirmPassword) {
      fail(t('mismatch'), ['registerConfirmPassword'])
      return
    }
    // Same rule as the server (lib/password-policy, shared).
    const registerProblem = passwordProblem(registerPassword)
    if (registerProblem) {
      fail(registerPassword.length < 8 ? t('tooShort') : registerProblem, ['registerPassword'])
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      await register(registerName.trim(), registerEmail.trim(), registerPassword)
      // Registration requires email verification - do NOT auto-login.
      // Show a 'check your email' success state instead.
      setRegisterSuccess(true)
      toast.success(t('created'))
    } catch (err) {
      failFromServer(err, t('registerFailed'))
    } finally {
      setIsLoading(false)
    }
  }

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!forgotEmail) {
      fail(t('enterEmail'), ['forgotEmail'])
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: forgotEmail }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || t('forgotFailed'))
      }
      // Security: the API never returns the reset token. Always show the
      // generic 'check your email' message.
      setForgotSuccess(true)
      toast.success(data.message || t('forgotSent'))
    } catch (err) {
      failFromServer(err, t('forgotFailed'))
    } finally {
      setIsLoading(false)
    }
  }

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!resetToken || !resetPassword || !resetConfirmPassword) {
      const missing = (
        [
          ['resetToken', resetToken],
          ['resetPassword', resetPassword],
          ['resetConfirmPassword', resetConfirmPassword],
        ] as const
      )
        .filter(([, v]) => !v)
        .map(([k]) => k)
      fail(t('fillAll'), missing)
      return
    }
    if (resetPassword !== resetConfirmPassword) {
      fail(t('mismatch'), ['resetConfirmPassword'])
      return
    }
    const resetProblem = passwordProblem(resetPassword)
    if (resetProblem) {
      fail(resetPassword.length < 8 ? t('tooShort') : resetProblem, ['resetPassword'])
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: resetToken, newPassword: resetPassword }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || t('resetFailed'))
      }
      toast.success(t('resetDone'))
      // Reset form state and switch back to login
      setResetToken('')
      setResetPassword('')
      setResetConfirmPassword('')
      setForgotEmail('')
      setForgotSuccess(false)
      go('login')
    } catch (err) {
      failFromServer(err, t('resetFailed'))
    } finally {
      setIsLoading(false)
    }
  }

  // Switching language reloads the page. Keep the visitor on this screen:
  // #login / #register reopen it (home-client), and a reset link's token is
  // handed back the way it arrived (home-client strips it again at once).
  const keepViewForReload = () => {
    const { pathname, search } = window.location
    if (mode === 'reset-password' && tokenFromLink) {
      const params = new URLSearchParams(search)
      params.set('reset_token', resetToken)
      history.replaceState(null, '', `${pathname}?${params.toString()}`)
      return
    }
    history.replaceState(null, '', `${pathname}${search}#${mode === 'register' ? 'register' : 'login'}`)
  }

  const title =
    mode === 'login'
      ? t('titleLogin')
      : mode === 'register'
        ? t('titleRegister')
        : mode === 'forgot-password'
          ? t('titleForgot')
          : mode === 'two-factor'
            ? t('titleTwoFactor')
            : t('titleReset')
  const subtitle =
    mode === 'login'
      ? t('subLogin')
      : mode === 'register'
        ? t('subRegister')
        : mode === 'forgot-password'
          ? t('subForgot')
          : mode === 'two-factor'
            ? t('subTwoFactor')
            : tokenFromLink
              ? t('subResetLink')
              : t('subResetToken')

  const bold = (chunks: React.ReactNode) => <span className="font-semibold [overflow-wrap:anywhere] text-(--auth-text)">{chunks}</span>

  return (
    <AuthLayout beforeLanguageReload={keepViewForReload} onBack={dismissible ? onClose : undefined}>
      <h2
        ref={titleRef}
        tabIndex={-1}
        className="mb-1.5 text-2xl leading-tight font-extrabold tracking-[-0.015em] text-(--auth-text) focus:outline-none min-[481px]:text-[28px]"
      >
        {title}
      </h2>
      <p className="mb-[22px] text-[15px] leading-normal text-(--auth-text-2) min-[481px]:mb-[26px]">{subtitle}</p>

      {mode === 'login' && (
        <form onSubmit={handleLogin} noValidate className="flex flex-col">
          <AuthAlert message={shownError?.message ?? null} />
          <AuthField
            ref={loginEmailRef}
            id="login-email"
            label={t('email')}
            icon={AtSign}
            type="email"
            inputMode="email"
            placeholder="you@example.com"
            value={loginEmail}
            onChange={(e) => setLoginEmail(e.target.value)}
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            className="[unicode-bidi:plaintext]"
            invalid={invalid('loginEmail')}
            disabled={isLoading}
          />
          <AuthPasswordField
            id="login-password"
            label={t('password')}
            icon={Lock}
            placeholder={t('passwordPlaceholder')}
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            autoComplete="current-password"
            invalid={invalid('loginPassword')}
            disabled={isLoading}
          />
          <div className="-mt-2 mb-3 flex justify-end">
            <AuthLink
              onClick={() => {
                setForgotSuccess(false)
                go('forgot-password')
              }}
              disabled={isLoading}
            >
              {t('forgot')}
            </AuthLink>
          </div>
          <AuthSubmit busy={isLoading} busyLabel={t('signingIn')} disabled={isLoading}>
            {t('signIn')}
          </AuthSubmit>
          <p className="mt-4 text-center text-sm text-(--auth-text-2)">
            {t('noAccount')}{' '}
            <AuthLink onClick={() => go('register')} disabled={isLoading}>
              {t('signUp')}
            </AuthLink>
          </p>
        </form>
      )}

      {mode === 'two-factor' &&
        (!showBackupInput ? (
          <form onSubmit={handleTwoFactorVerify} noValidate className="flex flex-col">
            <AuthAlert message={shownError?.message ?? null} />
            <div className="mb-5 flex items-start gap-3">
              <span aria-hidden className="grid size-10 flex-none place-items-center rounded-xl bg-(image:--auth-tile) text-white">
                <Shield className="size-5" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <p className="text-[15px] font-semibold text-(--auth-text)">{t('tfaTitle')}</p>
                <p id="tfa-desc" className="mt-1 text-sm leading-relaxed break-words text-(--auth-text-2)">
                  {t('tfaDesc', { email: twoFactorEmail || t('tfaYourAccount') })}
                </p>
              </div>
            </div>
            <div className="mb-5 flex justify-center" dir="ltr">
              <InputOTP
                id="two-factor-code"
                maxLength={6}
                value={twoFactorCode}
                onChange={(value) => setTwoFactorCode(value)}
                disabled={isLoading}
                autoFocus
                inputMode="numeric"
                aria-label={t('tfaCodeLabel')}
                aria-describedby="tfa-desc"
                aria-invalid={invalid('twoFactorCode') || undefined}
              >
                <InputOTPGroup>
                  {[0, 1, 2, 3, 4, 5].map((i) => (
                    <InputOTPSlot key={i} index={i} className={SLOT} aria-invalid={invalid('twoFactorCode') || undefined} />
                  ))}
                </InputOTPGroup>
              </InputOTP>
            </div>
            <AuthSubmit busy={isLoading} busyLabel={t('verifying')} disabled={isLoading || twoFactorCode.length !== 6}>
              {t('verifySignIn')}
            </AuthSubmit>
            <div className="mt-3 flex flex-col items-center">
              <AuthLink
                onClick={() => {
                  setError(null)
                  setShowBackupInput(true)
                }}
                disabled={isLoading}
              >
                {t('useBackup')}
              </AuthLink>
              <AuthLink
                muted
                onClick={() => {
                  setTwoFactorTempToken('')
                  setTwoFactorCode('')
                  setTwoFactorEmail('')
                  setBackupCode('')
                  setShowBackupInput(false)
                  go('login')
                }}
                disabled={isLoading}
              >
                <ArrowLeft className="size-4" aria-hidden />
                {t('backToSignIn')}
              </AuthLink>
            </div>
          </form>
        ) : (
          <form onSubmit={handleBackupCodeVerify} noValidate className="flex flex-col">
            <AuthAlert message={shownError?.message ?? null} />
            <div className="mb-5">
              <p className="text-[15px] font-semibold text-(--auth-text)">{t('backupTitle')}</p>
              <p className="mt-1 text-sm leading-relaxed text-(--auth-text-2)">{t('backupDesc')}</p>
            </div>
            <AuthField
              id="backup-code"
              label={t('backupLabel')}
              icon={KeyRound}
              type="text"
              placeholder="AB12-CD34"
              value={backupCode}
              onChange={(e) => setBackupCode(e.target.value)}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className="font-mono tracking-wider [unicode-bidi:plaintext]"
              invalid={invalid('backupCode')}
              disabled={isLoading}
              autoFocus
            />
            <AuthSubmit busy={isLoading} busyLabel={t('verifying')} disabled={isLoading || !backupCode.trim()}>
              {t('backupSignIn')}
            </AuthSubmit>
            <div className="mt-3 flex justify-center">
              <AuthLink
                muted
                onClick={() => {
                  setError(null)
                  setShowBackupInput(false)
                }}
                disabled={isLoading}
              >
                <ArrowLeft className="size-4" aria-hidden />
                {t('useAuthenticator')}
              </AuthLink>
            </div>
          </form>
        ))}

      {mode === 'register' &&
        (registerSuccess ? (
          <div className="flex flex-col">
            <AuthNotice icon={CheckCircle2} title={t('verifyTitle')}>
              {t.rich('verifyBody', { email: registerEmail, b: bold })}
            </AuthNotice>
            <AuthSubmit
              type="button"
              onClick={() => {
                setRegisterSuccess(false)
                setRegisterName('')
                setRegisterEmail('')
                setRegisterPassword('')
                setRegisterConfirmPassword('')
                go('login')
              }}
            >
              {t('continueSignIn')}
            </AuthSubmit>
            <p className="mt-3 text-center text-sm leading-relaxed text-(--auth-text-2)">
              {t('noEmailPrefix')} <AuthLink onClick={() => setRegisterSuccess(false)}>{t('tryOtherEmail')}</AuthLink>
            </p>
          </div>
        ) : (
          <form onSubmit={handleRegister} noValidate className="flex flex-col">
            <AuthAlert message={shownError?.message ?? null} />
            <AuthField
              id="register-name"
              label={t('fullName')}
              icon={User}
              type="text"
              placeholder={t('namePlaceholder')}
              value={registerName}
              onChange={(e) => setRegisterName(e.target.value)}
              autoComplete="name"
              invalid={invalid('registerName')}
              disabled={isLoading}
            />
            <AuthField
              id="register-email"
              label={t('email')}
              icon={AtSign}
              type="email"
              inputMode="email"
              placeholder="you@example.com"
              value={registerEmail}
              onChange={(e) => setRegisterEmail(e.target.value)}
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              className="[unicode-bidi:plaintext]"
              invalid={invalid('registerEmail')}
              disabled={isLoading}
            />
            <AuthPasswordField
              id="register-password"
              label={t('password')}
              icon={Lock}
              placeholder={t('newPasswordPlaceholder')}
              value={registerPassword}
              onChange={(e) => setRegisterPassword(e.target.value)}
              autoComplete="new-password"
              invalid={invalid('registerPassword')}
              disabled={isLoading}
            />
            <AuthPasswordField
              id="register-confirm-password"
              label={t('confirmPassword')}
              icon={Lock}
              placeholder={t('repeatPassword')}
              value={registerConfirmPassword}
              onChange={(e) => setRegisterConfirmPassword(e.target.value)}
              autoComplete="new-password"
              invalid={invalid('registerConfirmPassword')}
              disabled={isLoading}
            />
            <AuthSubmit busy={isLoading} busyLabel={t('creatingAccount')} disabled={isLoading} className="mt-1">
              {t('createAccount')}
            </AuthSubmit>
            <p className="mt-4 text-center text-sm text-(--auth-text-2)">
              {t('haveAccount')}{' '}
              <AuthLink onClick={() => go('login')} disabled={isLoading}>
                {t('signInLink')}
              </AuthLink>
            </p>
          </form>
        ))}

      {mode === 'forgot-password' && (
        <form onSubmit={handleForgotPassword} noValidate className="flex flex-col">
          <AuthAlert message={shownError?.message ?? null} />
          <AuthField
            id="forgot-email"
            label={t('email')}
            icon={AtSign}
            type="email"
            inputMode="email"
            placeholder="you@example.com"
            value={forgotEmail}
            onChange={(e) => setForgotEmail(e.target.value)}
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            className="[unicode-bidi:plaintext]"
            invalid={invalid('forgotEmail')}
            disabled={isLoading}
          />
          {forgotSuccess ? (
            <>
              <AuthNotice icon={Mail} title={t('forgotTitle')}>
                {t.rich('forgotBody', { email: forgotEmail, b: bold })}
              </AuthNotice>
              <AuthSecondary onClick={() => go('reset-password')}>{t('haveToken')}</AuthSecondary>
            </>
          ) : (
            <AuthSubmit busy={isLoading} busyLabel={t('sendingLink')} disabled={isLoading}>
              {t('sendLink')}
            </AuthSubmit>
          )}
          <div className="mt-3 flex justify-center">
            <AuthLink
              muted
              onClick={() => {
                setForgotSuccess(false)
                go('login')
              }}
              disabled={isLoading}
            >
              <ArrowLeft className="size-4" aria-hidden />
              {t('backToSignIn')}
            </AuthLink>
          </div>
        </form>
      )}

      {mode === 'reset-password' && (
        <form onSubmit={handleResetPassword} noValidate className="flex flex-col">
          <AuthAlert message={shownError?.message ?? null} />
          {tokenFromLink ? (
            <p className="mb-[18px] text-sm leading-relaxed text-(--auth-text-2)">{t('resetLinkNote')}</p>
          ) : (
            <AuthField
              id="reset-token"
              label={t('resetToken')}
              icon={KeyRound}
              type="text"
              placeholder={t('resetTokenPlaceholder')}
              value={resetToken}
              onChange={(e) => setResetToken(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="[unicode-bidi:plaintext]"
              invalid={invalid('resetToken')}
              disabled={isLoading}
            />
          )}
          <AuthPasswordField
            id="reset-password"
            label={t('newPassword')}
            icon={Lock}
            placeholder={t('newPasswordPlaceholder')}
            value={resetPassword}
            onChange={(e) => setResetPassword(e.target.value)}
            autoComplete="new-password"
            invalid={invalid('resetPassword')}
            disabled={isLoading}
          />
          <AuthPasswordField
            id="reset-confirm-password"
            label={t('confirmNewPassword')}
            icon={Lock}
            placeholder={t('repeatNewPassword')}
            value={resetConfirmPassword}
            onChange={(e) => setResetConfirmPassword(e.target.value)}
            autoComplete="new-password"
            invalid={invalid('resetConfirmPassword')}
            disabled={isLoading}
          />
          <AuthSubmit busy={isLoading} busyLabel={t('resetting')} disabled={isLoading} className="mt-1">
            {t('resetSubmit')}
          </AuthSubmit>
          <div className="mt-3 flex justify-center">
            <AuthLink
              muted
              onClick={() => {
                setResetToken('')
                setResetPassword('')
                setResetConfirmPassword('')
                go('login')
              }}
              disabled={isLoading}
            >
              <ArrowLeft className="size-4" aria-hidden />
              {t('backToSignIn')}
            </AuthLink>
          </div>
        </form>
      )}
    </AuthLayout>
  )
}

const FIELD_IDS: Record<FieldName, string> = {
  loginEmail: 'login-email',
  loginPassword: 'login-password',
  twoFactorCode: 'two-factor-code',
  backupCode: 'backup-code',
  registerName: 'register-name',
  registerEmail: 'register-email',
  registerPassword: 'register-password',
  registerConfirmPassword: 'register-confirm-password',
  forgotEmail: 'forgot-email',
  resetToken: 'reset-token',
  resetPassword: 'reset-password',
  resetConfirmPassword: 'reset-confirm-password',
}
