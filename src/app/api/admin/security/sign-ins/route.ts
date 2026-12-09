/**
 * GET /api/admin/security/sign-ins?days=7 — failed and blocked sign-ins, the
 * IPs behind them, accounts with repeated failures and recent two-factor
 * changes (operators, login session only).
 */
import { NextResponse } from 'next/server'
import { requireAdminRole } from '@/lib/auth'
import { signInSecurity } from '@/lib/operator-security'

export async function GET(request: Request) {
  const admin = await requireAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  try {
    const days = Number(new URL(request.url).searchParams.get('days')) || 7
    return NextResponse.json(await signInSecurity(days))
  } catch (error) {
    console.error('[admin/security/sign-ins] failed:', error)
    return NextResponse.json({ error: 'Could not load sign-in activity' }, { status: 500 })
  }
}
