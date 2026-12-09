/**
 * Role helpers shared by the client and the server.
 *
 * "Operator" = someone who runs the platform (admin or super admin), as
 * opposed to a customer (user / client). Every place that decides "is this
 * person staff?" should ask here, so a new operator role cannot be missed in
 * one spot (dashboard-layout once checked `role === 'admin'` only and treated
 * super admins as customers).
 *
 * NOTE: on the server the role must come from the database (requireAdminRole /
 * verifyTokenFresh), never from a token claim or the request body. These
 * helpers only classify a role string you already trust.
 */
export const OPERATOR_ROLES = ['admin', 'super_admin'] as const
export type OperatorRole = (typeof OPERATOR_ROLES)[number]

export function isOperator(role: string | null | undefined): role is OperatorRole {
  return role === 'admin' || role === 'super_admin'
}

export function isSuperAdmin(role: string | null | undefined): boolean {
  return role === 'super_admin'
}

/** Human label for a role, for badges and audit lines. */
export function roleLabel(role: string | null | undefined): string {
  switch (role) {
    case 'super_admin':
      return 'Super admin'
    case 'admin':
      return 'Admin'
    case 'client':
      return 'Client'
    case 'user':
    case undefined:
    case null:
    case '':
      return 'Customer'
    default:
      return role.charAt(0).toUpperCase() + role.slice(1)
  }
}
