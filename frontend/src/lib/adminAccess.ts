// Display-only admin gating helpers. The backend enforces every permission.

export const ORGANIZATION_MEMBERSHIP_REQUIRED_ERROR = 'Forbidden: organization membership required';

export const ORGANIZATION_MEMBERSHIP_REQUIRED_MESSAGE =
  'Your admin account is not assigned to an organization yet. Ask a super admin to add you.';

/** True when the ID token's `cognito:groups` claim contains `superadmin`. */
export function isSuperAdminFromClaims(payload: Record<string, unknown> | undefined | null): boolean {
  const groups = payload?.['cognito:groups'];
  if (Array.isArray(groups)) return groups.includes('superadmin');
  return typeof groups === 'string' && groups.split(',').map(g => g.trim()).includes('superadmin');
}

export function isOrganizationMembershipRequiredError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(ORGANIZATION_MEMBERSHIP_REQUIRED_ERROR);
}
