import type { AccountDoc } from '../repos/accounts.repo';

/** Internal, server-created identity snapshot. Never supplied by the browser or published in the attempt view. */
export interface ExpressAccountBinding {
  v: 1;
  accountId: string;
  orgId: string;
  source: 'express-app';
  tenantId: string;
  subscriptionId: string;
  scopeRg: string | null;
  clientId: string;
  principalId: string;
  credentialGeneration: number | null;
}

const guid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

export function bindExpressAccount(account: AccountDoc): ExpressAccountBinding | null {
  const credential = account.expressCredential;
  const generation = account.credentialGeneration ?? null;
  const scopeRg = account.scopeRg ?? null;
  if (account.source !== 'express-app' || account.connectRoute !== 'express' || (account.provider != null && account.provider !== 'azure') || !account._id || !account.orgId
    || credential?.v !== 1 || !guid(account.azureTenantId) || !guid(account.subscriptionId)
    || !guid(credential.clientId) || !guid(credential.principalId)
    || (account.spClientId != null && (!guid(account.spClientId) || !same(account.spClientId, credential.clientId)))
    || (scopeRg !== null && (typeof scopeRg !== 'string' || !/^[A-Za-z0-9._()-]{1,90}$/.test(scopeRg)))
    || (generation !== null && (!Number.isSafeInteger(generation) || generation < 0))) return null;
  return { v: 1, accountId: account._id, orgId: account.orgId, source: 'express-app', tenantId: account.azureTenantId,
    subscriptionId: account.subscriptionId, scopeRg, clientId: credential.clientId,
    principalId: credential.principalId, credentialGeneration: generation };
}

export function matchesExpressAccount(binding: ExpressAccountBinding, account: AccountDoc | null): boolean {
  const current = account && bindExpressAccount(account);
  return !!current && binding.v === 1 && binding.source === 'express-app'
    && binding.accountId === current.accountId && binding.orgId === current.orgId
    && guid(binding.tenantId) && same(binding.tenantId, current.tenantId)
    && guid(binding.subscriptionId) && same(binding.subscriptionId, current.subscriptionId)
    && guid(binding.clientId) && same(binding.clientId, current.clientId)
    && guid(binding.principalId) && same(binding.principalId, current.principalId)
    && (binding.scopeRg === null ? current.scopeRg === null
      : typeof binding.scopeRg === 'string' && current.scopeRg !== null && same(binding.scopeRg, current.scopeRg))
    && binding.credentialGeneration === current.credentialGeneration;
}

export function boundExpressScope(binding: ExpressAccountBinding): string {
  return `/subscriptions/${binding.subscriptionId}${binding.scopeRg === null ? '' : `/resourceGroups/${binding.scopeRg}`}`;
}

/** Exact stored values fence the final transaction, including a target changed after the last Azure read. */
export function expressAccountBindingFilter(binding: ExpressAccountBinding) {
  return { _id: binding.accountId, orgId: binding.orgId, source: 'express-app' as const, connectRoute: 'express' as const,
    azureTenantId: binding.tenantId, subscriptionId: binding.subscriptionId, scopeRg: binding.scopeRg,
    'expressCredential.v': 1, 'expressCredential.clientId': binding.clientId,
    'expressCredential.principalId': binding.principalId, credentialGeneration: binding.credentialGeneration };
}
