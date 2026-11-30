'use client'

/**
 * Building blocks for the sign-in forms, styled with the `.auth-screen`
 * tokens in globals.css (the same look as the Apsamo Mail sign-in page).
 */
import { forwardRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { AlertCircle, Eye, EyeOff, Loader2, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/** id of the form-level error, referenced by every field's aria-describedby. */
export const AUTH_ERROR_ID = 'auth-form-error'

const INPUT =
  'h-[52px] w-full rounded-[14px] border border-(--auth-input-bd) bg-(--auth-input) ps-[46px] pe-4 text-[15.5px] text-(--auth-text) outline-none transition-[border-color,box-shadow,background-color] placeholder:text-(--auth-ph) placeholder:opacity-100 hover:border-(--auth-input-bd-hover) focus:border-(--auth-focus) focus:shadow-[0_0_0_4px_var(--auth-focus-ring)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-(--auth-err-field) aria-invalid:focus:shadow-[0_0_0_4px_rgba(220,38,38,0.18)]'

interface AuthFieldProps extends Omit<ComponentProps<'input'>, 'id'> {
  id: string
  label: string
  icon: LucideIcon
  invalid?: boolean
  /** Extra content under the input (e.g. a hint). */
  hint?: ReactNode
}

export const AuthField = forwardRef<HTMLInputElement, AuthFieldProps>(function AuthField(
  { id, label, icon: Icon, invalid, hint, className, ...props },
  ref
) {
  return (
    <div className="mb-[18px]">
      <label htmlFor={id} className="mb-2 block text-[13.5px] font-semibold text-(--auth-text)">
        {label}
      </label>
      <div className="relative flex items-center">
        <Icon className="pointer-events-none absolute start-[15px] size-5 text-(--auth-muted)" strokeWidth={1.8} aria-hidden />
        <input
          ref={ref}
          id={id}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? AUTH_ERROR_ID : undefined}
          className={cn(INPUT, className)}
          {...props}
        />
      </div>
      {hint}
    </div>
  )
})

/** Password input with a show/hide button. */
export const AuthPasswordField = forwardRef<HTMLInputElement, AuthFieldProps>(function AuthPasswordField(
  { id, label, icon: Icon, invalid, hint, className, ...props },
  ref
) {
  const t = useTranslations('auth')
  const [shown, setShown] = useState(false)
  return (
    <div className="mb-[18px]">
      <label htmlFor={id} className="mb-2 block text-[13.5px] font-semibold text-(--auth-text)">
        {label}
      </label>
      <div className="relative flex items-center">
        <Icon className="pointer-events-none absolute start-[15px] size-5 text-(--auth-muted)" strokeWidth={1.8} aria-hidden />
        <input
          ref={ref}
          id={id}
          type={shown ? 'text' : 'password'}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? AUTH_ERROR_ID : undefined}
          className={cn(INPUT, 'pe-[54px]', className)}
          {...props}
        />
        <button
          type="button"
          onClick={() => setShown((s) => !s)}
          aria-pressed={shown}
          aria-label={shown ? t('hidePassword') : t('showPassword')}
          aria-controls={id}
          disabled={props.disabled}
          className="absolute end-1 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-[10px] text-(--auth-muted) hover:text-(--auth-text) disabled:opacity-60"
        >
          {shown ? <EyeOff className="size-5" strokeWidth={1.8} aria-hidden /> : <Eye className="size-5" strokeWidth={1.8} aria-hidden />}
        </button>
      </div>
      {hint}
    </div>
  )
})

/** Form-level error. Rendered empty so screen readers announce changes to it. */
export function AuthAlert({ message }: { message: string | null }) {
  return (
    <div id={AUTH_ERROR_ID} role="alert" className={message ? undefined : 'sr-only'}>
      {message && (
        <p className="mb-4 flex items-start gap-2 rounded-xl border border-(--auth-err-bd) bg-(--auth-err-bg) px-3.5 py-[11px] text-sm leading-snug text-(--auth-err)">
          <AlertCircle className="mt-px size-4 flex-none" aria-hidden />
          <span>{message}</span>
        </p>
      )}
    </div>
  )
}

/** Primary action, with a spinner and alternate label while busy. */
export function AuthSubmit({
  busy,
  busyLabel,
  children,
  className,
  type = 'submit',
  ...props
}: ComponentProps<'button'> & { busy?: boolean; busyLabel?: string }) {
  return (
    <button
      type={type}
      aria-busy={busy || undefined}
      className={cn(
        'flex h-[52px] w-full items-center justify-center gap-2 rounded-[14px] bg-(image:--auth-btn) text-base font-bold text-white shadow-(--auth-btn-shadow) transition-[transform,box-shadow,filter,opacity] hover:-translate-y-px hover:brightness-105 hover:shadow-[0_14px_32px_rgba(74,67,181,0.38)] active:translate-y-0 focus-visible:outline-offset-[3px] disabled:translate-y-0 disabled:opacity-80',
        busy ? 'cursor-progress' : 'disabled:cursor-not-allowed',
        className
      )}
      {...props}
    >
      {busy && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />}
      <span>{busy && busyLabel ? busyLabel : children}</span>
    </button>
  )
}

/** Secondary outline action (same height as the primary). */
export function AuthSecondary({ className, type = 'button', ...props }: ComponentProps<'button'>) {
  return (
    <button
      type={type}
      className={cn(
        'flex h-12 w-full items-center justify-center gap-2 rounded-[14px] border border-(--auth-input-bd) bg-(--auth-ctl) text-[15px] font-semibold text-(--auth-text) transition-colors hover:border-(--auth-input-bd-hover) hover:bg-(--auth-soft) disabled:opacity-60',
        className
      )}
      {...props}
    />
  )
}

/** Inline text button (Forgot password?, Sign up, Back to sign in…). 44px tall. */
export function AuthLink({
  className,
  muted,
  type = 'button',
  ...props
}: ComponentProps<'button'> & { muted?: boolean }) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex min-h-11 items-center gap-1.5 rounded-md px-0.5 text-sm font-semibold hover:underline hover:underline-offset-[3px] disabled:opacity-60',
        muted ? 'text-(--auth-text-2) hover:text-(--auth-text)' : 'text-(--auth-link)',
        className
      )}
      {...props}
    />
  )
}

/** Icon + message block for "check your email" style confirmations. */
export function AuthNotice({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <div role="status" className="mb-[18px] rounded-2xl border border-(--auth-ok-bd) bg-(--auth-ok-bg) p-4">
      <div className="flex items-start gap-3">
        <span aria-hidden className="grid size-10 flex-none place-items-center rounded-xl bg-(image:--auth-tile) text-white">
          <Icon className="size-5" strokeWidth={1.8} />
        </span>
        <div className="min-w-0 text-start">
          <p className="text-[15px] font-semibold text-(--auth-text)">{title}</p>
          <div className="mt-1 text-sm leading-relaxed break-words text-(--auth-text-2)">{children}</div>
        </div>
      </div>
    </div>
  )
}
