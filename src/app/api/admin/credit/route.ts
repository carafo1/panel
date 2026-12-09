import { NextResponse } from 'next/server'
import { verifyToken, extractTokenFromHeader, requireAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { db } from '@/lib/db'
import { adjustCredit, applyCreditToInvoice, getCreditHistory } from '@/lib/credit'
import { validateManualCreditAdjustment, claimCreditAdjustment } from '@/lib/credit-rules'

/** Admin wallet / credit-balance management. */
async function requireAdmin(request: Request): Promise<{
  decoded: { userId: string; email: string; role: string }
} | null> {
  // SECURITY: role comes from the database, not the 7-day token — see
  // verifyTokenFresh. Also rejects suspended/closed accounts.
  const decoded = await requireAdminRole(request)
  return decoded ? { decoded } : null
}

/**
 * GET /api/admin/credit            → customers with a balance
 * GET /api/admin/credit?userId=... → that customer's balance + history
 */
export async function GET(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (!auth) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
    }
    const { searchParams } = new URL(request.url)
    const userId = searchParams.get('userId')

    if (userId) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true, creditBalance: true, creditCurrency: true },
      })
      if (!user) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }
      const history = await getCreditHistory(userId, 100)
      return NextResponse.json({ user, history })
    }

    const users = await db.user.findMany({
      where: { creditBalance: { not: 0 } },
      select: { id: true, name: true, email: true, creditBalance: true, creditCurrency: true },
      orderBy: { creditBalance: 'desc' },
      take: 200,
    })
    // Per currency: a sum across currencies is not a number anyone can use.
    const byCurrency: Record<string, number> = {}
    for (const u of users) {
      const c = (u.creditCurrency || 'USD').toUpperCase()
      byCurrency[c] = Math.round(((byCurrency[c] || 0) + (u.creditBalance || 0)) * 100) / 100
    }
    return NextResponse.json({
      users,
      outstandingCreditByCurrency: byCurrency,
    })
  } catch (error) {
    console.error('[admin/credit] GET failed:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * POST /api/admin/credit
 * Body: { userId, amount, description? }          → add/remove credit
 *   or: { invoiceId, action: "apply" }            → spend balance on an invoice
 *
 * A negative `amount` removes credit; the ledger refuses to overdraw.
 */
export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request)
    if (!auth) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
    }
    const body = (await request.json().catch(() => ({}))) as {
      userId?: string
      amount?: number
      description?: string
      invoiceId?: string
      action?: string
      reason?: string
      currency?: string
      idempotencyKey?: string
    }

    // Apply existing balance to an invoice
    if (body.action === 'apply' && body.invoiceId) {
      const result = await applyCreditToInvoice({
        invoiceId: body.invoiceId,
        adminUserId: auth.decoded.userId,
      })
      if (!result.success) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }
      await logAudit({
        userId: auth.decoded.userId,
        action: 'credit.apply',
        resource: 'invoice',
        resourceId: body.invoiceId,
        req: request,
        metadata: { applied: result.applied },
      }).catch(() => {})
      return NextResponse.json({
        success: true,
        applied: result.applied,
        balance: result.balance,
        message: result.applied
          ? `Applied ${result.applied.toFixed(2)} from the customer's balance.`
          : 'Customer has no balance to apply.',
      })
    }

    // Add / remove credit
    if (!body.userId || typeof body.userId !== 'string' || body.amount === undefined) {
      return NextResponse.json(
        { error: 'userId and amount are required' },
        { status: 400 }
      )
    }
    // `reason` is the field; `description` is the older name for it.
    const checked = validateManualCreditAdjustment({
      amount: body.amount,
      reason: body.reason ?? body.description,
      currency: body.currency,
    })
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 })
    }
    const { amount, reason, currency } = checked
    const idem = request.headers.get('idempotency-key') || body.idempotencyKey || null
    const claim = await claimCreditAdjustment({
      adminUserId: auth.decoded.userId,
      userId: body.userId,
      amount,
      idempotencyKey: idem,
    })
    if (!claim.ok) {
      return NextResponse.json({ error: claim.error, code: 'DUPLICATE_ADJUSTMENT' }, { status: 409 })
    }
    const result = await adjustCredit({
      userId: body.userId,
      amount,
      type: amount > 0 ? 'topup' : 'adjustment',
      description: reason,
      adminUserId: auth.decoded.userId,
      currency,
    }).catch((err) => {
      claim.release()
      throw err
    })
    if (!result.success) {
      claim.release()
      return NextResponse.json({ error: result.error }, { status: 400 })
    }

    await logAudit({
      userId: auth.decoded.userId,
      action: amount > 0 ? 'credit.add' : 'credit.remove',
      resource: 'user',
      resourceId: body.userId,
      req: request,
      metadata: { amount, currency: currency ?? null, balance: result.balance, reason, idempotencyKey: idem },
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      balance: result.balance,
      message: `Balance is now ${(result.balance ?? 0).toFixed(2)}.`,
    })
  } catch (error) {
    console.error('[admin/credit] POST failed:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
