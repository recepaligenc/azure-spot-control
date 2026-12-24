import type { AccountDoc } from '../repos/accounts.repo';
import { bindExpressAccount, boundExpressScope, expressAccountBindingFilter, matchesExpressAccount } from './express-account-binding';

const tenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', subscription = '11111111-2222-3333-4444-555555555555';
const client = '99999999-8888-7777-6666-555555555555', principal = 'eeeeeeee-1111-2222-3333-444444444444';
const account = (): AccountDoc => ({ _id: 'saved', orgId: 'org', source: 'express-app', connectRoute: 'express',
  name: 'Saved connection', azureTenantId: tenant, subscriptionId: subscription, scopeRg: 'original', spClientId: client,
  expressCredential: { v: 1, clientId: client, principalId: principal, credentialRef: 'vault:fixture' },
  credentialGeneration: 4, isDefault: false, spOrgNonce: 'nonce', createdAt: new Date() });

it('binds only saved Azure identity, scope and generation; neither display name nor credentials enter the snapshot', () => {
  const row = account(), binding = bindExpressAccount(row)!;
  expect(boundExpressScope(binding)).toBe(`/subscriptions/${subscription}/resourceGroups/original`);
  expect(JSON.stringify(binding)).not.toMatch(/nonce|vault|Saved connection|credentialRef/);
  expect(matchesExpressAccount(binding, { ...row, name: 'Renamed' })).toBe(true);
  expect(expressAccountBindingFilter(binding)).toMatchObject({ _id: row._id, orgId: row.orgId,
    source: 'express-app', scopeRg: 'original', 'expressCredential.principalId': principal, credentialGeneration: 4 });
});

it.each(['source', 'org', 'tenant', 'subscription', 'scope', 'client', 'principal', 'generation', 'provider', 'removed'] as const)('refuses a changed %s', field => {
    const row = account(), binding = bindExpressAccount(row)!;
    if (field === 'source') row.source = 'sp-secret';
    if (field === 'org') row.orgId = 'other';
    if (field === 'tenant') row.azureTenantId = subscription;
    if (field === 'subscription') row.subscriptionId = tenant;
    if (field === 'scope') row.scopeRg = null;
    if (field === 'client') row.expressCredential!.clientId = principal;
    if (field === 'principal') row.expressCredential!.principalId = client;
    if (field === 'generation') row.credentialGeneration = 5;
    if (field === 'provider') row.provider = 'aws';
    expect(matchesExpressAccount(binding, field === 'removed' ? null : row)).toBe(false);
  });

it('treats Azure ID casing consistently while retaining exact stored values for transaction comparison', () => {
  const row = account(), binding = bindExpressAccount(row)!;
  row.azureTenantId = row.azureTenantId.toUpperCase(); row.scopeRg = 'ORIGINAL';
  row.expressCredential!.principalId = principal.toUpperCase();
  expect(matchesExpressAccount(binding, row)).toBe(true);
  expect(expressAccountBindingFilter(binding).scopeRg).toBe('original');
});

it('accepts legacy absent generation and subscription-wide scope without inventing a scope', () => {
  const row = account(); delete row.credentialGeneration; delete row.scopeRg;
  const binding = bindExpressAccount(row)!;
  expect(binding).toMatchObject({ credentialGeneration: null, scopeRg: null });
  expect(boundExpressScope(binding)).toBe(`/subscriptions/${subscription}`);
  expect(matchesExpressAccount(binding, row)).toBe(true);
});

it.each([-1, Number.NaN, 1.1])('rejects invalid credential generation %s', credentialGeneration => {
  expect(bindExpressAccount({ ...account(), credentialGeneration })).toBeNull();
});

it('refuses malformed or conflicting app identity rather than normalizing it into another target', () => {
  const row = account(); row.spClientId = principal;
  expect(bindExpressAccount(row)).toBeNull();
  row.spClientId = client; row.scopeRg = '../other';
  expect(bindExpressAccount(row)).toBeNull();
});
