import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh, extractTokenFromHeader } from '@/lib/auth'
import { logAudit } from '@/lib/audit'

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ keyId: string }> }
) {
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

    const { keyId } = await params

    // Scoped to the caller: someone else's key answers 404 exactly like a
    // key that does not exist, so ids cannot be probed.
    const apiKey = await db.apiKey.findFirst({
      where: { id: keyId, userId: decoded.userId },
    })

    if (!apiKey) {
      return NextResponse.json(
        { error: 'API key not found' },
        { status: 404 }
      )
    }

    const keyName = apiKey.name
    const keyPrefix = apiKey.prefix

    await db.apiKey.deleteMany({
      where: { id: keyId, userId: decoded.userId },
    })

    // Audit API key deletion
    await logAudit({
      userId: decoded.userId,
      action: 'api_key.delete',
      resource: 'api_key',
      resourceId: keyId,
      req: request,
      metadata: {
        name: keyName,
        prefix: keyPrefix,
      },
    })

    return NextResponse.json({ message: 'API key deleted successfully' })
  } catch (error) {
    console.error('Delete API key error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
