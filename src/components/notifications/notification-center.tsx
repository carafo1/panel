'use client'

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { apiFetch } from '@/store/auth-store'
import { useAuthStore } from '@/store/auth-store'
import { useAppStore, type DashboardTab } from '@/store/app-store'
import { joinUserRoom, leaveUserRoom, type NotificationData } from '@/lib/socket'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Bell, BellOff, Info, CheckCircle2, AlertTriangle, AlertCircle, Trash2, CheckCheck } from 'lucide-react'

interface Notification {
  id: string
  title: string
  message: string
  type: string
  read: boolean
  link?: string | null
  createdAt: string
}

/** Several notifications about the same thing, shown as one entry. */
export interface NotificationGroup {
  key: string
  latest: Notification
  items: Notification[]
  unread: number
}

/**
 * What makes two notifications "the same alert": the same link and the same
 * title once state words are removed — so "Shop is down" and "Shop is back up"
 * (repeated all night by a flapping site) collapse into one entry with a count.
 */
export function groupKey(n: { title: string; link?: string | null }): string {
  const base = n.title
    .toLowerCase()
    .replace(/\s+is\s+(down|back up|up|online|offline)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return `${n.link || ''}|${base}`
}

/** Group a newest-first list; groups keep the position of their newest item. */
export function groupNotifications(list: Notification[]): NotificationGroup[] {
  const map = new Map<string, NotificationGroup>()
  const order: NotificationGroup[] = []
  for (const n of list) {
    const key = groupKey(n)
    let g = map.get(key)
    if (!g) {
      g = { key, latest: n, items: [], unread: 0 }
      map.set(key, g)
      order.push(g)
    }
    g.items.push(n)
    if (!n.read) g.unread++
  }
  return order
}

function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr)
  const diffSeconds = Math.floor((Date.now() - date.getTime()) / 1000)
  const diffMinutes = Math.floor(diffSeconds / 60)
  const diffHours = Math.floor(diffMinutes / 60)
  const diffDays = Math.floor(diffHours / 24)
  if (diffSeconds < 60) return 'just now'
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  if (diffDays < 7) return `${diffDays}d ago`
  return date.toLocaleDateString()
}

function TypeIcon({ type }: { type: string }) {
  switch (type) {
    case 'success':
      return <CheckCircle2 className="size-4 text-indigo-500 shrink-0" aria-hidden />
    case 'warning':
      return <AlertTriangle className="size-4 text-amber-500 shrink-0" aria-hidden />
    case 'error':
      return <AlertCircle className="size-4 text-red-500 shrink-0" aria-hidden />
    default:
      return <Info className="size-4 text-indigo-500 shrink-0" aria-hidden />
  }
}

const TABS: readonly string[] = [
  'overview', 'provisioning', 'hosting', 'email', 'domains', 'deployments', 'github', 'pipelines', 'billing',
  'webhooks', 'admin', 'teams', 'analytics', 'monitoring', 'support', 'settings', 'assistant',
]

export function NotificationCenter() {
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const { user } = useAuthStore()
  const setDashboardTab = useAppStore((s) => s.setDashboardTab)
  const userIdRef = useRef<string | null>(null)

  const fetchNotifications = useCallback(async () => {
    try {
      setLoading(true)
      const data = await apiFetch('/notifications')
      setNotifications(data.notifications || [])
      setUnreadCount(data.unreadCount || 0)
    } catch {
      // Keep what we have; the next poll retries.
    } finally {
      setLoading(false)
    }
  }, [])

  // Real-time: refetch so the new item has its real id (needed to mark read / delete).
  const handleSocketNotification = useCallback(
    (data: NotificationData) => {
      toast(data.title, { description: data.message })
      void fetchNotifications()
    },
    [fetchNotifications]
  )

  useEffect(() => {
    const currentUserId = user?.id || null
    if (userIdRef.current && userIdRef.current !== currentUserId) leaveUserRoom(userIdRef.current)
    if (currentUserId) joinUserRoom(currentUserId, handleSocketNotification)
    userIdRef.current = currentUserId
    return () => {
      if (userIdRef.current) {
        leaveUserRoom(userIdRef.current)
        userIdRef.current = null
      }
    }
  }, [user?.id, handleSocketNotification])

  // Fetch on mount + fallback polling every 60s.
  useEffect(() => {
    void fetchNotifications()
    const interval = setInterval(fetchNotifications, 60000)
    return () => clearInterval(interval)
  }, [fetchNotifications])

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) void fetchNotifications()
  }

  const groups = useMemo(() => groupNotifications(notifications), [notifications])

  const markRead = async (ids: string[]) => {
    if (ids.length === 0) return
    try {
      await apiFetch('/notifications/read', { method: 'POST', body: JSON.stringify({ notificationIds: ids }) })
      setNotifications((prev) => prev.map((n) => (ids.includes(n.id) ? { ...n, read: true } : n)))
      setUnreadCount((prev) => Math.max(0, prev - ids.length))
    } catch {
      /* the next fetch shows the true state */
    }
  }

  const handleMarkAllRead = async () => {
    try {
      await apiFetch('/notifications/read', { method: 'POST', body: JSON.stringify({ markAll: true }) })
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))
      setUnreadCount(0)
    } catch {
      toast.error('Failed to mark notifications as read')
    }
  }

  const handleDeleteGroup = async (g: NotificationGroup) => {
    const ids = g.items.map((n) => n.id)
    const results = await Promise.allSettled(ids.map((id) => apiFetch(`/notifications/${id}`, { method: 'DELETE' })))
    const deleted = ids.filter((_, i) => results[i].status === 'fulfilled')
    setNotifications((prev) => prev.filter((n) => !deleted.includes(n.id)))
    setUnreadCount((prev) => Math.max(0, prev - g.items.filter((n) => !n.read && deleted.includes(n.id)).length))
    if (deleted.length < ids.length) toast.error('Some notifications could not be deleted')
  }

  /** Go where the notification points: a panel tab, or another page of this site. */
  const followLink = (link?: string | null) => {
    if (!link) return
    let url: URL
    try {
      url = new URL(link, window.location.origin)
    } catch {
      return
    }
    if (url.origin !== window.location.origin) return // never navigate off-site from a notification
    const tab = url.searchParams.get('tab')
    const onlyTab = url.pathname === '/' && tab && TABS.includes(tab) && [...url.searchParams.keys()].every((k) => k === 'tab')
    setOpen(false)
    if (onlyTab) {
      setDashboardTab(tab as DashboardTab)
      return
    }
    window.location.assign(url.pathname + url.search + url.hash)
  }

  const handleActivate = async (g: NotificationGroup) => {
    await markRead(g.items.filter((n) => !n.read).map((n) => n.id))
    followLink(g.latest.link)
  }

  const bellLabel = unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label={bellLabel} title="Notifications">
          <Bell className="size-4" aria-hidden />
          {unreadCount > 0 && (
            <span
              className="absolute -top-0.5 -end-0.5 min-w-[18px] h-[18px] rounded-full bg-orange-500 text-white text-[10px] font-bold flex items-center justify-center px-1"
              aria-hidden
            >
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[calc(100vw-2rem)] max-w-96 p-0" align="end" sideOffset={8}>
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="font-semibold text-sm" id="notifications-heading">Notifications</h3>
          {unreadCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-muted-foreground hover:text-foreground gap-1"
              onClick={handleMarkAllRead}
            >
              <CheckCheck className="size-3.5" aria-hidden />
              Mark all read
            </Button>
          )}
        </div>

        <div className="max-h-96 overflow-y-auto">
          {loading && notifications.length === 0 ? (
            <div className="flex items-center justify-center py-8" role="status" aria-label="Loading notifications">
              <div className="size-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
            </div>
          ) : groups.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 gap-2">
              <BellOff className="size-8 text-muted-foreground" aria-hidden />
              <p className="text-sm text-muted-foreground">No notifications</p>
            </div>
          ) : (
            <ul className="divide-y" aria-labelledby="notifications-heading">
              {groups.map((g) => {
                const n = g.latest
                const count = g.items.length
                return (
                  <li key={g.key} className="flex items-start gap-1 hover:bg-muted/50 transition-colors">
                    <button
                      type="button"
                      onClick={() => void handleActivate(g)}
                      className="flex flex-1 min-w-0 items-start gap-3 px-4 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      aria-label={`${g.unread > 0 ? 'Unread: ' : ''}${n.title}${count > 1 ? `, ${count} times` : ''}. ${n.message}`}
                    >
                      <span className="pt-1.5 shrink-0" aria-hidden>
                        <span className={`block size-2 rounded-full ${g.unread > 0 ? 'bg-orange-500' : ''}`} />
                      </span>
                      <span className="pt-0.5">
                        <TypeIcon type={n.type} />
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className={`flex items-center gap-2 text-sm leading-tight ${g.unread > 0 ? 'font-semibold' : 'font-medium text-muted-foreground'}`}>
                          <span className="truncate">{n.title}</span>
                          {count > 1 && (
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                              ×{count}
                            </span>
                          )}
                        </span>
                        <span className="block text-xs text-muted-foreground mt-0.5 leading-tight line-clamp-2">{n.message}</span>
                        <span className="block text-[10px] text-muted-foreground/70 mt-1">
                          {formatRelativeTime(n.createdAt)}
                          {count > 1 && ` · ${count} alerts since ${formatRelativeTime(g.items[count - 1].createdAt)}`}
                        </span>
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 mt-2 me-2 text-muted-foreground hover:text-red-500"
                      onClick={() => void handleDeleteGroup(g)}
                      aria-label={count > 1 ? `Delete ${count} notifications: ${n.title}` : `Delete notification: ${n.title}`}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
        {notifications.length >= 50 && (
          <p className="border-t px-4 py-2 text-center text-[11px] text-muted-foreground">Showing your 50 most recent notifications.</p>
        )}
      </PopoverContent>
    </Popover>
  )
}
