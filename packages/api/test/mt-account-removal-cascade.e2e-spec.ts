import { BadRequestException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { OrgStore } from '../src/org/org-store';
import { EntitlementService } from '../src/billing/entitlement.service';

/**
 * Removing a cloud account takes the box records that exist only through it — and refuses while one is still being
 * created (2026-09-19, finding `account-removal-orphans-box-records`).
 *
 * Before the fix the account row went alone. Its boxes' rows stayed, were never refreshed again (reconcile walks
 * account by account), and kept counting toward the plan's server cap — so a Free org that removed its only account
 * could never create another box. That is a commercial-integrity defect (§2 core 2: plan attribution) and a
 * durable-data one (§2 core 3: records orphaned by a partial delete), which is why this suite runs against the REAL
 * Mongo transaction rather than a stub: the whole guarantee is that the account delete, the in-flight check and the
 * reservation meet at one document inside real transactions.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'cascade-admin', password: PW };
const account = (name: string) => ({
  name, subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
});
const srv = (name: string, accountId: string) => ({ name, accountId, region: 'eastus', size: 'Standard_F8s_v2', maxPrice: -1 });

describe('Account removal cascades its box records and frees the plan slots (e2e)', () => {
  let app: INestApplication;
  let mongo: MongoService;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await mongo.tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  async function freshOrg(name: string) {
    const agent = request.agent(app.getHttpServer());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name }).expect(201)).body.orgId as string;
    return { agent, csrf, orgId };
  }
  const vmsOf = (orgId: string) => new OrgStore(mongo).for(orgId).collection('vms');

  it('Free org at its cap: removing the account removes its box record, frees the slot, and audits the count', async () => {
    if (!mongoOn) return;
    const { agent, csrf, orgId } = await freshOrg('Cascade Org');
    const a = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account('azure-a')).expect(201)).body.id as string;
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-a', a)).expect(201);
    // Free = 1 server, now used.
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-a2', a)).expect(402);

    await agent.delete(`/api/mt/accounts/${a}`).set('x-csrf-token', csrf).expect(204);

    // The record went with its account — asked of the database, not only of the list route.
    expect(await vmsOf(orgId).countDocuments({ accountId: a } as never)).toBe(0);
    expect((await agent.get('/api/mt/vms').expect(200)).body).toHaveLength(0);

    // The slot it held is free: a box on a NEW account is admitted. Before the fix this was 402 forever.
    const b = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account('azure-b')).expect(201)).body.id as string;
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-b', b)).expect(201);

    // The audit row names how many records stopped being managed here, and that Azure was not touched.
    const audit = await new OrgStore(mongo).for(orgId).collection('audit').findOne({ action: 'account-removed' } as never);
    expect((audit as { detail?: string } | null)?.detail).toMatch(/azure-a · 1 box record\(s\) removed \(the VMs themselves are untouched in Azure\)/);
  });

  it('a box still being created REFUSES the removal (409) and nothing is removed — both pending states', async () => {
    if (!mongoOn) return;
    const { agent, csrf, orgId } = await freshOrg('In-Flight Org');
    const c = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account('azure-c')).expect(201)).body.id as string;
    // A settled box on the same account, so "nothing removed" is proven on a row the cascade WOULD have taken.
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv('box-settled', c)).expect(201);
    // The reservation row a create saga holds while it runs (the saga's own shape: pending azureId, `creating`).
    await vmsOf(orgId).insertOne({
      _id: 'v-pending', orgId, accountId: c, azureId: 'pending:v-pending', name: 'box-pending', resourceGroup: 'rg',
      region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'creating',
      desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date(), lastActionAt: null,
    } as never);

    for (const state of ['creating', 'create-timeout']) {
      await vmsOf(orgId).updateOne({ _id: 'v-pending' } as never, { $set: { powerState: state } } as never);
      const refused = await agent.delete(`/api/mt/accounts/${c}`).set('x-csrf-token', csrf).expect(409);
      expect(refused.body.message).toMatch(/still being created \(1\)/);
      // The account delete that preceded the check inside the transaction was rolled back with it.
      expect((await agent.get('/api/mt/accounts').expect(200)).body.map((x: { id: string }) => x.id)).toContain(c);
      expect(await vmsOf(orgId).countDocuments({ accountId: c } as never)).toBe(2);
    }
    expect(await new OrgStore(mongo).for(orgId).collection('audit').countDocuments({ action: 'account-removed' } as never)).toBe(0);

    // Once the create settles, the same removal goes through and takes both records.
    await vmsOf(orgId).updateOne({ _id: 'v-pending' } as never, { $set: { powerState: 'starting' } } as never);
    await agent.delete(`/api/mt/accounts/${c}`).set('x-csrf-token', csrf).expect(204);
    expect(await vmsOf(orgId).countDocuments({ accountId: c } as never)).toBe(0);
  });

  it('a reservation for an account that is already gone is refused INSIDE the transaction, and inserts nothing', async () => {
    // The create route checks the account before reserving, but that check is outside the reservation's
    // transaction. This calls the reservation directly — the exact window a concurrent removal would hit.
    if (!mongoOn) return;
    const { agent, csrf, orgId } = await freshOrg('Race Org');
    const d = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account('azure-d')).expect(201)).body.id as string;
    await agent.delete(`/api/mt/accounts/${d}`).set('x-csrf-token', csrf).expect(204);

    const pending = { _id: 'v-late', accountId: d, azureId: 'pending:v-late', name: 'box-late', powerState: 'creating' };
    await expect(app.get(EntitlementService).reserveServerSlot(orgId, pending)).rejects.toBeInstanceOf(BadRequestException);
    expect(await vmsOf(orgId).countDocuments({} as never)).toBe(0);

    // And the lock write is the account's own: a LIVE account is admitted through the same call.
    const e = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account('azure-e')).expect(201)).body.id as string;
    await app.get(EntitlementService).reserveServerSlot(orgId, { ...pending, _id: 'v-ok', azureId: 'pending:v-ok', accountId: e });
    expect(await vmsOf(orgId).countDocuments({ accountId: e } as never)).toBe(1);
  });

  it.each([0, 1, 2, 3, 4, 5])('create racing removal leaves no orphan for race %i', async i => {
    // Every race keeps its own deadline; cold provisioning of six organizations is not one operation.
    if (!mongoOn) return;
    const { agent, csrf, orgId } = await freshOrg(`Race Pair ${i}`);
    const id = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account(`azure-r${i}`)).expect(201)).body.id as string;
    const [created, removed] = await Promise.all([
      agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(srv(`box-r${i}`, id)),
      agent.delete(`/api/mt/accounts/${id}`).set('x-csrf-token', csrf),
    ]);
    // Each side ends in a DEFINED outcome — never a 500.
    expect([201, 400, 404]).toContain(created.status);
    expect([204, 409]).toContain(removed.status);
    const accountLeft = (await agent.get('/api/mt/accounts').expect(200)).body.some((x: { id: string }) => x.id === id);
    const rows = await vmsOf(orgId).countDocuments({ accountId: id } as never);
    if (!accountLeft) expect(rows).toBe(0);
    if (removed.status === 409) expect(accountLeft).toBe(true);
  }, 30000);
});
