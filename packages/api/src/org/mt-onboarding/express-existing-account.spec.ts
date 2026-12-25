import { HttpException } from '@nestjs/common';
import type { AccountDoc } from '../repos/accounts.repo';
import type { OrgContext } from '../org.service';
import type { ExpressAttemptDoc } from './express-attempt.repo';
import { ExpressConnectService, expressPreviewV3, isResumable } from './express-connect.service';
import { retainedBeyondCurrent } from './express-role-definition';
import { ExpressAccountNameTaken, ExpressGrantOperationRepo } from './express-grant-operation.repo';
import { bindExpressAccount } from './express-account-binding';

const tenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', subscription = '11111111-2222-3333-4444-555555555555';
const client = '99999999-8888-7777-6666-555555555555', principal = 'eeeeeeee-1111-2222-3333-444444444444';
const scope = `/subscriptions/${subscription}/resourceGroups/original`;
const ctx = { orgId: 'org', userId: 'admin', role: 'org-admin' } as OrgContext;
const actor = { userId: 'admin', session: 'browser', kind: 'app' as const };
const env = { ...process.env };
beforeEach(() => Object.assign(process.env, { EXPRESS_CLIENT_ID: client, EXPRESS_CLIENT_SECRET: 'fixture',
  EXPRESS_CODE_REDIRECT_URI: 'https://app.test/code', EXPRESS_CONSENT_REDIRECT_URI: 'https://app.test/consent',
  EXPRESS_HANDOFF_CODE_REDIRECT_URI: 'https://app.test/handoff' }));
afterEach(() => { process.env = { ...env }; });
function account(): AccountDoc {
  return { _id: 'saved', orgId: ctx.orgId, name: 'Existing', source: 'express-app', connectRoute: 'express',
    azureTenantId: tenant, subscriptionId: subscription, scopeRg: 'original', spClientId: client,
    expressCredential: { v: 1, clientId: client, principalId: principal, credentialRef: 'vault:fixture' },
    credentialGeneration: 3, isDefault: false, spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa', createdAt: new Date() };
}
function harness() {
  const row = account();
  // the saved account has no recorded manifest → v1 → its preview discloses what the older roles still grant
  const preview = expressPreviewV3({ tenantId: tenant, clientId: client, subscriptionId: subscription, scope, retained: retainedBeyondCurrent() });
  const doc = { _id: 'attempt', orgId: ctx.orgId, schemaVersion: 2, accountId: row._id, accountBinding: bindExpressAccount(row)!,
    state: 'granting', generation: 1, consentedTenantId: tenant, selectedSubscriptionId: subscription, scope,
    expiresAt: new Date(Date.now() + 3600000), preview,
    operation: null, azureToken: {}, pendingAccount: null, discovery: { visibleResourceGroups: ['original', 'other'] },
    startedAt: new Date(), updatedAt: new Date(), evidence: null, failureReason: null,
  } as ExpressAttemptDoc;
  const accounts = { get: jest.fn(async () => row as AccountDoc | null), findExpressCreateConflict: jest.fn(async () => null),
    expressProviderReadiness: jest.fn(async () => ({})) };
  const attempts = { get: jest.fn(async () => doc), create: jest.fn(async (_ctx, target) => {
    Object.assign(doc, target, { state: 'not-started', consentedTenantId: null, scope: null, preview: null }); return doc;
  }), patchLive: jest.fn(async (_ctx, _id, _state, patch) => { Object.assign(doc, patch); return doc; }) };
  const operation = { owner: 'lease', status: 'running', journal: [], cancellationRequested: false, leaseUntil: new Date(Date.now() + 120_000) };
  const operations = { claim: jest.fn(async () => ({ ...doc, operation })), checkpoint: jest.fn(),
    complete: jest.fn(async () => ({ ...doc, state: 'granted' })), fail: jest.fn(), releaseUnstarted: jest.fn() };
  const entry = { key: 'grant', assignmentId: 'grant', principalId: principal, scope, roleDefinitionId: 'role',
    stage: 'planned' as const, ownership: 'unknown' as const, at: new Date().toISOString() };
  const arm = { grantReadiness: () => 'ready' as const, discover: jest.fn(), grant: jest.fn(async (_org, _id, _scope, progress) => {
    await progress(entry, true); return { v: 1 as const, scope, roleDefinitionId: 'role', assignmentId: 'grant', verifiedAt: new Date().toISOString() };
  }) };
  const broker = { principalIdFor: jest.fn(async () => principal) };
  const oauth = { issue: jest.fn() };
  const leases = { claim: jest.fn(async (_c: unknown, key: string, _a: string, owner: string) => ({ key, owner, epoch: 1 })),
    assertHeld: jest.fn(async () => undefined), releaseQuietly: jest.fn(async () => undefined) };
  const service = new ExpressConnectService(attempts as never, {} as never, accounts as never, oauth as never, {} as never,
    { toTenantId: async (t: string) => t } as never, arm, {} as never, { ready: true, encrypt: (s: string) => s } as never,
    operations as never, undefined, broker as never, undefined, undefined, undefined, leases as never);
  return { row, doc, accounts, attempts, operations, arm, broker, service, oauth, entry, leases };
}

it('snapshots the server account at start and publishes neither binding nor saved principal', async () => {
  const h = harness(), expected = bindExpressAccount(h.row);
  const result = await h.service.start(ctx, { accountId: h.row._id, accountBinding: { principalId: 'injected' } } as never, actor);
  expect(h.attempts.create).toHaveBeenCalledWith(ctx, { accountId: h.row._id, accountBinding: expected, nameGeneration: 1 });
  expect(result).toHaveProperty('authorizationUrl');
  expect(JSON.stringify(result)).not.toContain('accountBinding'); expect(JSON.stringify(result)).not.toContain(principal);
});

it.each(['wif', 'sp-secret', 'sp-cert'] as const)('does not replace an unrelated %s account through Express repair', async source => {
  const h = harness(); h.row.source = source;
  await expect(h.service.start(ctx, { accountId: h.row._id }, actor)).rejects.toThrow('Only the saved Express');
  expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.oauth.issue).not.toHaveBeenCalled();
});

it('refuses a legacy unbound attempt before discovery, preview or grant/claim', async () => {
  const h = harness(); delete h.doc.accountBinding;
  await expect(h.service.discover(ctx, h.doc._id)).rejects.toThrow('Restart permission setup');
  await expect(h.service.chooseScope(ctx, h.doc._id, scope)).rejects.toThrow('Restart permission setup');
  await expect(h.service.grant(ctx, h.doc._id, h.doc.preview!.digest)).rejects.toThrow('Restart permission setup');
  expect(h.arm.discover).not.toHaveBeenCalled(); expect(h.attempts.patchLive).not.toHaveBeenCalled();
  expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
});

it('GRANT-1 SCOPE=RG: a WHOLE-SUBSCRIPTION express account is told to connect again with a resource group — no preview, no grant', async () => {
  const h = harness(); h.row.scopeRg = null;
  h.doc.accountBinding = bindExpressAccount(h.row)!;
  const wide = `/subscriptions/${subscription}`;
  Object.assign(h.doc, { scope: wide, discovery: { visibleResourceGroups: [] } });
  await expect(h.service.chooseScope(ctx, h.doc._id, wide)).rejects.toThrow(/connect again and choose a resource group/);
  await expect(h.service.grant(ctx, h.doc._id, h.doc.preview!.digest)).rejects.toThrow(/inside one resource group only/);
  expect(h.attempts.patchLive).not.toHaveBeenCalled();
  expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
});

it('GRANT-1: re-authorizing a v1 account discloses what its older roles still grant; a v2 account and a new connection do not', async () => {
  const h = harness();
  const v1 = await h.service.chooseScope(ctx, h.doc._id, scope);
  expect((v1.preview as unknown as { retainedBeyondCurrent: string[] }).retainedBeyondCurrent).toEqual(['Microsoft.Consumption/usageDetails/read']);
  h.row.expressManifest = { version: 2, digest: 'd', installedAt: new Date(), principalId: principal, scope, credentialGeneration: h.row.credentialGeneration! };
  h.doc.preview = null;
  const v2 = await h.service.chooseScope(ctx, h.doc._id, scope);
  expect((v2.preview as unknown as { retainedBeyondCurrent: string[] }).retainedBeyondCurrent).toEqual([]);
  expect(expressPreviewV3({ tenantId: tenant, clientId: client, subscriptionId: subscription, scope }).retainedBeyondCurrent).toEqual([]);
});

it('GRANT-1: a TAKEN-OVER attempt stays resumable (the other setup may fail); a SUPERSEDED one — connection read as saved — does not', () => {
  const base = { state: 'recovery-required' as const, schemaVersion: 2, scope, consentedTenantId: tenant, operation: null, resumedBy: null, resumeLeaseUntil: null };
  expect(isResumable({ ...base, failureReason: null } as never)).toBe(true);
  expect(isResumable({ ...base, failureReason: 'taken-over' } as never)).toBe(true);
  expect(isResumable({ ...base, failureReason: 'superseded' } as never)).toBe(false);
});

it('API-F-002: a NAME-TAKEN attempt is not resumable — a resume would carry the same taken name', () => {
  const base = { state: 'recovery-required' as const, schemaVersion: 2, scope, consentedTenantId: tenant, operation: null, resumedBy: null, resumeLeaseUntil: null };
  expect(isResumable({ ...base, failureReason: 'name-taken' } as never)).toBe(false);
});

it('pins discovery and rejects a different or wider machine scope before preview', async () => {
  const h = harness();
  await expect(h.service.discover(ctx, h.doc._id, tenant)).rejects.toThrow('saved subscription');
  for (const changedScope of [`/subscriptions/${subscription}`, `/subscriptions/${subscription}/resourceGroups/other`]) {
    await expect(h.service.chooseScope(ctx, h.doc._id, changedScope)).rejects.toThrow('Restart permission setup');
  }
  expect(h.attempts.patchLive).not.toHaveBeenCalled(); expect(h.arm.discover).not.toHaveBeenCalled();
});

it.each(['source', 'tenant', 'subscription', 'scope', 'client', 'principal', 'generation', 'removed'] as const)('refuses changed %s before claim or Azure credentials', async field => {
    const h = harness();
    if (field === 'source') h.row.source = 'sp-secret';
    if (field === 'tenant') h.row.azureTenantId = subscription;
    if (field === 'subscription') h.row.subscriptionId = tenant;
    if (field === 'scope') h.row.scopeRg = 'other';
    if (field === 'client') h.row.expressCredential!.clientId = tenant;
    if (field === 'principal') h.row.expressCredential!.principalId = tenant;
    if (field === 'generation') h.row.credentialGeneration = 4;
    if (field === 'removed') h.accounts.get.mockResolvedValue(null);
    await expect(h.service.grant(ctx, h.doc._id, h.doc.preview!.digest)).rejects.toBeInstanceOf(HttpException);
    expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.broker.principalIdFor).not.toHaveBeenCalled();
    expect(h.arm.grant).not.toHaveBeenCalled();
  });

it('refuses a newly resolved different principal before invoking the ARM adapter', async () => {
  const h = harness(); h.broker.principalIdFor.mockResolvedValue(client);
  await h.service.grant(ctx, h.doc._id, h.doc.preview!.digest);
  expect(h.arm.grant).not.toHaveBeenCalled(); expect(h.operations.complete).not.toHaveBeenCalled();
  expect(h.operations.fail).toHaveBeenCalledTimes(1);
});

it('checks the saved identity again before each adapter write checkpoint', async () => {
  const h = harness(); let writes = 0;
  h.arm.grant.mockImplementation(async (_org, _id, _scope, progress) => {
    await progress(h.entry, true); writes++;
    await progress({ ...h.entry, stage: 'definition-written' }, false);
    h.row.scopeRg = 'changed-during-grant';
    await progress(h.entry, true); writes++;
    throw new Error('unreachable');
  });
  await h.service.grant(ctx, h.doc._id, h.doc.preview!.digest);
  expect(writes).toBe(1); expect(h.operations.checkpoint).toHaveBeenCalledTimes(2);
  expect(h.operations.complete).not.toHaveBeenCalled(); expect(h.operations.fail).toHaveBeenCalledTimes(1);
});

it('reauthorizes a stable existing account without new-account conflict checks', async () => {
  const h = harness();
  expect((await h.service.grant(ctx, h.doc._id, h.doc.preview!.digest)).state).toBe('granted');
  expect(h.accounts.findExpressCreateConflict).not.toHaveBeenCalled(); expect(h.operations.checkpoint).toHaveBeenCalledTimes(1);
});

describe('completion transaction target fence', () => {
  function completion() {
    const h = harness();
    const accounts = { findOne: jest.fn(async () => h.row), findOneAndUpdate: jest.fn(async () => ({ ...h.row, credentialGeneration: 4 })), updateOne: jest.fn() };
    const attempts = { findOneAndUpdate: jest.fn(async () => ({ ...h.doc, state: 'granted' })) };
    const store = { for: () => ({ collection: (name: string) => name === 'accounts' ? accounts : attempts }) };
    const repo = new ExpressGrantOperationRepo(store as never, { withTransaction: async (fn: (s: unknown) => unknown) => fn('session') } as never);
    const evidence = { v: 1 as const, scope, roleDefinitionId: 'role', assignmentId: 'grant', verifiedAt: new Date().toISOString() };
    return { ...h, accounts, attempts, repo, evidence };
  }
  it('rejects changed identity before committing any attempt/account update', async () => {
    const h = completion(); h.row.expressCredential!.principalId = client;
    await expect(h.repo.complete(ctx, h.doc, 'owner', h.evidence, h.row.expressCredential!)).rejects.toThrow('target changed');
    expect(h.attempts.findOneAndUpdate).not.toHaveBeenCalled(); expect(h.accounts.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it('preserves original scope and fences source/identity/generation in the account update', async () => {
    const h = completion(); await h.repo.complete(ctx, h.doc, 'owner', h.evidence, h.row.expressCredential!);
    const [filter, update, options] = h.accounts.findOneAndUpdate.mock.calls[0] as unknown as [Record<string, unknown>, { $set: Record<string, unknown> }, unknown];
    expect(filter).toMatchObject({ _id: 'saved', orgId: ctx.orgId, scopeRg: 'original', source: 'express-app',
      credentialGeneration: 3, 'expressCredential.principalId': principal, 'expressCredential.clientId': client });
    expect(update.$set).toMatchObject({ scopeRg: 'original', credentialGeneration: 4 }); expect(options).toMatchObject({ session: 'session' });
  });
  it('a NEW account whose name was taken after the setup-start check (the name_1 duplicate) fails as ExpressAccountNameTaken (API-F-002)', async () => {
    const h = completion();
    const doc = { ...h.doc, accountId: '', accountBinding: undefined, pendingAccount: { name: 'Existing' } } as ExpressAttemptDoc;
    const duplicate = Object.assign(new Error('E11000 duplicate key error collection: accounts index: name_1 dup key'), { code: 11000, keyPattern: { name: 1 } });
    Object.assign(h.accounts, { find: jest.fn(() => ({ project: () => ({ toArray: async () => [] }) })), insertOne: jest.fn(async () => { throw duplicate; }) });
    await expect(h.repo.complete(ctx, doc, 'owner', h.evidence, h.row.expressCredential!)).rejects.toBeInstanceOf(ExpressAccountNameTaken);
  });
});
