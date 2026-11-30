'use client'

/**
 * Full-page frame for the sign-in screens: brand side (logo, welcome, three
 * capability cards) and the card that holds the active form. Mirrors the
 * Apsamo Mail sign-in page (deploy/mail-login/index.html); its colours are the
 * `.auth-screen` tokens in globals.css.
 *
 * The logo appears once per page, in the brand side (which collapses to a
 * compact header below 900px). The card itself carries no logo.
 */
import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { useTheme } from 'next-themes'
import { useTranslations } from 'next-intl'
import { ArrowLeft, Globe2, Mail, Moon, Server, Sun } from 'lucide-react'
import { Logo } from '@/components/ui/logo'
import { LanguageSwitcher } from '@/components/ui/language-switcher'
import { cn } from '@/lib/utils'

const emptySubscribe = () => () => {}

/** 44px square control used for the theme and language buttons. */
export const AUTH_ICON_BUTTON =
  'inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-(--auth-ctl-bd) bg-(--auth-ctl) px-0 text-(--auth-text-2) transition-colors hover:border-(--auth-input-bd-hover) hover:bg-(--auth-ctl) hover:text-(--auth-text)'

function AuthThemeToggle() {
  const t = useTranslations('auth')
  const { resolvedTheme, setTheme } = useTheme()
  const mounted = useSyncExternalStore(emptySubscribe, () => true, () => false)
  const isDark = mounted && resolvedTheme === 'dark'
  return (
    <button
      type="button"
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      aria-label={isDark ? t('toLight') : t('toDark')}
      title={isDark ? t('toLight') : t('toDark')}
      className={AUTH_ICON_BUTTON}
    >
      {isDark ? <Sun className="size-5" aria-hidden /> : <Moon className="size-5" aria-hidden />}
    </button>
  )
}

const FEATURES = [
  { icon: Server, title: 'f1t', body: 'f1d' },
  { icon: Globe2, title: 'f2t', body: 'f2d' },
  { icon: Mail, title: 'f3t', body: 'f3d' },
] as const

function BrandPanel() {
  const t = useTranslations('auth')
  return (
    <section
      aria-labelledby="auth-hero-title"
      className="flex flex-none items-center justify-center px-5 pt-7 pb-1 text-center min-[481px]:pt-10 min-[901px]:flex-[1.05] min-[901px]:px-9 min-[901px]:py-14 min-[901px]:text-start min-[1101px]:px-14 min-[1101px]:py-16"
    >
      <div className="auth-fade mx-auto w-full max-w-[520px] min-[901px]:mx-0 min-[901px]:max-w-[540px]">
        {/* The page's only logo: compact header on narrow screens, brand side on desktop. */}
        <Logo className="mx-auto mb-4 block h-9 min-[901px]:mx-0 min-[901px]:mb-10 min-[901px]:h-11" />
        <h1
          id="auth-hero-title"
          className="auth-hero-title mb-2 text-[clamp(24px,6.2vw,32px)] leading-[1.15] font-extrabold tracking-[-0.025em] text-(--auth-text) min-[901px]:mb-5 min-[901px]:text-[clamp(36px,3.6vw,54px)] min-[901px]:leading-[1.08]"
        >
          <span className="min-[901px]:block">{t('heroA')}</span>{' '}
          <span className="text-(--auth-heading-2) min-[901px]:block">{t('heroB')}</span>
        </h1>
        <p className="mx-auto max-w-[420px] text-[14.5px] leading-relaxed text-(--auth-text-2) min-[901px]:mx-0 min-[901px]:mb-9 min-[901px]:max-w-[480px] min-[901px]:text-[17px]">
          {t('heroD')}
        </p>
        <ul className="hidden flex-col gap-3.5 min-[901px]:flex">
          {FEATURES.map(({ icon: Icon, title, body }, i) => (
            <li
              key={title}
              className="auth-rise flex items-center gap-4 rounded-[18px] border border-(--auth-feat-bd) bg-(--auth-feat) px-5 py-4 shadow-(--auth-feat-shadow)"
              style={{ animationDelay: `${i * 60}ms` }}
            >
              <span
                aria-hidden
                className="grid size-12 flex-none place-items-center rounded-xl bg-(image:--auth-tile) text-white shadow-[0_6px_16px_rgba(74,67,181,0.28)]"
              >
                <Icon className="size-[22px]" strokeWidth={1.8} />
              </span>
              <div>
                <p className="text-[15.5px] leading-snug font-bold text-(--auth-text)">{t(title)}</p>
                <p className="mt-0.5 text-[13.5px] leading-normal text-(--auth-text-2)">{t(body)}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

interface AuthLayoutProps {
  children: ReactNode
  /** Called before the language switch reloads the page (e.g. to keep the view). */
  beforeLanguageReload?: () => void
  /** Shown only where the sign-in screen can be left (not on the panel host). */
  onBack?: () => void
}

export function AuthLayout({ children, beforeLanguageReload, onBack }: AuthLayoutProps) {
  const t = useTranslations('auth')
  const year = new Date().getFullYear()
  // The screen scrolls on its own; stop the page behind it (the landing page
  // on the brand host) from scrolling too.
  useEffect(() => {
    const root = document.documentElement
    const previous = root.style.overflow
    root.style.overflow = 'hidden'
    return () => {
      root.style.overflow = previous
    }
  }, [])
  return (
    <div className="auth-screen fixed inset-0 z-50 overflow-y-auto overflow-x-hidden">
      <div className="auth-backdrop" aria-hidden />
      <div className="relative flex min-h-dvh flex-col min-[901px]:flex-row">
        <BrandPanel />
        <main className="flex flex-1 items-start justify-center px-4 pt-5 pb-10 min-[901px]:items-center min-[901px]:px-6 min-[901px]:py-10">
          <div className="w-full max-w-[452px]">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="mb-3 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-1 text-sm font-medium text-(--auth-text-2) hover:text-(--auth-text)"
              >
                <ArrowLeft className="size-4" aria-hidden />
                {t('backToHome')}
              </button>
            )}
            <div
              className={cn(
                'auth-card auth-rise rounded-[20px] border border-(--auth-card-bd) bg-(--auth-card) px-5 pt-6 pb-4 shadow-(--auth-card-shadow)',
                'min-[481px]:rounded-3xl min-[481px]:px-7 min-[481px]:pt-8 min-[481px]:pb-6 min-[1101px]:px-9 min-[1101px]:pt-9 min-[1101px]:pb-7'
              )}
            >
              <div className="mb-4 flex items-center justify-end gap-3 min-[481px]:mb-5">
                <div className="flex items-center gap-2">
                  <AuthThemeToggle />
                  <LanguageSwitcher compact className={AUTH_ICON_BUTTON} beforeReload={beforeLanguageReload} />
                </div>
              </div>
              {children}
              <footer className="mt-7 flex flex-wrap items-center justify-center gap-x-3.5 border-t border-(--auth-divider) pt-3 text-[13px] text-(--auth-muted) min-[481px]:justify-between">
                <span>
                  © {year} {t('brand')}
                </span>
                <a
                  href="/status"
                  className="inline-flex min-h-11 items-center px-0.5 hover:text-(--auth-text) hover:underline hover:underline-offset-[3px]"
                >
                  {t('status')}
                </a>
              </footer>
            </div>
          </div>
        </main>
      </div>
    </div>
  )
}
