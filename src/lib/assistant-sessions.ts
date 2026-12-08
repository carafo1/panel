/**
 * In-memory AI assistant conversations, scoped to their owner.
 *
 * A session id used to be `${userId}-${Date.now()}`, and any caller that sent
 * an id could read, append to or delete that conversation. Ids are now
 * `${userId}:${randomUUID()}` (unguessable), and every access checks that the
 * stored owner is the caller.
 *
 * Process memory only: a restart forgets conversations, which is acceptable
 * for a helper chat. With more than one panel instance, a session lives on the
 * instance that created it.
 */
import crypto from 'crypto'

export const MAX_ASSISTANT_MESSAGE_CHARS = 4000
export const MAX_MESSAGES_PER_SESSION = 20
export const MAX_SESSIONS = 500
/** Sessions a single user may hold at once; the oldest is dropped beyond this. */
export const MAX_SESSIONS_PER_USER = 5

export interface ConversationMessage {
  role: 'assistant' | 'user'
  content: string
}

interface Session {
  userId: string
  history: ConversationMessage[]
  updatedAt: number
}

const sessions = new Map<string, Session>()

export function newSessionId(userId: string): string {
  return `${userId}:${crypto.randomUUID()}`
}

/** Shape check only; ownership is checked against the stored session. */
export function isWellFormedSessionId(userId: string, id: string): boolean {
  if (id.length > 200 || !id.startsWith(`${userId}:`)) return false
  return /^[0-9a-f-]{36}$/i.test(id.slice(userId.length + 1))
}

function evict(userId: string) {
  const mine = [...sessions.entries()].filter(([, s]) => s.userId === userId)
  if (mine.length >= MAX_SESSIONS_PER_USER) {
    mine.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    for (const [id] of mine.slice(0, mine.length - MAX_SESSIONS_PER_USER + 1)) sessions.delete(id)
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (!oldest) break
    sessions.delete(oldest)
  }
}

export type OpenResult =
  | { ok: true; sessionId: string; history: ConversationMessage[] }
  | { ok: false; status: 404 }

/**
 * Open the caller's session, or start one. A session id that is malformed or
 * belongs to someone else is refused with 404 (no hint that it exists). A
 * well-formed id of the caller's that is no longer in memory starts fresh.
 */
export function openSession(userId: string, sessionId: string | undefined, systemPrompt: string): OpenResult {
  if (sessionId) {
    if (!isWellFormedSessionId(userId, sessionId)) return { ok: false, status: 404 }
    const existing = sessions.get(sessionId)
    if (existing) {
      if (existing.userId !== userId) return { ok: false, status: 404 }
      existing.updatedAt = Date.now()
      return { ok: true, sessionId, history: existing.history }
    }
  }
  evict(userId)
  const id = sessionId ?? newSessionId(userId)
  const history: ConversationMessage[] = [{ role: 'assistant', content: systemPrompt }]
  sessions.set(id, { userId, history, updatedAt: Date.now() })
  return { ok: true, sessionId: id, history }
}

/** Append a message, keeping the system prompt and the latest turns. */
export function appendMessage(userId: string, sessionId: string, msg: ConversationMessage): boolean {
  const s = sessions.get(sessionId)
  if (!s || s.userId !== userId) return false
  s.history.push(msg)
  if (s.history.length > MAX_MESSAGES_PER_SESSION + 1) {
    s.history = [s.history[0], ...s.history.slice(-MAX_MESSAGES_PER_SESSION)]
  }
  s.updatedAt = Date.now()
  return true
}

export function getHistory(userId: string, sessionId: string): ConversationMessage[] | null {
  const s = sessions.get(sessionId)
  return s && s.userId === userId ? s.history : null
}

/** Delete the caller's session. Someone else's id is a no-op. */
export function deleteSession(userId: string, sessionId: string): boolean {
  const s = sessions.get(sessionId)
  if (!s || s.userId !== userId) return false
  sessions.delete(sessionId)
  return true
}

/** Test helper. */
export function _resetAssistantSessions() {
  sessions.clear()
}

/** "project.deploy" / "DOMAIN_RENEW" → "Project deploy" / "Domain renew". */
export function humanizeAction(action: string): string {
  const words = action
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[._:\-\s]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
  if (words.length === 0) return 'Activity'
  const text = words.join(' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}
