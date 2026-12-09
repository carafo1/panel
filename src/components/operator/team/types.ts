/** GET /api/admin/team (lib/operator-team listTeam). */
export interface Operator {
  id: string
  name: string
  email: string
  role: string
  status: string
  statusReason: string | null
  twoFactorEnabled: boolean
  createdAt: string
  lastSignInAt: string | null
  lastActiveAt: string | null
  activeSessions: number
  powersPaused: boolean
}

export interface OperatorInvite {
  id: string
  email: string
  role: string
  status: 'pending' | 'awaiting_2fa' | 'expired' | string
  invitedBy: { id: string; email: string; name: string } | null
  expiresAt: string
  acceptedAt: string | null
  createdAt: string
}

export interface TeamResponse {
  twoFactorRequired: boolean
  operators: Operator[]
  invitations: OperatorInvite[]
  viewer: { id: string; role: string }
}
