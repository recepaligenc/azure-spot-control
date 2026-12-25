/**
 * THE SIX PATHS THAT CREATE A CONNECTION OR A DOMAIN, WITH THE SETTING ON 2 (OSS-P2-005 wave 4 step 2, criteria 5-7).
 * Not proven safe: each is refused and nothing is written. Proven safe: each writes generation 2.
 */
jest.mock('../../azure/ownership-names', () => ({ ...jest.requireActual('../../azure/ownership-names'), NEW_CONNECTION_GENERATION: 2 }));
jest.mock('../mt-domains/challenge', () => ({ ...jest.requireActual('../mt-domains/challenge'), NEW_DOMAIN_GENERATION: 2 }));

import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AllowedNames, usableGeneration, type UsableNames } from '../../azure/ownership-names';
import { CryptoService } from '../../crypto/crypto.service';
import { API_DB_USER } from '../../mongo/api-login';
import { MtAccountsService } from '../mt-accounts/mt-accounts.service';
import { CloudConnectionsService } from '../mt-cloud-connections/cloud-connections.service';
import { MtDomainsService } from '../mt-domains/mt-domains.service';
import { fakeAccounts, fakeAudit, FakeDomainRegistry, FakeDomainsStore, FakeHostRegistryGlobal, FakeResolver, fakeVms } from '../mt-domains/test-fakes';
import { InProcessDomainEvents } from '../mt-domains/domain-events';
import { ExpressConnectService, expressPreviewV3 } from '../mt-onboarding/express-connect.service';
import type { ExpressAttemptDoc } from '../mt-onboarding/express-attempt.repo';
import type { OrgContext } from '../org.service';
import { NewNamesGuard, NewNamesNotReady, type NewNamesEvidence } from './new-names.guard';

const ctx: OrgContext = { orgId: 'org', userId: 'admin', role: 'org-admin', subtreeIds: ['org'] };
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', SUB = '11111111-2222-3333-4444-555555555555', CLIENT = '99999999-8888-7777-6666-555555555555';
const PRINCIPAL = 'eeeeeeee-1111-2222-3333-444444444444', SCOPE = `/subscriptions/${SUB}/resourceGroups/rg`;
const actor = { userId: 'admin', session: 'browser', kind: 'app' as const };
const env = { ...process.env };
let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  Object.assign(process.env, { EXPRESS_CLIENT_ID: CLIENT, EXPRESS_CLIENT_SECRET: 'fixture', EXPRESS_CODE_REDIRECT_URI: 'https://app.test/code',
    EXPRESS_CONSENT_REDIRECT_URI: 'https://app.test/consent', EXPRESS_HANDOFF_CODE_REDIRECT_URI: 'https://app.test/handoff', SECRETS_KEY: randomBytes(32).toString('base64') });
});
afterEach(() => { process.env = { ...env }; warn.mockRestore(); });

type Db = { login: string | null; loginGeneration: unknown };
const SAFE: Db = { login: API_DB_USER, loginGeneration: 2 };
const NOT_SAFE: Array<[string, Db]> = [['no mark', { login: API_DB_USER, loginGeneration: null }], ['the old login', { login: 'idlezero_api', loginGeneration: 2 }]];
function guardFor(db: Db, tables: number[] | null = [1, 2]) {
  const evidence = { database: jest.fn(async () => db), awsNamesTables: jest.fn(async () => tables) };
  return { evidence, guard: new NewNamesGuard(evidence as NewNamesEvidence) };
}

function clouds(guard?: NewNamesGuard) {
  const repo = { list: async () => [], newId: () => 'cc' + '1'.repeat(24), insert: jest.fn(async (_c: OrgContext, _doc: Record<string, never>) => undefined) };
  const audit = { append: jest.fn(async () => undefined) };
  const assertion = { configured: () => true, issuer: () => 'https://gateway.test/oidc/cloud', publicJwks: () => ({ keys: [] }), bindingAvailable: () => true, defaultBinding: () => ({ kid: 'k', jwkThumbprint: 't', verifiedAt: null, source: 'created' }) };
  const service = new CloudConnectionsService(repo as never, {} as never, { configured: () => true, vendorPrincipal: () => 'arn:aws:iam::987654321098:role/vendor' } as never,
    assertion as never, {} as never, audit as never, {} as never, guard);
  return { service, repo, audit };
}
function manual(guard?: NewNamesGuard) {
  const repo = { create: jest.fn(async (_c: OrgContext, data: object, _names: UsableNames) => ({ _id: 'a1', orgId: 'org', createdAt: new Date(), ...data })) };
  const vault = { configured: true, write: jest.fn(async () => undefined), destroy: jest.fn(), read: jest.fn() };
  const service = new MtAccountsService(repo as never, { append: jest.fn(async () => undefined) } as never, new CryptoService(), vault as never,
    undefined, undefined, undefined, undefined, undefined, undefined, guard);
  const create = () => service.create(ctx, { name: 'manual', subscriptionId: SUB, azureTenantId: TENANT, clientId: CLIENT, clientSecret: 'fixture-secret', secretExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() });
  return { create, repo, vault };
}
function domains(guard?: NewNamesGuard) {
  const store = new FakeDomainsStore();
  const service = new MtDomainsService(store as never, new FakeDomainRegistry() as never, new FakeHostRegistryGlobal() as never, new FakeResolver() as never,
    new InProcessDomainEvents() as never, fakeAudit() as never, fakeAccounts({ org: ['acct'] }) as never, fakeVms({ org: [] }) as never,
    { hmacKey: 'a-server-side-hmac-key-at-least-32-bytes-long-xx', ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => 1_000, newId: () => 'd1' },
    { getByHost: async () => null } as never, undefined, guard);
  return { register: () => service.register(ctx, { domain: 'acme.dev', accountId: 'acct' }), docs: store.repo('org')._domains.docs };
}

/** The guided Azure setup. `doc` is the stored attempt a grant or "Finish setup" works on. */
function guided(guard?: NewNamesGuard, over: Partial<ExpressAttemptDoc> = {}, saved: object | null = null) {
  const names = over.nameGeneration ?? 2;
  const doc = { _id: 'attempt', orgId: 'org', schemaVersion: 2, accountId: null, pendingAccount: { name: 'acme' }, state: 'granting', generation: 1, nameGeneration: names,
    consentedTenantId: TENANT, selectedSubscriptionId: SUB, scope: SCOPE, preview: expressPreviewV3({ tenantId: TENANT, clientId: CLIENT, subscriptionId: SUB, scope: SCOPE, names }),
    expiresAt: new Date(Date.now() + 3_600_000), operation: null, azureToken: {}, startedAt: new Date(), updatedAt: new Date(), evidence: null, failureReason: null, ...over } as ExpressAttemptDoc;
  const attempts = {
    get: jest.fn(async () => doc),
    create: jest.fn(async (_c: OrgContext, target: { nameGeneration: UsableNames }) => ({ ...doc, _id: 'new', ...target, nameGeneration: usableGeneration(target.nameGeneration),
      state: 'not-started', operation: null, scope: null, preview: null, consentedTenantId: null }) as ExpressAttemptDoc),
    patchLive: jest.fn(async (_c: OrgContext, _id: string, _s: string, patch: object) => ({ ...doc, _id: 'new', operation: null, ...patch }) as ExpressAttemptDoc),
    reserveResume: jest.fn(async () => doc), completeResume: jest.fn(async () => true), releaseResume: jest.fn(), supersedeResume: jest.fn(),
  };
  const operation = { owner: 'o', status: 'running', journal: [], cancellationRequested: false, leaseUntil: new Date(Date.now() + 120_000) };
  const operations = { claim: jest.fn(async () => ({ ...doc, operation })), checkpoint: jest.fn(), fail: jest.fn(), releaseUnstarted: jest.fn(),
    complete: jest.fn(async (..._args: unknown[]) => ({ ...doc, state: 'granted' })) };
  const accounts = { get: jest.fn(async () => saved), findExpressForScope: jest.fn(async () => null), findExpressCreateConflict: jest.fn(async () => null), expressProviderReadiness: jest.fn(async () => ({})) };
  const arm = { grantReadiness: () => 'ready' as const, discover: jest.fn(), grant: jest.fn(async (..._args: unknown[]) => ({ v: 1 as const, scope: SCOPE, roleDefinitionId: 'role', assignmentId: 'grant', verifiedAt: new Date().toISOString() })) };
  const leases = { claim: jest.fn(async () => ({ key: 'k', owner: 'o', epoch: 1 })), assertHeld: jest.fn(), releaseQuietly: jest.fn() };
  const service = new ExpressConnectService(attempts as never, {} as never, accounts as never, { issue: jest.fn() } as never, {} as never, { toTenantId: async (t: string) => t } as never,
    arm as never, {} as never, { ready: true, encrypt: (s: string) => s, decrypt: (s: string) => s } as never, operations as never, undefined, { principalIdFor: async () => PRINCIPAL } as never,
    { append: jest.fn(async () => undefined) } as never, undefined, undefined, leases as never, guard);
  return { service, doc, attempts, operations, arm, leases };
}
const stopped = { state: 'partial', failureReason: 'assignment-refused', preview: null } as unknown as Partial<ExpressAttemptDoc>;
const aws = { provider: 'aws' as const, name: 'One', accountId: '123456789012', regions: ['eu-west-1'] };
const gcp = { provider: 'gcp' as const, name: 'Google', projectId: 'customer-project', projectNumber: '123456789012' };

/** Each path: run it, and list every store it could have written to. */
const PATHS: Array<[string, (g?: NewNamesGuard) => { run: () => Promise<unknown>; untouched: () => void }]> = [
  ['guided Azure setup', (g) => { const h = guided(g); return { run: () => h.service.start(ctx, { pendingAccount: { name: 'acme' } }, actor),
    untouched: () => { expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.attempts.patchLive).not.toHaveBeenCalled(); } }; }],
  ['"Finish setup"', (g) => { const h = guided(g, stopped); return { run: () => h.service.resumeSetup(ctx, 'attempt', actor),
    untouched: () => { expect(h.attempts.reserveResume).not.toHaveBeenCalled(); expect(h.attempts.create).not.toHaveBeenCalled(); expect(h.attempts.patchLive).not.toHaveBeenCalled(); } }; }],
  ['manual Azure account', (g) => { const h = manual(g); return { run: h.create,
    untouched: () => { expect(h.vault.write).not.toHaveBeenCalled(); expect(h.repo.create).not.toHaveBeenCalled(); } }; }],
  ['AWS connection', (g) => { const h = clouds(g); return { run: () => h.service.create(ctx, aws), untouched: () => { expect(h.repo.insert).not.toHaveBeenCalled(); expect(h.audit.append).not.toHaveBeenCalled(); } }; }],
  ['GCP connection', (g) => { const h = clouds(g); return { run: () => h.service.create(ctx, gcp), untouched: () => { expect(h.repo.insert).not.toHaveBeenCalled(); expect(h.audit.append).not.toHaveBeenCalled(); } }; }],
  ['domain', (g) => { const h = domains(g); return { run: h.register, untouched: () => { expect(h.docs.size).toBe(0); } }; }],
];

describe.each(PATHS)('%s', (_name, make) => {
  it.each(NOT_SAFE)('is refused with %s, and nothing is written', async (_state, db) => {
    const h = make(guardFor(db).guard);
    await expect(h.run()).rejects.toBeInstanceOf(NewNamesNotReady);
    h.untouched();
  });
  it('is refused when the guard is missing, and nothing is written', async () => {
    const h = make(undefined);
    await expect(h.run()).rejects.toBeInstanceOf(NewNamesNotReady);
    h.untouched();
  });
});

describe('proven safe: the IdleZero names are written', () => {
  it('guided Azure setup and "Finish setup"', async () => {
    const start = guided(guardFor(SAFE).guard);
    await start.service.start(ctx, { pendingAccount: { name: 'acme' } }, actor);
    expect(start.attempts.create.mock.calls[0][1].nameGeneration).toBeInstanceOf(AllowedNames);
    const resume = guided(guardFor(SAFE).guard, stopped);
    await resume.service.resumeSetup(ctx, 'attempt', actor);
    expect(resume.attempts.reserveResume).toHaveBeenCalledTimes(1);
    expect(resume.attempts.create.mock.calls[0][1].nameGeneration).toBeInstanceOf(AllowedNames);
  });

  it('"Finish setup" of a generation-1 setup stays generation 1 and needs no proof', async () => {
    const { guard, evidence } = guardFor(NOT_SAFE[0][1]);
    const h = guided(guard, { ...stopped, nameGeneration: 1 });
    await h.service.resumeSetup(ctx, 'attempt', actor);
    expect(h.attempts.create.mock.calls[0][1].nameGeneration).toBe(1);
    expect(evidence.database).not.toHaveBeenCalled();
  });

  it('a saved Azure account that is connected again keeps its own names, and generation 1 needs no proof (criterion 8)', async () => {
    const saved = (code: string) => ({ _id: 'acct', orgId: 'org', name: 'acme', source: 'express-app', connectRoute: 'express', azureTenantId: TENANT, subscriptionId: SUB,
      scopeRg: 'rg', spOrgNonce: code, credentialGeneration: 1, expressCredential: { v: 1, clientId: CLIENT, principalId: PRINCIPAL } });
    const old = guardFor(NOT_SAFE[0][1]);
    const first = guided(old.guard, {}, saved('n' + 'a'.repeat(24)));
    await first.service.start(ctx, { accountId: 'acct' }, actor);
    expect(first.attempts.create.mock.calls[0][1].nameGeneration).toBe(1);
    expect(old.evidence.database).not.toHaveBeenCalled();
    const second = guided(guardFor(SAFE).guard, {}, saved('i' + 'a'.repeat(24)));
    await second.service.start(ctx, { accountId: 'acct' }, actor);
    expect(second.attempts.create.mock.calls[0][1].nameGeneration).toBeInstanceOf(AllowedNames);
  });

  it('manual Azure account', async () => {
    const h = manual(guardFor(SAFE).guard);
    await h.create();
    expect(h.vault.write).toHaveBeenCalledTimes(1);
    expect(h.repo.create.mock.calls[0][2]).toBeInstanceOf(AllowedNames);
  });

  it('AWS and GCP', async () => {
    const h = clouds(guardFor(SAFE).guard);
    await h.service.create(ctx, aws); await h.service.create(ctx, gcp);
    const [a, g] = h.repo.insert.mock.calls.map((c) => c[1] as unknown as { aws: { ownershipNonce: string; roleArn: string }; gcp: { serviceAccount: string } });
    expect(a.aws.ownershipNonce).toMatch(/^i[0-9a-f]{24}$/);
    expect(a.aws.roleArn).toMatch(/^arn:aws:iam::123456789012:role\/idlezero-/);
    expect(g.gcp.serviceAccount).toMatch(/^idlezero-inv-/);
  });

  it('domain', async () => {
    const h = domains(guardFor(SAFE).guard);
    await h.register();
    expect([...h.docs.values()]).toEqual([expect.objectContaining({ nameGeneration: 2 })]);
  });
});

describe('an AWS service without the second table (criterion 6)', () => {
  it.each([['without the field', null], ['with table 1 only', [1]]])('%s: AWS is refused, the others are not', async (_name, tables) => {
    const h = clouds(guardFor(SAFE, tables).guard);
    await expect(h.service.create(ctx, aws)).rejects.toMatchObject({ response: { message: expect.stringMatching(/AWS service needs an update/) } });
    expect(h.repo.insert).not.toHaveBeenCalled();
    await expect(h.service.create(ctx, gcp)).resolves.toBeDefined();
    await expect(domains(guardFor(SAFE, tables).guard).register()).resolves.toBeDefined();
    await expect(manual(guardFor(SAFE, tables).guard).create()).resolves.toBeDefined();
  });
});

describe('the grant of a stored generation-2 setup asks again', () => {
  it('refused before the first role write: nothing is claimed', async () => {
    const h = guided(guardFor(NOT_SAFE[0][1]).guard);
    await expect(h.service.grant(ctx, 'attempt', h.doc.preview!.digest)).rejects.toBeInstanceOf(NewNamesNotReady);
    expect(h.operations.claim).not.toHaveBeenCalled(); expect(h.leases.claim).not.toHaveBeenCalled(); expect(h.arm.grant).not.toHaveBeenCalled();
  });

  it('refused after the roles, before the account record: no account, and the setup says why', async () => {
    const { guard, evidence } = guardFor(SAFE);
    const h = guided(guard);
    h.arm.grant.mockImplementationOnce(async () => {
      evidence.database.mockResolvedValue(NOT_SAFE[0][1]); // somebody went back to the old logins during the grant
      return { v: 1 as const, scope: SCOPE, roleDefinitionId: 'role', assignmentId: 'grant', verifiedAt: new Date().toISOString() };
    });
    await h.service.grant(ctx, 'attempt', h.doc.preview!.digest);
    expect(h.operations.complete).not.toHaveBeenCalled();
    expect(h.operations.fail).toHaveBeenCalledWith(ctx, 'attempt', 'o', true, 'names-not-ready');
    expect(h.leases.releaseQuietly).toHaveBeenCalledTimes(1);
  });

  it('allowed: the roles and the account record use generation 2', async () => {
    const h = guided(guardFor(SAFE).guard);
    await h.service.grant(ctx, 'attempt', h.doc.preview!.digest);
    expect(h.arm.grant.mock.calls[0][5]).toBe(2);
    expect(h.operations.complete.mock.calls[0][6]).toBeInstanceOf(AllowedNames);
  });
});
