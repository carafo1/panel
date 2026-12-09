/**
 * GET /api/operator-invite/status — for a signed-in account: the operator
 * role it is still waiting for (invitation accepted, two-factor not on yet),
 * or { pendingRole: null }. Drives the "finish operator setup" banner.
 */
import { NextResponse } from 'next/server'
import { extractTokenFromHeader, verifyTokenFresh } from '@/lib/auth'
import { pendingOperatorSetup } from '@/lib/operator-team'

export async function GET(request: Request) {
  const token = extractTokenFromHeader(request.headers.get('Authorization'))
  const auth = token ? await verifyTokenFresh(token) : null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (auth.impersonatedBy) return NextResponse.json({ pendingRole: null })
  const pending = await pendingOperatorSetup(auth.userId).catch(() => null)
  return NextResponse.json({ pendingRole: pending?.role ?? null })
}
