'use client'

/**
 * The operator console: the layout an admin or super admin gets instead of
 * the customer dashboard. Nothing here shows the operator's own customer
 * account — every section is about the platform and its customers.
 *
 * During support access the signed-in identity IS the customer, so the
 * customer layout (with its banner) is shown instead; HomeClient decides.
 *
 * Location lives in the URL so a reload or a shared link lands in the same
 * place:  /?tab=<section>[&sub=<sub-tab>][&customer=<id>[&ctab=<360 tab>]]
 *         /?tab=websites[&site=<id>][&owner=<user id>]
 *         /?tab=domains[&domain=<id>][&owner=<user id>]
 * Back/forward move between places. The app store's dashboardTab mirrors the
 * section, so the command palette and "/?tab=billing" links keep working.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LogOut, Menu, MoreHorizontal, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { useAppStore } from '@/store/app-store'
import { useAuthStore } from '@/store/auth-store'
import { Button } from '@/components/ui/button'
import { LogoMark } from '@/components/ui/logo'
import { ThemeToggle } from '@/components/ui/theme-toggle'
import { NotificationCenter } from '@/components/notifications/notification-center'
import { CommandPalette } from '@/components/command-palette'
import { ErrorBoundary } from '@/components/error-boundary'
import { IncidentBanner } from '@/components/status/incident-banner'
import { MaintenanceBanner } from '@/components/status/maintenance-banner'
import { EmailVerificationBanner } from '@/components/auth/email-verification-banner'
import { cn } from '@/lib/utils'
import { isSuperAdmin, roleLabel } from '@/lib/roles'
import { MOBILE_SECTIONS, OPERATOR_SECTIONS, sectionDef, toSection, type OperatorSection } from './operator-nav'
import { OperatorSectionView } from './operator-sections'
import { OperatorNavContext, type ConsoleTarget } from './ui'

interface NavState {
  section: OperatorSection
  sub?: string
  customerId?: string
  customerTab?: string
  siteId?: string
  domainId?: string
  ownerId?: string
}

const URL_KEYS = ['tab', 'sub', 'customer', 'ctab', 'site', 'domain', 'owner']

function readUrl(fallbackTab: string): NavState {
  const sp = new URLSearchParams(window.location.search)
  // HomeClient strips ?tab= on load and hands it to the store; use that then.
  // A notification link to a ticket (/?ticket=<id>) opens Support.
  const mapped = toSection(sp.get('tab') || (sp.get('ticket') ? 'support' : fallbackTab))
  return {
    section: mapped.section,
    sub: sp.get('sub') || mapped.sub || undefined,
    customerId: mapped.section === 'customers' ? sp.get('customer') || undefined : undefined,
    customerTab: mapped.section === 'customers' ? sp.get('ctab') || undefined : undefined,
    siteId: mapped.section === 'websites' ? sp.get('site') || undefined : undefined,
    domainId: mapped.section === 'domains' ? sp.get('domain') || undefined : undefined,
    ownerId: mapped.section === 'websites' || mapped.section === 'domains' ? sp.get('owner') || undefined : undefined,
  }
}

function writeUrl(nav: NavState, mode: 'push' | 'replace', keepOthers: boolean) {
  const sp = new URLSearchParams(keepOthers ? window.location.search : '')
  for (const k of URL_KEYS) sp.delete(k)
  sp.set('tab', nav.section)
  if (nav.sub) sp.set('sub', nav.sub)
  if (nav.customerId) sp.set('customer', nav.customerId)
  if (nav.customerId && nav.customerTab) sp.set('ctab', nav.customerTab)
  if (nav.siteId) sp.set('site', nav.siteId)
  if (nav.domainId) sp.set('domain', nav.domainId)
  if (nav.ownerId) sp.set('owner', nav.ownerId)
  const url = `${window.location.pathname}?${sp.toString()}${window.location.hash}`
  if (url === `${window.location.pathname}${window.location.search}${window.location.hash}`) return
  if (mode === 'push') window.history.pushState({ operator: true }, '', url)
  else window.history.replaceState({ operator: true }, '', url)
}

const sameNav = (a: NavState, b: NavState) =>
  a.section === b.section &&
  a.sub === b.sub &&
  a.customerId === b.customerId &&
  a.customerTab === b.customerTab &&
  a.siteId === b.siteId &&
  a.domainId === b.domainId &&
  a.ownerId === b.ownerId

export function OperatorShell() {
  const { dashboardTab, setDashboardTab, sidebarOpen, setSidebarOpen } = useAppStore()
  const { user, logout, markEmailVerified } = useAuthStore()
  const superAdmin = isSuperAdmin(user?.role)

  const [nav, setNav] = useState<NavState>(() =>
    typeof window === 'undefined' ? { section: 'dashboard' } : readUrl(dashboardTab)
  )
  // Latest location for callbacks; updated as soon as we navigate.
  const navRef = useRef(nav)
  useEffect(() => {
    navRef.current = nav
  }, [nav])

  // First paint: normalise the address bar (keeps unrelated params such as ?ticket=).
  useEffect(() => {
    writeUrl(navRef.current, 'replace', true)
    if (useAppStore.getState().dashboardTab !== navRef.current.section) setDashboardTab(navRef.current.section)
  }, [setDashboardTab])

  const navigate = useCallback(
    (target: ConsoleTarget) => {
      const next: NavState = {
        section: toSection(target.section).section,
        sub: target.sub,
        customerId: target.customerId,
        customerTab: target.customerId ? target.customerTab : undefined,
        siteId: target.siteId,
        domainId: target.domainId,
        ownerId: target.ownerId,
      }
      if (sameNav(next, navRef.current)) return
      const prev = navRef.current
      navRef.current = next
      setNav(next)
      writeUrl(next, 'push', false)
      if (useAppStore.getState().dashboardTab !== next.section) setDashboardTab(next.section)
      setSidebarOpen(false)
      if (next.section !== prev.section || next.customerId !== prev.customerId || next.siteId !== prev.siteId || next.domainId !== prev.domainId) {
        document.getElementById('operator-content')?.scrollTo({ top: 0 })
      }
    },
    [setDashboardTab, setSidebarOpen]
  )

  // The command palette (and anything else) changes the store's tab. Only a
  // CHANGE counts: the value at mount was already read from the URL.
  const seenTab = useRef(dashboardTab)
  useEffect(() => {
    if (seenTab.current === dashboardTab) return
    seenTab.current = dashboardTab
    const mapped = toSection(dashboardTab)
    if (mapped.section !== navRef.current.section) navigate({ section: mapped.section, sub: mapped.sub })
  }, [dashboardTab, navigate])

  // Back / forward.
  useEffect(() => {
    const onPop = () => {
      const next = readUrl('dashboard')
      navRef.current = next
      setNav(next)
      if (useAppStore.getState().dashboardTab !== next.section) setDashboardTab(next.section)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [setDashboardTab])

  const current = sectionDef(nav.section)
  const groups = useMemo(() => {
    const out: Array<{ group: string; items: typeof OPERATOR_SECTIONS }> = []
    for (const s of OPERATOR_SECTIONS) {
      const g = out.find((x) => x.group === s.group)
      if (g) g.items.push(s)
      else out.push({ group: s.group, items: [s] })
    }
    return out
  }, [])

  const signOut = () => {
    void logout()
    toast.success('Signed out')
  }

  return (
    <OperatorNavContext.Provider value={navigate}>
      <div className="flex h-screen bg-background">
        {sidebarOpen && (
          <div className="fixed inset-0 z-30 bg-black/50 lg:hidden" onClick={() => setSidebarOpen(false)} aria-hidden />
        )}

        <aside
          aria-label="Operator console"
          className={cn(
            'fixed inset-y-0 start-0 z-40 flex w-64 flex-col border-e bg-card transition-transform duration-300 ease-out lg:static lg:translate-x-0 lg:rtl:translate-x-0',
            sidebarOpen ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full'
          )}
        >
          <div className="flex items-center gap-2.5 border-b px-4 py-4">
            <LogoMark className="size-8" />
            <div className="min-w-0 leading-tight">
              <span className="block truncate text-base font-bold tracking-tight">Apsamo Panel</span>
              <span className="block text-[11px] font-medium uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                Operator console
              </span>
            </div>
            <Button variant="ghost" size="icon" className="ms-auto lg:hidden" aria-label="Close menu" onClick={() => setSidebarOpen(false)}>
              <X className="size-5" />
            </Button>
          </div>

          <nav className="flex-1 space-y-4 overflow-y-auto p-3" aria-label="Console sections">
            {groups.map((g) => (
              <div key={g.group}>
                <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground/80">{g.group}</p>
                <ul className="space-y-0.5">
                  {g.items.map((item) => {
                    const Icon = item.icon
                    const active = nav.section === item.id
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          aria-current={active ? 'page' : undefined}
                          onClick={() => navigate({ section: item.id })}
                          className={cn(
                            'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            active
                              ? 'bg-indigo-600/10 text-indigo-700 dark:text-indigo-300'
                              : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                          )}
                        >
                          <Icon className="size-4 shrink-0" aria-hidden />
                          {item.label}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </nav>

          <div className="border-t p-3">
            <div className="flex items-center gap-3 px-2 py-1.5">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-sm font-semibold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300" aria-hidden>
                {user?.name?.charAt(0)?.toUpperCase() || 'A'}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{user?.name || 'Operator'}</p>
                <p className="truncate text-xs text-muted-foreground">{roleLabel(user?.role)} · {user?.email}</p>
              </div>
              <Button variant="ghost" size="icon" onClick={signOut} aria-label="Sign out" title="Sign out">
                <LogOut className="size-4" />
              </Button>
            </div>
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-20 flex shrink-0 items-center gap-3 border-b bg-background px-4 py-3">
            <Button variant="ghost" size="icon" className="lg:hidden" aria-label="Open menu" onClick={() => setSidebarOpen(true)}>
              <Menu className="size-5" />
            </Button>
            <h2 className="truncate font-semibold">{current.label}</h2>
            <div className="ms-auto flex items-center gap-2">
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('deployhub:open-command-palette'))}
                className="hidden h-9 w-56 items-center gap-2 rounded-md border border-input px-3 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex lg:w-64"
              >
                <Search className="size-4 shrink-0" aria-hidden />
                <span className="flex-1 text-start">Jump to…</span>
                <kbd className="pointer-events-none select-none rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">⌘K</kbd>
              </button>
              <Button
                variant="ghost"
                size="icon"
                className="sm:hidden"
                aria-label="Open command palette"
                onClick={() => window.dispatchEvent(new CustomEvent('deployhub:open-command-palette'))}
              >
                <Search className="size-4" />
              </Button>
              <ThemeToggle />
              <NotificationCenter />
            </div>
          </header>

          <MaintenanceBanner operator onOpenSettings={() => navigate({ section: 'settings', sub: 'platform' })} />
          <IncidentBanner />

          <div id="operator-content" className="flex-1 overflow-y-auto pb-20 lg:pb-0">
            <div className="mx-auto max-w-7xl p-4 md:p-6">
              {user && !user.emailVerified && <EmailVerificationBanner email={user.email} onVerified={markEmailVerified} />}
              <ErrorBoundary key={`${nav.section}:${nav.customerId ?? ''}:${nav.siteId ?? ''}:${nav.domainId ?? ''}`}>
                <OperatorSectionView
                  section={nav.section}
                  sub={nav.sub}
                  customerId={nav.customerId}
                  customerTab={nav.customerTab}
                  siteId={nav.siteId}
                  domainId={nav.domainId}
                  ownerId={nav.ownerId}
                  isSuperAdmin={superAdmin}
                  onSub={(sub) => navigate({ ...navRef.current, sub })}
                />
              </ErrorBoundary>
            </div>
          </div>

          <nav
            aria-label="Console quick navigation"
            className="fixed inset-x-0 bottom-0 z-30 border-t bg-card lg:hidden safe-area-inset-bottom"
          >
            <ul className="flex items-stretch justify-around px-1 py-1">
              {MOBILE_SECTIONS.map((id) => {
                const s = sectionDef(id)
                const Icon = s.icon
                const active = nav.section === id
                return (
                  <li key={id} className="flex-1">
                    <button
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => navigate({ section: id })}
                      className={cn(
                        'flex w-full flex-col items-center gap-0.5 rounded-lg px-2 py-1.5 text-[11px] font-medium',
                        active ? 'text-indigo-700 dark:text-indigo-300' : 'text-muted-foreground'
                      )}
                    >
                      <Icon className="size-5" aria-hidden />
                      {s.label}
                    </button>
                  </li>
                )
              })}
              <li className="flex-1">
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  className="flex w-full flex-col items-center gap-0.5 rounded-lg px-2 py-1.5 text-[11px] font-medium text-muted-foreground"
                >
                  <MoreHorizontal className="size-5" aria-hidden />
                  More
                </button>
              </li>
            </ul>
          </nav>
        </main>

        <CommandPalette />
      </div>
    </OperatorNavContext.Provider>
  )
}
