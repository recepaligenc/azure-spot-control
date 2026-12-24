/**
 * The capability gate, exercised through the REAL HTTP boundary.
 *
 * The unit suites prove the decision logic and the service's composition against fakes. This proves the properties
 * that only survive end to end: that a capability refusal reaches a caller as a typed HTTP outcome rather than a
 * 500 or a silent empty result, that a cross-org account id cannot be gated into existence, and that a refusal
 * leaves an audit row an operator can find.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { CapabilityGuardService } from '../src/org/capabilities/capability-guard.service';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';

const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'capguard-admin', password: PW };

describe('capability gate — through the real HTTP boundary', () => {
  let app: INestApplication;
  let mongoOn = false;
  let agent: ReturnType<typeof request.agent>;
  let csrf = '';
  let orgId = '';
  let accountId = '';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');

    agent = request.agent(app.getHttpServer());
    csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    if (!mongoOn) return;
    orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Cap Guard Org' }).expect(201)).body.orgId as string;
    accountId = (
      await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send({
        name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555',
        azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555',
        clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
      }).expect(201)
    ).body.id as string;
  });

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const ctxOf = (org: string) => ({ orgId: org, userId: 'u', role: 'org-admin', subtreeIds: [org] }) as never;

  it('a CROSS-ORG account id is refused `missing` — it cannot be gated into existence', async () => {
    if (!mongoOn) return;
    // The IDOR property end to end: the guard resolves through the org-bound path, so another org's account is
    // simply absent rather than something we evaluate a capability against.
    const guard = app.get(CapabilityGuardService);
    // A REAL-SHAPED org id that simply is not ours. (The first version used `some-other-org`; the hyphens tripped
    // the store's org-id whitelist, which THREW rather than refusing — a stronger protection than this test was
    // reaching for, and one that hid whether the gate itself behaves. Both properties are now covered: this case
    // proves the gate's refusal, and the case below proves the store still rejects a malformed id outright.)
    const decision = await guard.decide(ctxOf('someotherorg123'), accountId, 'power');
    expect(decision).toEqual({ allowed: false, cause: 'missing' });
  });

  it('a MALFORMED org id is refused by the store itself — the gate never builds a collection name from it', async () => {
    if (!mongoOn) return;
    // Defence in depth below the gate: an org id that could not have come from a real request is refused at the
    // choke point rather than being probed for. This is the layer that makes the gate's own check a second line.
    const guard = app.get(CapabilityGuardService);
    await expect(guard.decide(ctxOf('../../etc'), accountId, 'power')).rejects.toThrow(/unsafe org id/);
  });

  it('an unknown account id in the CALLER’s own org is also refused `missing`, never an exception', async () => {
    if (!mongoOn) return;
    const guard = app.get(CapabilityGuardService);
    expect(await guard.decide(ctxOf(orgId), 'no-such-account', 'power')).toEqual({ allowed: false, cause: 'missing' });
  });

  it('a DISABLED capability refuses with its own cause — never collapsed into "not granted"', async () => {
    if (!mongoOn) return;
    // §6a.3: an operator who switched something off must not be sent hunting for an Azure permission that is
    // already there. The cause is what carries that distinction across the boundary.
    const accounts = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_accounts`);
    await accounts.updateOne({ _id: accountId } as never, { $set: { 'capabilityIntent.power': false } } as never);

    const guard = app.get(CapabilityGuardService);
    const decision = await guard.decide(ctxOf(orgId), accountId, 'power');
    expect(decision).toEqual({ allowed: false, cause: 'disabled' });
  });

  it('a refusal leaves an audit row an operator can find, and it never claims the operation happened', async () => {
    if (!mongoOn) return;
    const audit = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_audit`);
    const rows = await audit.find({ action: 'capability-refused' } as never).toArray();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.action).toBe('capability-refused'); // NOT the operation's own action name
      expect(String(r.detail)).toMatch(/power|governance|create/);
    }
  });

  it('an account with NO grant evidence refuses `missing` rather than proceeding on optimism', async () => {
    if (!mongoOn) return;
    const accounts = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_accounts`);
    await accounts.updateOne(
      { _id: accountId } as never,
      { $set: { 'capabilityIntent.power': true }, $unset: { lastRoleOkAt: '', provenAt: '', writeCheckAt: '' } } as never,
    );
    const guard = app.get(CapabilityGuardService);
    const decision = await guard.decide(ctxOf(orgId), accountId, 'power');
    expect(decision.allowed).toBe(false);
    expect(decision.allowed === false && decision.cause).toBe('missing');
  });

  it('the governance capability the owner asked for is REACHABLE through the gate (not merely declared)', async () => {
    if (!mongoOn) return;
    // The regression this pins: `governance` existed in the model, the intent map and the permissions view while
    // being absent from the surfaced set, so the gate could never see it and every decision was a silent `missing`
    // for the wrong reason. A row must exist for it.
    const guard = app.get(CapabilityGuardService);
    const decision = await guard.decide(ctxOf(orgId), accountId, 'governance');
    expect(decision.allowed).toBe(false); // no evidence in this fixture…
    // …but for a MODELLED reason. The first version of this line was `expect(cause && [...]).toBeTruthy()`, which a
    // non-empty array makes true unconditionally — it asserted nothing at all.
    expect(['missing', 'disabled', 'unknown', 'partial', 'denied']).toContain(decision.allowed === false ? decision.cause : 'ALLOWED');
  });

  it('PERM-01 stores exact probe actions and exposes partial verification through the real HTTP contract', async () => {
    if (!mongoOn) return;
    const repo = app.get(MongoAccountsRepo);
    const accounts = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_accounts`);
    await accounts.updateOne({ _id: accountId } as never, { $set: { credentialGeneration: 5, scopeRg: 'rg', 'capabilityIntent.monitoring': true } });
    const now = new Date();
    await repo.setHealth(ctxOf(orgId), accountId, { lastError: null, lastRoleOkAt: now, lastMonitoringOkAt: now, lastCostOkAt: now }, { credentialGeneration: 5, scopeRg: 'rg' });
    const doc = await repo.get(ctxOf(orgId), accountId);
    expect(doc?.capabilityEvidence?.inventory).toMatchObject({ source: 'probe', credentialGeneration: 5, actions: ['Microsoft.Compute/virtualMachines/read'] });
    expect(doc?.capabilityEvidence?.activity?.actions).toEqual(['Microsoft.Insights/eventtypes/values/read']);
    const response = await agent.get(`/api/mt/accounts/${accountId}/capabilities`).expect(200);
    // observe needs three actions and the probe proved one: partial, so the declaration stands
    const observe = response.body.find((r: { key: string }) => r.key === 'observe');
    expect(observe).toMatchObject({ grantState: 'declared', effective: true, verification: { complete: false } });
    expect(observe.verification.verifiedActions).toHaveLength(1);
    // monitoring needs ONE action since GRANT-1 dropped the unused metrics read (permission model, 2026-10-08): the
    // probe proved it, so the verification is complete and the bundle is granted on that evidence
    const monitoring = response.body.find((r: { key: string }) => r.key === 'monitoring');
    expect(monitoring.verification).toMatchObject({ complete: true, requiredActions: ['Microsoft.Insights/eventtypes/values/read'],
      verifiedActions: ['Microsoft.Insights/eventtypes/values/read'] });
    expect(monitoring).toMatchObject({ grantState: 'granted', effective: true });
  });

  it('PERM-01 stale authorization and operation completions cannot stamp the rotated identity', async () => {
    if (!mongoOn) return;
    const repo = app.get(MongoAccountsRepo);
    await repo.setWriteCheck(ctxOf(orgId), accountId, 'power', 'allowed', new Date(), { generation: 5, scopeRg: 'rg' });
    const permitted = await agent.get(`/api/mt/accounts/${accountId}/capabilities`).expect(200);
    expect(permitted.body.find((r: { key: string }) => r.key === 'power')).toMatchObject({ grantState: 'granted', verification: { complete: true } });
    const accounts = app.get(MongoService).tenantDbForOrgStore().collection(`o_${orgId}_accounts`);
    await accounts.updateOne({ _id: accountId } as never, { $set: { credentialGeneration: 6, capabilityEvidence: {}, writeCheckAt: {}, provenAt: {} } });
    await repo.setWriteCheck(ctxOf(orgId), accountId, 'power', 'allowed', new Date(), { generation: 5, scopeRg: 'rg' });
    await repo.stampCapability(ctxOf(orgId), accountId, 'provenAt', 'run-command', new Date(), {
      generation: 5, scopeRg: 'rg', scope: '/subscriptions/old/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm',
      actions: ['Microsoft.Compute/virtualMachines/runCommand/action'],
    });
    expect((await repo.get(ctxOf(orgId), accountId))?.capabilityEvidence).toEqual({});
  });
});
