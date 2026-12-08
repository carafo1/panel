import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { verifyTokenFresh } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { createNotification } from '@/lib/notifications'

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ teamId: string; memberId: string }> }
) {
  try {
    const { teamId, memberId } = await params
    const authHeader = req.headers.get('authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const token = authHeader.split(' ')[1]
    const payload = await verifyTokenFresh(token)
    if (!payload) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'A JSON body is required' },
        { status: 400 }
      )
    }
    const { role } = body

    if (!role || !['admin', 'developer', 'viewer'].includes(role)) {
      return NextResponse.json({ error: 'Valid role is required (admin, developer, viewer)' }, { status: 400 })
    }

    // Check if user is team owner. Non-members: 404, like a missing team.
    const team = await db.team.findUnique({ where: { id: teamId } })
    const callerMember = team
      ? await db.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: payload.userId } } })
      : null
    if (!team || (!callerMember && team.ownerId !== payload.userId)) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 })
    }

    if (team.ownerId !== payload.userId) {
      return NextResponse.json({ error: 'Only the team owner can change roles' }, { status: 403 })
    }

    // Don't allow changing the owner's role
    // Scoped to THIS team: a member id from another team must not be
    // reachable through a team the caller owns or administers.
    const member = await db.teamMember.findFirst({ where: { id: memberId, teamId } })
    if (!member) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 })
    }

    if (member.role === 'owner') {
      return NextResponse.json({ error: 'Cannot change owner role' }, { status: 400 })
    }

    const updatedMember = await db.teamMember.update({
      where: { id: memberId },
      data: { role },
    })
    await logAudit({
      userId: payload.userId,
      action: 'team.member_role_change',
      resource: 'team',
      resourceId: teamId,
      req,
      metadata: { memberId, memberUserId: member.userId, from: member.role, to: role },
    })
    await createNotification({
      userId: member.userId,
      title: 'Team role changed',
      message: `Your role in the team ${team.name} is now ${role}.`,
      type: 'info',
      link: '/?tab=teams',
      category: 'team',
    }).catch(() => {})

    return NextResponse.json({ member: updatedMember })
  } catch (error) {
    console.error('Error updating team member:', error)
    return NextResponse.json({ error: 'Failed to update team member' }, { status: 500 })
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ teamId: string; memberId: string }> }
) {
  try {
    const { teamId, memberId } = await params
    const authHeader = req.headers.get('authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const token = authHeader.split(' ')[1]
    const payload = await verifyTokenFresh(token)
    if (!payload) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }

    // Check permissions: owner/admin can remove others, any member can remove themselves.
    // Non-members get 404 for the team, before anything about the member is revealed.
    const team = await db.team.findUnique({ where: { id: teamId } })
    const requesterMember = team
      ? await db.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: payload.userId } } })
      : null
    if (!team || (!requesterMember && team.ownerId !== payload.userId)) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 })
    }

    // Scoped to THIS team: a member id from another team must not be
    // reachable through a team the caller owns or administers.
    const member = await db.teamMember.findFirst({ where: { id: memberId, teamId } })
    if (!member) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 })
    }

    const isOwner = team.ownerId === payload.userId
    const isAdmin = requesterMember?.role === 'admin'
    const isSelf = member.userId === payload.userId

    if (!isOwner && !isAdmin && !isSelf) {
      return NextResponse.json({ error: 'Not authorized to remove this member' }, { status: 403 })
    }

    // Don't allow removing the owner
    if (member.role === 'owner') {
      return NextResponse.json({ error: 'Cannot remove team owner' }, { status: 400 })
    }

    // An admin may remove developers/viewers, not another admin (owner only).
    if (isAdmin && !isOwner && !isSelf && member.role === 'admin') {
      return NextResponse.json({ error: 'Only the team owner can remove an admin' }, { status: 403 })
    }

    await db.teamMember.delete({ where: { id: memberId } })
    await logAudit({
      userId: payload.userId,
      action: isSelf ? 'team.member_leave' : 'team.member_remove',
      resource: 'team',
      resourceId: teamId,
      req,
      metadata: { memberId, memberUserId: member.userId, role: member.role },
    })
    if (!isSelf) {
      await createNotification({
        userId: member.userId,
        title: 'Removed from team',
        message: `You were removed from the team ${team.name}.`,
        type: 'info',
        link: '/?tab=teams',
        category: 'team',
      }).catch(() => {})
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error removing team member:', error)
    return NextResponse.json({ error: 'Failed to remove team member' }, { status: 500 })
  }
}
