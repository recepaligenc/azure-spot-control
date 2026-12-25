import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
import { costVerifiedNow, roleVerifiedNow, signInOkNow } from './connectionState';

export const MICROSOFT_STEPS = ['Account', 'Resources', 'Permissions', 'Verify', 'Done'] as const;
export type MicrosoftWizardStep = 0 | 1 | 2 | 3 | 4;

export interface MicrosoftAccountScope {
  accountId: string;
  tenantId: string;
  subscriptionId: string;
  scope: string;
}

/** An existing account is reauthorized at its original scope; changing resources creates a new connection. */
export function microsoftAccountScope(account: MtAccount): MicrosoftAccountScope | null {
  if (account.cloud !== 'azure' || !account.azureTenantId || !account.subscriptionId) return null;
  return {
    accountId: account.id,
    tenantId: account.azureTenantId,
    subscriptionId: account.subscriptionId,
    scope: `/subscriptions/${account.subscriptionId}${account.scopeRg ? `/resourceGroups/${account.scopeRg}` : ''}`,
  };
}

/** A presentation guard, not an authorization boundary. Azure authorization remains on the server. */
export function matchesMicrosoftAccount(attempt: ExpressConnectAttemptV1, expected: MicrosoftAccountScope): boolean {
  const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  return attempt.accountId === expected.accountId
    && same(attempt.consentedTenantId, expected.tenantId)
    && same(attempt.scope, expected.scope)
    && same(attempt.preview?.tenantId, expected.tenantId)
    && same(attempt.preview?.scope, expected.scope)
    && same(attempt.preview?.costScope, `/subscriptions/${expected.subscriptionId}`);
}

export function microsoftAccessChecks(account: MtAccount) {
  const signedIn = signInOkNow(account);
  const signInFailed = account.healthStatus === 'token-error' || account.healthStatus === 'secret-expired';
  return [
    { key: 'sign-in', title: 'Application sign-in', ok: signedIn, failed: signInFailed,
      at: account.lastTokenOkAt, detail: signedIn ? 'The saved application identity can sign in.' : signInFailed ? account.healthDetail : 'Sign-in has not been verified.' },
    { key: 'machines', title: 'Machine access', ok: roleVerifiedNow(account), failed: signedIn && !!account.lastRoleError,
      at: account.lastRoleOkAt, detail: !signedIn ? 'A working application sign-in is needed to check this access.' : account.lastRoleError || (roleVerifiedNow(account) ? 'The selected machine scope is readable. Individual write operations are checked when used.' : 'Machine access has not been verified.') },
    { key: 'cost', title: 'Cost access', ok: costVerifiedNow(account), failed: signedIn && (!!account.lastCostError || account.lastCostRetryAt != null),
      at: account.lastCostOkAt, detail: !signedIn ? 'A working application sign-in is needed to check this access.' : account.lastCostError || (costVerifiedNow(account) ? 'Subscription cost data is accessible.' : 'Cost access has not been verified.') },
  ];
}

export function canRepairMicrosoftCost(account: MtAccount): boolean {
  return account.source === 'express-app' && account.lastCostErrorCategory === 'forbidden'
    && !!account.lastCostError && !!microsoftAccountScope(account);
}

export function microsoftAccessReady(account: MtAccount): boolean {
  return microsoftAccessChecks(account).every(check => check.ok);
}
