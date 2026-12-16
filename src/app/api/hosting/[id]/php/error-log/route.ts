import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { authenticateRequest } from '@/lib/auth'
import { requireProjectAccess } from '@/lib/project-access'
import { rateLimit } from '@/lib/rate-limit'
import { clampLines, cleanQuery, logDownloadName, MAX_DOWNLOAD_LINES } from '@/lib/php-error-log'
import { readPhpErrorLog, PhpErrorLogError } from '@/lib/vps/php-error-log'

/**
 * PHP error log of a website (lib/php-error-log, lib/vps/php-error-log)
 * ====================================================================
 *
 *   GET /api/hosting/[id]/php/error-log?lines=200&q=fatal
 *       → { source, lines[], matched, lineLimit, query, fetchedAt, note }
 *   GET /api/hosting/[id]/php/error-log?download=1[&q=…]
 *       → text/plain attachment, up to 5000 lines
 *
 * Only this website's own log: the path and the container come from its
 * project row, never from the request. Lines are stripped of ANSI colour
 * codes and control characters. Permission: view (like the container logs).
 * Each read opens an SSH session, so it is rate limited per user.
 */
const READ_RATE = { limit: 30, windowMs: 60_000 }

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const decoded = await authenticateRequest(request)
    if (!decoded) return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
    const { id } = await params
    const access = await requireProjectAccess(decoded, id, 'view')
    if (!access.ok) return access.response

    const limited = rateLimit({ key: `php-error-log:${decoded.userId}`, ...READ_RATE })
    if (!limited.success) {
      const retryAfter = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000))
      return NextResponse.json(
        { error: 'The log was refreshed too often. Wait a moment and try again.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      )
    }

    const url = new URL(request.url)
    const download = url.searchParams.get('download') === '1'
    const query = cleanQuery(url.searchParams.get('q'))
    const lines = download ? MAX_DOWNLOAD_LINES : clampLines(url.searchParams.get('lines'))
    const log = await readPhpErrorLog(id, { lines, query })

    if (download) {
      const project = await db.project.findUnique({ where: { id }, select: { slug: true } })
      const name = logDownloadName(project?.slug || 'site', new Date())
      const body = log.lines.length ? log.lines.join('\n') + '\n' : ''
      return new NextResponse(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="${name}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    return NextResponse.json(log, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof PhpErrorLogError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    console.error('PHP error log GET error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
