'use client'

import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useAppStore } from '@/store/app-store'
import { NO_WEBSITE_PLAN_MESSAGE, pickWebsiteSubscription, websiteLimitOf } from '@/lib/website-plan'

export interface PlanUsage {
  loading: boolean
  planName: string | null
  used: number
  /** null = unlimited (the plan stores unlimited as 0). */
  limit: number | null
  /** Staff can create sites without a plan. */
  isStaff: boolean
  /** No website-hosting plan: the website limit is 0 (an email plan does not count). */
  noPlan: boolean
  atLimit: boolean
}

const EMPTY: PlanUsage = {
  loading: true,
  planName: null,
  used: 0,
  limit: null,
  isStaff: false,
  noPlan: false,
  atLimit: false,
}

/** Reads the active plan and how many websites the customer already has. */
export function usePlanUsage(active: boolean): PlanUsage {
  const [state, setState] = useState<PlanUsage>(EMPTY)

  useEffect(() => {
    if (!active) return
    let cancelled = false
    setState((s) => ({ ...s, loading: true }))
    void Promise.all([
      fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)),
      fetch('/api/hosting', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([me, hosting]) => {
        if (cancelled) return
        const user = me?.user
        const role: string = user?.role ?? 'user'
        const isStaff = role === 'admin' || role === 'super_admin'
        // Same rule as the server's limit check and the usage display
        // (lib/website-plan): the newest active, trialing or past-due
        // subscription on a website-hosting plan. An email plan never sets
        // the website limit; without a hosting plan the limit is 0.
        type Sub = { status: string; createdAt?: string; plan?: { name: string; projects: number; planType?: string; slug?: string } | null }
        const sub = pickWebsiteSubscription((user?.subscriptions ?? []) as Sub[])
        // Only sites the customer owns count against their plan.
        const projects = (hosting?.projects ?? []) as Array<{ ownedByMe?: boolean }>
        const used = projects.filter((p) => p.ownedByMe !== false).length
        const limit = sub ? websiteLimitOf(sub.plan) : null
        setState({
          loading: false,
          planName: sub?.plan?.name ?? null,
          used,
          limit,
          isStaff,
          noPlan: !sub && !isStaff,
          atLimit: !isStaff && limit !== null && used >= limit,
        })
      })
      .catch(() => {
        // Unknown is not "blocked": the server enforces the real limit.
        if (!cancelled) setState({ ...EMPTY, loading: false })
      })
    return () => {
      cancelled = true
    }
  }, [active])

  return state
}

/** One calm line under the step rail; becomes a notice only when it blocks. */
export function PlanNote({ usage }: { usage: PlanUsage }) {
  if (usage.loading) return <Skeleton className="h-4 w-40" />
  if (usage.isStaff && !usage.planName) {
    return <p className="text-xs text-muted-foreground">Staff account — no plan limit applies.</p>
  }
  if (!usage.planName) return null
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      <span className="font-medium text-foreground">{usage.planName}</span>
      <br />
      {usage.limit === null
        ? `${usage.used} website${usage.used === 1 ? '' : 's'} · no limit`
        : `${usage.used} of ${usage.limit} websites used`}
    </p>
  )
}

/** Shown in place of the flow when a new site cannot be created at all. */
export function PlanBlocker({ usage, onDone }: { usage: PlanUsage; onDone: () => void }) {
  const setDashboardTab = useAppStore((s) => s.setDashboardTab)
  if (!usage.noPlan && !usage.atLimit) return null
  return (
    <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
      <p className="text-sm font-medium">
        {usage.noPlan ? NO_WEBSITE_PLAN_MESSAGE : 'Your plan is full'}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {usage.noPlan
          ? 'Choose a website hosting plan and you can create your website straight away.'
          : usage.limit === 1
            ? `Your ${usage.planName} plan includes 1 website, and it is in use. Upgrade to add another, or remove a site you no longer need.`
            : `You are using all ${usage.limit} websites included in ${usage.planName}. Upgrade to add another, or remove a site you no longer need.`}
      </p>
      <Button
        size="sm"
        className="mt-3"
        onClick={() => {
          setDashboardTab('billing')
          onDone()
        }}
      >
        {usage.noPlan ? 'See plans' : 'Upgrade plan'}
        <ArrowUpRight className="ms-1.5 size-4" aria-hidden />
      </Button>
    </div>
  )
}
