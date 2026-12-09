/**
 * POST /api/admin/team/actions — SUPER ADMIN ONLY, login session only.
 *
 *   { action: 'invite', email, role: 'admin' | 'super_admin' }
 *       Creates a single-use invitation (hashed token, 72 h) and emails the
 *       link. When the mail could not be delivered the link is returned once,
 *       for the super admin to hand over themselves.
 *   { action: 'revoke_invitation', invitationId, reason }
 *   { action: 'remove_access', userId, reason }
 *       Role back to "user", every session ended, API keys deleted. Never
 *       yourself, never the last super admin.
 *
 * Role changes use PATCH /api/admin/users/[id]/role; suspension PATCH
 * /api/admin/users; 2FA reset POST /api/admin/customers/[id]/actions.
 * Every action is audited.
 */
import { NextResponse } from 'next/server'
import { requireSuperAdminRole } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { createOperatorInvitation, removeOperatorAccess, revokeOperatorInvitation, TeamError } from '@/lib/operator-team'

export async function POST(request: Request) {
  const admin = await requireSuperAdminRole(request)
  if (!admin) return NextResponse.json({ error: 'Super admin access required' }, { status: 403 })
  if (admin.impersonatedBy) return NextResponse.json({ error: 'Not available during support access' }, { status: 403 })
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>

  try {
    switch (body.action) {
      case 'invite': {
        const r = await createOperatorInvitation({ inviterId: admin.userId, email: body.email, role: body.role })
        await logAudit({
          userId: admin.userId,
          action: 'admin.operator_invited',
          resource: 'operator_invitation',
          resourceId: r.invitation.id,
          req: request,
          metadata: { email: r.invitation.email, role: r.invitation.role, emailSent: r.emailSent, expiresAt: r.invitation.expiresAt.toISOString() },
        })
        return NextResponse.json({
          success: true,
          message: r.emailSent ? `Invitation sent to ${r.invitation.email}.` : `Invitation created for ${r.invitation.email}, but the email could not be sent. Copy the link below and give it to them yourself.`,
          invitation: { id: r.invitation.id, email: r.invitation.email, role: r.invitation.role, expiresAt: r.invitation.expiresAt.toISOString() },
          emailSent: r.emailSent,
          // Only when nobody else could deliver it; shown once, never stored.
          ...(r.emailSent ? {} : { inviteUrl: r.url }),
        })
      }
      case 'revoke_invitation': {
        const r = await revokeOperatorInvitation({ invitationId: body.invitationId, reason: body.reason })
        await logAudit({
          userId: admin.userId,
          action: 'admin.operator_invitation_revoked',
          resource: 'operator_invitation',
          resourceId: r.invitation.id,
          req: request,
          metadata: { email: r.invitation.email, role: r.invitation.role, reason: r.reason },
        })
        return NextResponse.json({ success: true, message: r.message })
      }
      case 'remove_access': {
        const r = await removeOperatorAccess({ actorId: admin.userId, userId: body.userId, reason: body.reason })
        await logAudit({
          userId: admin.userId,
          action: 'admin.operator_access_removed',
          resource: 'user',
          resourceId: r.target.id,
          req: request,
          metadata: { targetEmail: r.target.email, previousRole: r.previousRole, reason: r.reason, apiKeysRevoked: r.apiKeysRevoked },
        })
        return NextResponse.json({ success: true, message: r.message })
      }
      default:
        return NextResponse.json({ error: 'action must be invite, revoke_invitation or remove_access' }, { status: 400 })
    }
  } catch (error) {
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
    console.error('[admin/team/actions] failed:', error)
    return NextResponse.json({ error: 'The action failed. Nothing was changed.' }, { status: 500 })
  }
}
