'use client'

/**
 * Handles the links we email: ?verify_token= (verify address),
 * ?email_change= (confirm a new address) and ?team_invite= (join a team).
 *
 * Each token is read ONCE, removed from the address bar straight away (so it
 * is not left in history or shared with the URL) and sent to the server
 * exactly once. The old verification handler re-ran on every render after a
 * failure — a bad or expired token produced hundreds of requests.
 *
 * A team invitation needs a signed-in account: the token waits in
 * sessionStorage while the customer signs in, then is used.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { apiFetch, useAuthStore } from '@/store/auth-store'
import type { LinkNoticeData } from '@/components/auth/link-notice'

const INVITE_KEY = 'apsamo_pending_team_invite'
const LINK_PARAMS = ['verify_token', 'email_change', 'team_invite'] as const

/** Read the link tokens and strip them from the URL. Exported for tests. */
export function takeLinkTokens(href: string): {
  tokens: Partial<Record<(typeof LINK_PARAMS)[number], string>>
  cleanUrl: string | null
} {
  const url = new URL(href)
  const tokens: Partial<Record<(typeof LINK_PARAMS)[number], string>> = {}
  let changed = false
  for (const p of LINK_PARAMS) {
    const v = url.searchParams.get(p)
    if (v !== null) {
      changed = true
      url.searchParams.delete(p)
      // Bounded and trimmed; the server validates the format.
      if (v.trim()) tokens[p] = v.trim().slice(0, 200)
    }
  }
  return { tokens, cleanUrl: changed ? url.pathname + url.search + url.hash : null }
}

export function useEmailLinks(opts: {
  isLoading: boolean
  isAuthenticated: boolean
  onNeedSignIn: () => void
  onTeamJoined: () => void
}) {
  const { isLoading, isAuthenticated, onNeedSignIn, onTeamJoined } = opts
  const [notice, setNotice] = useState<LinkNoticeData | null>(null)
  // 1) Once: read the tokens (a stable object, used up as they are spent).
  const [link] = useState(() => {
    if (typeof window === 'undefined') return { tokens: {} as Partial<Record<(typeof LINK_PARAMS)[number], string>>, cleanUrl: null }
    const read = takeLinkTokens(window.location.href)
    try {
      if (!read.tokens.team_invite) {
        const saved = sessionStorage.getItem(INVITE_KEY)
        if (saved) read.tokens.team_invite = saved
      }
    } catch {
      /* storage unavailable */
    }
    return read
  })
  const tokens = useRef(link.tokens)
  const started = useRef<Set<string>>(new Set())

  // ...and take them out of the address bar right away.
  useEffect(() => {
    if (link.cleanUrl !== null) window.history.replaceState(window.history.state, '', link.cleanUrl)
    try {
      if (link.tokens.team_invite) sessionStorage.setItem(INVITE_KEY, link.tokens.team_invite)
    } catch {
      /* storage unavailable */
    }
  }, [link])

  const once = (key: string) => {
    if (started.current.has(key)) return false
    started.current.add(key)
    return true
  }

  // 2) Use them, each at most once.
  useEffect(() => {
    if (isLoading) return
    const t = tokens.current

    if (t.verify_token && once('verify')) {
      const token = t.verify_token
      delete t.verify_token
      void (async () => {
        try {
          await useAuthStore.getState().verifyEmail(token)
          useAuthStore.getState().markEmailVerified()
          toast.success('Email verified. Thank you!')
        } catch (err) {
          setNotice({
            tone: 'error',
            title: 'We could not verify your email address',
            message:
              err instanceof Error && err.message
                ? err.message
                : 'This verification link is invalid, expired or was already used.',
            action: 'resend',
          })
        }
      })()
    }

    if (t.email_change && once('email_change')) {
      const token = t.email_change
      delete t.email_change
      void (async () => {
        try {
          const res = await apiFetch<{ email: string }>('/user/email-change', {
            method: 'POST',
            body: JSON.stringify({ token }),
          })
          toast.success(`Your email address is now ${res.email}`)
          if (useAuthStore.getState().isAuthenticated) {
            useAuthStore.getState().updateUser({ email: res.email, emailVerified: true, pendingEmail: null })
          }
        } catch (err) {
          setNotice({
            tone: 'error',
            title: 'Email address not changed',
            message: err instanceof Error ? err.message : 'This confirmation link is invalid or expired.',
          })
        }
      })()
    }

    if (t.team_invite) {
      if (!isAuthenticated) {
        if (once('invite_signin')) {
          setNotice({
            tone: 'info',
            title: 'Sign in to join the team',
            message: 'Sign in with the email address the invitation was sent to. You will join the team right after.',
            action: 'signin',
          })
          onNeedSignIn()
        }
        return
      }
      if (once('invite')) {
        const token = t.team_invite
        delete t.team_invite
        try {
          sessionStorage.removeItem(INVITE_KEY)
        } catch {
          /* storage unavailable */
        }
        setNotice(null)
        void (async () => {
          try {
            const res = await apiFetch<{ team: { name: string } }>('/teams/invitations', {
              method: 'POST',
              body: JSON.stringify({ token }),
            })
            toast.success(`You joined the team ${res.team.name}`)
            onTeamJoined()
          } catch (err) {
            setNotice({
              tone: 'error',
              title: 'Could not accept the team invitation',
              message: err instanceof Error ? err.message : 'This invitation is invalid or expired.',
            })
          }
        })()
      }
    }
  }, [isLoading, isAuthenticated, onNeedSignIn, onTeamJoined])

  const dismiss = useCallback(() => setNotice(null), [])
  return { notice, dismiss }
}
