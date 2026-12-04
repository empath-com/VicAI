import { describe, expect, it, vi } from 'vitest';
import { isOrganizationMembershipRequiredError, isSuperAdminFromClaims } from './adminAccess';

const request = vi.hoisted(() => vi.fn(async () => ({ user_email: 'a@b.c', organization_id: null })));
vi.mock('@/lib/api-client', () => ({ apiClient: { request } }));

import { assignUserOrganization } from '@/services/adminApiService';

describe('isSuperAdminFromClaims', () => {
  it('detects the superadmin group', () => {
    expect(isSuperAdminFromClaims({ 'cognito:groups': ['admin', 'superadmin'] })).toBe(true);
  });

  it.each([{ 'cognito:groups': ['admin'] }, {}, null, undefined])('is false without it (%j)', (claims) => {
    expect(isSuperAdminFromClaims(claims)).toBe(false);
  });
});

describe('isOrganizationMembershipRequiredError', () => {
  it('matches the backend 403 message only', () => {
    expect(isOrganizationMembershipRequiredError(new Error('Forbidden: organization membership required'))).toBe(true);
    expect(isOrganizationMembershipRequiredError(new Error('Forbidden: super admin required'))).toBe(false);
  });
});

describe('assignUserOrganization', () => {
  it('PUTs the email and organization, using null to clear', async () => {
    await assignUserOrganization('a@b.c', 'org-1');
    await assignUserOrganization('a@b.c', null);
    expect(request).toHaveBeenNthCalledWith(1, 'admin/user_organization', {
      method: 'PUT', body: { user_email: 'a@b.c', organization_id: 'org-1' },
    });
    expect(request).toHaveBeenNthCalledWith(2, 'admin/user_organization', {
      method: 'PUT', body: { user_email: 'a@b.c', organization_id: null },
    });
  });
});
