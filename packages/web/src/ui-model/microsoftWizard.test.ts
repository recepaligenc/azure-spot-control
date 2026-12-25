import { describe, expect, it } from 'vitest';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
import { canRepairMicrosoftCost, matchesMicrosoftAccount, microsoftAccessChecks, microsoftAccessReady, microsoftAccountScope } from './microsoftWizard';

const account: MtAccount = { id: 'account-one', cloud: 'azure', source: 'express-app', name: 'Work Azure', identity: 'Microsoft application', health: 'healthy', healthDetail: 'Healthy', tier: 'power', azureTenantId: 'TENANT', subscriptionId: 'SUB', scopeRg: 'Production', healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' };
const preview = { v: 2 as const, tenantId: 'tenant', clientId: 'client', scope: '/subscriptions/sub/resourceGroups/production', costScope: '/subscriptions/sub', machineActions: [], costActions: [], digest: 'digest' };
const attempt: ExpressConnectAttemptV1 = { v: 2, attemptId: 'attempt-one', orgId: 'org', accountId: account.id, state: 'granting', pendingExchange: null, failureReason: null, handoffId: null, evidence: null, consentedTenantId: 'tenant', scope: preview.scope, preview, startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z' };

describe('existing Microsoft account reconfirmation scope', () => {
  it('keeps exact account identity and compares Azure tenant/scope IDs without case changes creating a new target', () => {
    const expected = microsoftAccountScope(account)!;
    expect(expected).toEqual({ accountId: 'account-one', tenantId: 'TENANT', subscriptionId: 'SUB', scope: '/subscriptions/SUB/resourceGroups/Production' });
    expect(matchesMicrosoftAccount(attempt, expected)).toBe(true);
    expect(microsoftAccountScope({ ...account, scopeRg: undefined })?.scope).toBe('/subscriptions/SUB');
  });
  it.each([
    { accountId: 'other' }, { accountId: 'ACCOUNT-ONE' }, { consentedTenantId: 'other' },
    { scope: '/subscriptions/other/resourceGroups/production' },
    { scope: '/subscriptions/sub' }, { preview: null },
    { preview: { ...preview, tenantId: 'other' } },
    { preview: { ...preview, scope: '/subscriptions/sub/resourceGroups/another' } },
    { preview: { ...preview, costScope: '/subscriptions/sub/resourceGroups/production' } },
  ])('rejects changed identity or an unconfirmed machine/cost scope: %j', changes => {
    expect(matchesMicrosoftAccount({ ...attempt, ...changes }, microsoftAccountScope(account)!)).toBe(false);
  });
  it.each([{ cloud: 'aws' as const }, { azureTenantId: undefined }, { subscriptionId: undefined }])('cannot reconstruct a missing/non-Azure target: %j', changes => {
    expect(microsoftAccountScope({ ...account, ...changes })).toBeNull();
  });
});

describe('Microsoft access evidence', () => {
  it('keeps a prior permission refusal distinct from its temporary provider wait', () => {
    const row = { ...account, source: 'express-app' as const, lastCostError: 'Azure denied cost permission', lastCostErrorCategory: 'forbidden' as const, lastCostRetryAt: '2099-01-01T00:00:00Z' };
    expect(microsoftAccessChecks(row)[2]).toMatchObject({ ok: false, failed: true, detail: 'Azure denied cost permission' });
    expect(canRepairMicrosoftCost(row)).toBe(true);
    expect(canRepairMicrosoftCost({ ...row, source: 'sp-secret' })).toBe(false);
    expect(canRepairMicrosoftCost({ ...row, subscriptionId: undefined })).toBe(false);
    expect(canRepairMicrosoftCost({ ...row, lastCostErrorCategory: 'unauthorized' })).toBe(false);
    expect(canRepairMicrosoftCost({ ...row, lastCostErrorCategory: 'transient' })).toBe(false);
  });
  it('does not promote a stored account or coarse healthy flag without runtime proof', () => {
    const unchecked = { ...account, lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null };
    expect(microsoftAccessReady(unchecked)).toBe(false);
    expect(microsoftAccessChecks(unchecked).map(check => check.ok)).toEqual([false, false, false]);
  });
  it.each(['token-error', 'secret-expired'] as const)('current %s invalidates prior successful machine and cost timestamps', healthStatus => {
    const row = { ...account, healthStatus, healthDetail: 'Current sign-in refused' };
    expect(microsoftAccessChecks(row).map(check => check.ok)).toEqual([false, false, false]);
    expect(microsoftAccessChecks(row)[0]).toMatchObject({ failed: true, detail: 'Current sign-in refused' });
  });
  it('shows a current machine refusal without erasing independent sign-in/cost evidence', () => {
    const checks = microsoftAccessChecks({ ...account, healthStatus: 'role-blocked', lastRoleError: 'Azure denied the selected scope' });
    expect(checks.map(check => check.ok)).toEqual([true, false, true]);
    expect(checks[1]).toMatchObject({ failed: true, detail: 'Azure denied the selected scope' });
  });
  it('missing cost proof keeps the overall result incomplete while verified machine access stays usable', () => {
    expect(microsoftAccessChecks({ ...account, lastCostOkAt: null }).map(check => check.ok)).toEqual([true, true, false]);
    expect(microsoftAccessReady({ ...account, lastCostOkAt: null })).toBe(false);
    expect(microsoftAccessReady(account)).toBe(true);
  });
});
