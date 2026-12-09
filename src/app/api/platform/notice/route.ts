/**
 * GET /api/platform/notice — public: the maintenance banner customers see
 * (message, whether orders / sign-ups are paused, the support address).
 * Nothing else about the platform settings is exposed.
 */
import { NextResponse } from 'next/server'
import { publicNotice } from '@/lib/platform-settings'

export async function GET() {
  try {
    return NextResponse.json(await publicNotice(), { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return NextResponse.json({ maintenance: null })
  }
}
