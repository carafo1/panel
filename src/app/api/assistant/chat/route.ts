import { NextResponse } from 'next/server'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { db } from '@/lib/db'
import ZAI from 'z-ai-web-dev-sdk'
import fs from 'node:fs'
import Anthropic from '@anthropic-ai/sdk'
import { claudeReply, isClaudeConfigured } from '@/lib/ai-claude'
import path from 'node:path'
import { semanticSearch, isPgvectorEnabled } from '@/lib/embeddings'
import { rateLimit } from '@/lib/rate-limit'
import { developerToolsSummary } from '@/lib/developer-tools'
import { assistantSystemPrompt, isWordPressOnlyAccount } from '@/lib/assistant-prompt'
import {
  MAX_ASSISTANT_MESSAGE_CHARS,
  appendMessage,
  deleteSession,
  getHistory,
  humanizeAction,
  openSession,
} from '@/lib/assistant-sessions'

/** Messages per user per window (AI calls cost money; the offline helper is cheap but still DB work). */
const CHAT_RATE = { limit: 20, windowMs: 60 * 1000 }

/**
 * The system prompt depends on the account (lib/assistant-prompt): a
 * customer with only managed WordPress websites is never steered towards
 * deployments, CI/CD or GitHub.
 */
async function promptFor(decoded: { userId: string; role?: string | null; impersonatedBy?: string }) {
  const staff = (decoded.role === 'admin' || decoded.role === 'super_admin') && !decoded.impersonatedBy
  const summary = staff ? null : await developerToolsSummary(decoded.userId).catch(() => null)
  return { systemPrompt: assistantSystemPrompt(summary, { staff }), wordpressOnly: isWordPressOnlyAccount(summary, { staff }) }
}

/**
 * The AI SDK reads its credentials from a .z-ai-config file (project folder,
 * home folder or /etc). Production had none, so every message failed with
 * "Failed to generate response". Without it the assistant now says so and
 * still answers from the customer's own account data.
 */
function isAiConfigured(): boolean {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  return [path.join(process.cwd(), '.z-ai-config'), home && path.join(home, '.z-ai-config'), '/etc/.z-ai-config']
    .filter(Boolean)
    .some((p) => {
      try {
        return fs.statSync(p as string).isFile()
      } catch {
        return false
      }
    })
}

const NOT_CONFIGURED_NOTE =
  'I am a limited offline helper: AI answers are not switched on for this panel, so I cannot answer questions in my own words. ' +
  'For how-to questions, see the Help Center (Support → Help Center); for anything about your account, open a ticket under Support and our team will reply.'

/**
 * A useful reply without a language model: a plain-language summary of the
 * customer's own account, plus where to go next. Never the raw retrieval
 * context (similarity scores, audit action keys).
 */
function offlineReply(summary: string | null): string {
  if (!summary) return NOT_CONFIGURED_NOTE
  return `${NOT_CONFIGURED_NOTE}\n\nHere is a summary of your account:\n\n${summary}`
}

/** Is any AI provider configured? Exposed to the UI via GET. */
function aiConfigured(): boolean {
  return isClaudeConfigured() || isAiConfigured()
}

// Lazy-init ZAI singleton
let zaiInstance: Awaited<ReturnType<typeof ZAI.create>> | null = null

async function getZAI() {
  if (!zaiInstance) {
    zaiInstance = await ZAI.create()
  }
  return zaiInstance
}


// ── RAG: Decide whether to retrieve user context ─────────────────────────
// We only retrieve context for queries that are about the user's own data.
// General knowledge questions (e.g. "what is Docker?") skip retrieval.
const PERSONAL_QUERY_PATTERNS = [
  /\bmy\s+(projects?|deployments?|domains?|sites?|apps?|servers?|team|logs?|history|account|subscription|billing|plan)\b/i,
  /\b(what|which|show|list|find|status of|state of|how is|how many)\b.*\b(project|deployment|domain|site|app|server|team|user|payment|invoice)\b/i,
  /\b(recent|latest|last|failed|failing|running|stopped|error|broken)\b.*\b(project|deployment|build|app|site)\b/i,
  /\bwhat (did|happened|went wrong|failed)\b/i,
  /\bmy account\b/i,
  /\b(summarize|overview|summary)\b.*\b(account|projects?|deployments?|activity)\b/i,
]

function shouldRetrieveContext(query: string): boolean {
  return PERSONAL_QUERY_PATTERNS.some((p) => p.test(query))
}

// ── Retrieve user context via semantic search ────────────────────────────
async function retrieveUserContext(userId: string, query: string, wordpressOnly = false): Promise<string | null> {
  if (!shouldRetrieveContext(query)) return null

  try {
    const pgvectorReady = await isPgvectorEnabled()
    const results = await semanticSearch(userId, query, 8)

    if (results.length === 0) {
      // Fall back to a quick DB summary if semantic search returned nothing
      return await getUserSummary(userId, wordpressOnly)
    }

    const sections: string[] = []

    // Group results by table
    const projects = results.filter((r) => r.table === 'Project')
    const deployments = results.filter((r) => r.table === 'Deployment')
    const auditLogs = results.filter((r) => r.table === 'AuditLog')

    if (projects.length > 0) {
      sections.push('## Matching Projects')
      for (const p of projects) {
        const d = p.data as { name: string; description?: string; framework: string; status: string }
        sections.push(
          `- **${d.name}** (${d.framework}, status: ${d.status})${d.description ? ` — ${d.description}` : ''}  [similarity: ${((1 - p.score) * 100).toFixed(0)}%]`
        )
      }
    }

    if (deployments.length > 0 && wordpressOnly) {
      // WordPress runs are installs and settings changes: no branches,
      // commits or build logs to talk about.
      sections.push('\n## Matching installs and settings changes')
      for (const d of deployments) {
        const data = d.data as { status: string }
        sections.push(`- status: **${data.status}**  [similarity: ${((1 - d.score) * 100).toFixed(0)}%]`)
      }
    } else if (deployments.length > 0) {
      sections.push('\n## Matching Deployments')
      for (const d of deployments) {
        const data = d.data as { branch: string; status: string; commit?: string | null; buildLog?: string | null }
        const logSnippet = (data.buildLog ?? '').slice(0, 300)
        sections.push(
          `- Branch **${data.branch}** — status: **${data.status}**${data.commit ? ` (commit ${data.commit.slice(0, 7)})` : ''}  [similarity: ${((1 - d.score) * 100).toFixed(0)}%]`
        )
        if (logSnippet && data.status === 'failed') {
          sections.push(`  Build log snippet:\n  \`\`\`\n  ${logSnippet}\n  \`\`\``)
        }
      }
    }

    if (auditLogs.length > 0) {
      sections.push('\n## Matching Activity')
      for (const a of auditLogs.slice(0, 5)) {
        const data = a.data as { action: string; resource: string; status: string }
        sections.push(`- ${humanizeAction(data.action)} (${data.resource}) — ${data.status}`)
      }
    }

    const header = pgvectorReady
      ? '## User Context (retrieved via pgvector semantic search)'
      : '## User Context (retrieved via keyword search)'

    return header + '\n\n' + sections.join('\n')
  } catch (err) {
    console.error('[assistant] context retrieval failed:', err)
    return null  // fail open — let LLM respond without context
  }
}

// ── Quick summary fallback (when semantic search returns nothing) ────────
async function getUserSummary(userId: string, wordpressOnly = false): Promise<string | null> {
  try {
    const [projectCount, runningProjects, failedDeployments, recentLogs] = await Promise.all([
      db.project.count({ where: { userId } }),
      db.project.count({ where: { userId, status: 'running' } }),
      db.deployment.count({ where: { userId, status: 'failed' } }),
      db.auditLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { action: true, resource: true, status: true, createdAt: true },
      }),
    ])

    if (projectCount === 0 && recentLogs.length === 0) return null

    const lines: string[] = []
    lines.push(`- Websites: ${projectCount} (${runningProjects} running)`)
    lines.push(
      wordpressOnly
        ? `- Installs or settings changes that did not finish: ${failedDeployments}`
        : `- Failed deployments: ${failedDeployments}`
    )
    if (recentLogs.length > 0) {
      lines.push('- Recent activity:')
      for (const log of recentLogs) {
        const outcome = log.status === 'success' ? '' : ` (${log.status})`
        lines.push(`  - ${humanizeAction(log.action)}${outcome}, ${log.createdAt.toUTCString()}`)
      }
    }
    return lines.join('\n')
  } catch {
    return null
  }
}

// ── GET /api/assistant/chat ─────────────────────────────────────────────
/** Whether real AI answers are available, so the UI can describe itself honestly. */
export async function GET(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  if (!token) return NextResponse.json({ error: 'Authorization token required' }, { status: 401 })
  const decoded = await verifyTokenFresh(token)
  if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  return NextResponse.json({ aiAvailable: aiConfigured(), maxMessageLength: MAX_ASSISTANT_MESSAGE_CHARS })
}

// ── POST /api/assistant/chat ────────────────────────────────────────────
export async function POST(request: Request) {
  try {
    // Auth verification
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { message, sessionId: providedSessionId } = body as {
      message?: string
      sessionId?: string
    }

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return NextResponse.json(
        { error: 'Message is required' },
        { status: 400 }
      )
    }
    if (message.length > MAX_ASSISTANT_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `Messages can be up to ${MAX_ASSISTANT_MESSAGE_CHARS} characters.` },
        { status: 400 }
      )
    }
    if (providedSessionId !== undefined && typeof providedSessionId !== 'string') {
      return NextResponse.json({ error: 'Invalid session' }, { status: 400 })
    }

    const limited = rateLimit({ key: `assistant:${decoded.userId}`, ...CHAT_RATE })
    if (!limited.success) {
      const retryAfter = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))
      return NextResponse.json(
        { error: 'You are sending messages too quickly. Wait a moment and try again.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      )
    }

    // Open the caller's own session (or start one). Someone else's id is a 404.
    const { systemPrompt, wordpressOnly } = await promptFor(decoded)
    const opened = openSession(decoded.userId, providedSessionId || undefined, systemPrompt)
    if (!opened.ok) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
    }
    const sessionId = opened.sessionId
    appendMessage(decoded.userId, sessionId, { role: 'user', content: message.trim() })
    const stored = getHistory(decoded.userId, sessionId) ?? opened.history
    // history[0] is the system prompt: use the current one, so a session
    // that started before the account changed is not stuck with the old one.
    const history = stored.length ? [{ ...stored[0], content: systemPrompt }, ...stored.slice(1)] : stored

    // ── RAG: Retrieve relevant user data via semantic search ─────────────
    // For queries about "my projects", "deployments", "what failed", etc.,
    // we pull the user's actual data and inject it as context for the LLM.
    const userContext = await retrieveUserContext(decoded.userId, message, wordpressOnly)

    // Build the augmented message: prepend context to the latest user message
    const augmentedHistory = userContext
      ? [
          ...history.slice(0, -1),  // all messages except the latest user one
          {
            role: 'user' as const,
            content: `${userContext}\n\n---\n\nUser question: ${message.trim()}`,
          },
        ]
      : history

    // Call LLM — or, with no AI provider configured (or it failing), answer
    // honestly from the account data instead of returning an error.
    let aiResponse: string
    let aiAvailable = aiConfigured()
    if (isClaudeConfigured()) {
      try {
        // history[0] holds the system prompt (as an assistant turn for the
        // legacy SDK); Claude takes it as `system` and the turns after it.
        const turns = augmentedHistory.slice(1).map((m) => ({
          role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
          content: m.content,
        }))
        aiResponse =
          (await claudeReply(systemPrompt, turns)) ||
          offlineReply(await getUserSummary(decoded.userId, wordpressOnly))
      } catch (err) {
        // Log the status only: never the request, which holds account data.
        const status = err instanceof Anthropic.APIError ? err.status : undefined
        console.error('[assistant] Claude request failed:', status ?? (err instanceof Error ? err.name : 'error'))
        aiAvailable = false
        aiResponse = offlineReply(await getUserSummary(decoded.userId, wordpressOnly))
      }
    } else if (aiAvailable) {
      try {
        const zai = await getZAI()
        const completion = await zai.chat.completions.create({
          messages: augmentedHistory,
          thinking: { type: 'disabled' },
        })
        aiResponse = completion.choices?.[0]?.message?.content || 'Sorry, I could not generate a response. Please try again.'
      } catch (err) {
        console.error('[assistant] AI provider failed:', err instanceof Error ? err.message : err)
        aiAvailable = false
        aiResponse = offlineReply(await getUserSummary(decoded.userId, wordpressOnly))
      }
    } else {
      aiResponse = offlineReply(await getUserSummary(decoded.userId, wordpressOnly))
    }

    appendMessage(decoded.userId, sessionId, { role: 'assistant', content: aiResponse })

    return NextResponse.json({
      response: aiResponse,
      sessionId,
      aiAvailable,
    })
  } catch (error) {
    console.error('[Assistant API Error]', error)
    return NextResponse.json(
      { error: 'Failed to generate response' },
      { status: 500 }
    )
  }
}

// ── DELETE /api/assistant/chat ───────────────────────────────────────────
export async function DELETE(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization')
    const token = extractTokenFromHeader(authHeader)

    if (!token) {
      return NextResponse.json(
        { error: 'Authorization token required' },
        { status: 401 }
      )
    }

    const decoded = await verifyTokenFresh(token)
    if (!decoded) {
      return NextResponse.json(
        { error: 'Invalid or expired token' },
        { status: 401 }
      )
    }

    const { searchParams } = new URL(request.url)
    const sessionId = searchParams.get('sessionId')

    if (!sessionId || !deleteSession(decoded.userId, sessionId)) {
      // Unknown, expired, or someone else's: nothing of the caller's to delete.
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[Assistant API Error]', error)
    return NextResponse.json(
      { error: 'Failed to clear session' },
      { status: 500 }
    )
  }
}
