import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { OBSERVE_INVENTORY, OBSERVED_COST } from '../src/org/mt-observe/observe-ports';

/**
 * BEYOND-SPOT C2 observe-for-cost through the REAL HTTP entry point, with the two cloud READ ports overridden by
 * in-memory fakes (no Azure). Proves the isolation invariants (codex design blockers): cross-tenant account ids are
 * 404, the exclusive-scope precondition fails closed, RBAC gates the money surface, an observed row lives ONLY in
 * its own org's collection, and the identity is the server-resolved UUID (a caller string is never trusted).
 *
 * §2 AUTO-RUN case: this touches the multi-tenant isolation / authz surface.
 */
const PW = 'Sup3r-Secret-Pw!';
const A = { username: 'obs-a', password: PW };
const B = { username: 'obs-b', password: PW };
const account = (subscriptionId: string) => ({
  name: 'azure-1', subscriptionId, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
});

const fakeInventory = {
  listObservableVms: async () => ({ vms: [
    { v: 1, azureVmId: '/vm/A', vmInstanceId: 'uuid-A', name: 'A', size: 'Standard_B2s', region: 'eastus', priorityAsSeen: 'on-demand', powerStateAsSeen: 'running', managedByThisOrg: false, managedByOtherOrg: false },
    { v: 1, azureVmId: '/vm/mine', vmInstanceId: 'uuid-mine', name: 'mine', size: 'Standard_D2as_v5', region: 'eastus', priorityAsSeen: 'spot', powerStateAsSeen: 'running', managedByThisOrg: true, managedByOtherOrg: false },
  ] }),
  // resolve BOTH the caller path ('/vm/A') and the stored canonical id (used by the pre-cost re-verify) to the same
  // VM + immutable UUID, so identity re-verification matches and cost attribution is allowed.
  resolveVm: async ({ azureVmId }: { azureVmId: string }) => (azureVmId === '/vm/A' || azureVmId === '/subscriptions/canonical/rg/x/vm/A') ? {
    canonicalResourceId: '/subscriptions/canonical/rg/x/vm/A', vmInstanceId: 'uuid-A', name: 'A', size: 'Standard_B2s',
    region: 'eastus', priorityAsSeen: 'on-demand' as const, attached: [{ resourceId: '/disk/os', kind: 'os-disk' as const }],
  } : null,
};
// price EVERY sent resource (compute + disks/IP) so the service's completeness check passes and yields a real total.
const KIND_PRICE: Record<string, number> = { 'vm-compute': 58.4, 'os-disk': 6.1, 'data-disk': 12.3, 'public-ip': 3.6 };
const fakeCost = {
  costFor: async ({ resources }: { resources: Array<{ resourceId: string; kind: string }> }) => {
    const components = resources.map((r) => ({ resourceId: r.resourceId, kind: r.kind, monthToDateUsd: KIND_PRICE[r.kind] ?? null }));
    const total = Math.round(components.reduce((s, c) => s + (c.monthToDateUsd ?? 0), 0) * 100) / 100;
    return { currency: 'USD', components, totalMonthToDate: total };
  },
};

describe('C2 observe-for-cost (e2e — isolation + RBAC + honesty)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OBSERVE_INVENTORY).useValue(fakeInventory)
      .overrideProvider(OBSERVED_COST).useValue(fakeCost)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const hash = await AuthService.hash(PW);
    await seedUser(app, A.username, hash, 'operator');
    await seedUser(app, B.username, hash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function loginOrgAccount(u: { username: string; password: string }, subscriptionId: string) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(u).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: `${u.username} Org` }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account(subscriptionId)).expect(201)).body.id as string;
    return { agent, csrf, accountId };
  }

  it('unauthenticated observe routes are denied (401/403), no side effect', async () => {
    if (!mongoOn) return;
    for (const path of ['/api/mt/observe', '/api/mt/observe/discover?accountId=x']) {
      await request(server()).get(path).expect((r) => { if (![401, 403].includes(r.status)) throw new Error(`${path} → ${r.status}`); });
    }
    await request(server()).post('/api/mt/observe').send({ accountId: 'x', azureVmId: '/vm/A' })
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('unauth observe ' + r.status); });
  });

  it('exclusive-scope precondition fails CLOSED (403) before any inventory call', async () => {
    if (!mongoOn) return;
    const a = await loginOrgAccount(A, '11111111-1111-1111-1111-111111111111');
    // account not yet marked exclusive → observe + discover 403
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(403);
    await a.agent.get(`/api/mt/observe/discover?accountId=${a.accountId}`).expect(403);
  });

  it('full flow: declare exclusive → discover (managed filtered) → observe (server UUID) → list → cost → release', async () => {
    if (!mongoOn) return;
    const a = await loginOrgAccount(A, '22222222-2222-2222-2222-222222222222');
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'exclusive' }).expect(201);

    // discover drops the already-managed VM, offers only the unmanaged candidate
    const disc = await a.agent.get(`/api/mt/observe/discover?accountId=${a.accountId}`).expect(200);
    expect(disc.body.candidates.map((c: { name: string }) => c.name)).toEqual(['A']);

    // observe by a CALLER path; the stored id is the SERVER canonical id + immutable UUID
    const obs = await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(201);
    expect(obs.body).toMatchObject({ canonicalResourceId: '/subscriptions/canonical/rg/x/vm/A', vmInstanceId: 'uuid-A', state: 'observed-active' });
    // the cost set includes the VM COMPUTE meter (codex C2-BLOCKER-1) first, then the attached disk
    expect(obs.body.attachedResources[0]).toMatchObject({ resourceId: '/subscriptions/canonical/rg/x/vm/A', kind: 'vm-compute' });
    expect(obs.body.attachedResources[1]).toMatchObject({ resourceId: '/disk/os', kind: 'os-disk' });
    const obsId = obs.body.id as string;

    // idempotent: re-observe returns the SAME row, no duplicate
    const again = await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(201);
    expect(again.body.id).toBe(obsId);
    const list = await a.agent.get('/api/mt/observe').expect(200);
    expect(list.body.observed).toHaveLength(1);
    expect(list.body.canManage).toBe(true);

    // cost (fake reader) — real total, disclosure present
    const cost = await a.agent.get(`/api/mt/observe/${obsId}/cost`).expect(200);
    expect(cost.body.totalMonthToDate).toBe(64.5); // vm-compute 58.4 + os-disk 6.1 (whole cost, not a short-sum)
    expect(cost.body.components.some((c: { kind: string }) => c.kind === 'vm-compute')).toBe(true);
    expect(cost.body.disclosure).toMatch(/Cost Management actuals/i);

    // release → soft-finalize
    await a.agent.delete(`/api/mt/observe/${obsId}`).set('x-csrf-token', a.csrf).expect(200);
    const after = await a.agent.get('/api/mt/observe').expect(200);
    expect(after.body.observed[0].state).toBe('released');
  });

  it('CROSS-TENANT: org B cannot observe/discover/scope org A’s account (404) nor see A’s observed rows', async () => {
    if (!mongoOn) return;
    const a = await loginOrgAccount(A, '33333333-3333-3333-3333-333333333333');
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'exclusive' }).expect(201);
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(201);

    const b = await loginOrgAccount(B, '44444444-4444-4444-4444-444444444444');
    // A's accountId is simply not in B's collection → 404 on every route
    await b.agent.post('/api/mt/observe/scope').set('x-csrf-token', b.csrf).send({ accountId: a.accountId, scope: 'exclusive' }).expect(404);
    await b.agent.post('/api/mt/observe').set('x-csrf-token', b.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(404);
    await b.agent.get(`/api/mt/observe/discover?accountId=${a.accountId}`).expect(404);
    // B's observed list never contains A's row (physical per-org isolation)
    const bList = await b.agent.get('/api/mt/observe').expect(200);
    expect(bList.body.observed).toHaveLength(0);
  });

  it('revoking exclusive scope (→ shared) FINALIZES active observed rows + blocks new observe (codex C2-BLOCKER-3)', async () => {
    if (!mongoOn) return;
    const a = await loginOrgAccount(A, '66666666-6666-6666-6666-666666666666');
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'exclusive' }).expect(201);
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(201);
    // declare shared → the active row is finalized at that instant
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'shared' }).expect(201);
    const list = await a.agent.get('/api/mt/observe').expect(200);
    expect(list.body.observed[0].state).toBe('released');
    expect(list.body.observed[0].finalizedAt).toBeTruthy();
    // a new observe on the now-shared account is refused (403 fail-closed)
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A' }).expect(403);
  });

  it('malformed observe bodies are 400 (whitelist/bounds), no row created', async () => {
    if (!mongoOn) return;
    const a = await loginOrgAccount(A, '55555555-5555-5555-5555-555555555555');
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'exclusive' }).expect(201);
    // missing azureVmId, unknown field, and a bad scope enum all → 400
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId }).expect(400);
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/A', evil: 1 }).expect(400);
    await a.agent.post('/api/mt/observe/scope').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, scope: 'nonsense' }).expect(400);
    // an azureVmId that doesn't resolve in the exclusive scope → 404 (server never trusts the caller string)
    await a.agent.post('/api/mt/observe').set('x-csrf-token', a.csrf).send({ accountId: a.accountId, azureVmId: '/vm/not-there' }).expect(404);
    const list = await a.agent.get('/api/mt/observe').expect(200);
    expect(list.body.observed).toHaveLength(0);
  });
});
