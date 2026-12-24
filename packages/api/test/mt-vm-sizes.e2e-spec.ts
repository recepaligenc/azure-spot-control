import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { VM_SKU_INVENTORY } from '../src/pricing/vm-sku-inventory';
import { AZURE_REGIONS } from '../src/pricing/azure-regions';

/**
 * M16 — the live VM-size catalog + selected-size price routes, through the REAL HTTP entry point. The Azure SKU
 * inventory is overridden by a deterministic fake (this environment has no `az`); the routes' RBAC, validation,
 * cross-org isolation, and shape are what's asserted.
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'vs-admin', password: PW };
const account = (subscriptionId: string) => ({
  name: 'azure-1', subscriptionId, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
});
const fakeInventory = {
  listVmSizes: async () => [
    { name: 'Standard_D2as_v5', category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false },
    { name: 'Standard_NC4as_T4_v3', category: 'gpu', vCpus: 4, ramGiB: 28, gpus: 1, maxDataDisks: 8, spotCapable: true, restricted: false },
  ],
};
const fakeRegions = {
  listRegions: async () => [{ name: 'eastus', displayName: 'East US' }, { name: 'westeurope', displayName: 'West Europe' }, { name: 'uaenorth', displayName: 'UAE North' }],
};

describe('M16 VM-size catalog + price (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VM_SKU_INVENTORY).useValue(fakeInventory)
      .overrideProvider(AZURE_REGIONS).useValue(fakeRegions)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function loginOrgAccount(subscriptionId: string) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(ADMIN).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'VS Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(account(subscriptionId)).expect(201)).body.id as string;
    return { agent, csrf, accountId };
  }

  it('vm-sizes: returns the live catalog for the account/region (shape + category + gpu)', async () => {
    if (!mongoOn) return;
    const { agent, accountId } = await loginOrgAccount('11111111-1111-1111-1111-111111111111');
    const r = await agent.get(`/api/mt/cost/vm-sizes?accountId=${accountId}&region=eastus`).expect(200);
    expect(r.body).toMatchObject({ v: 1, region: 'eastus', source: 'azure-live' });
    expect(r.body.sizes.find((s: { name: string }) => s.name === 'Standard_NC4as_T4_v3')).toMatchObject({ category: 'gpu', gpus: 1 });
  });

  it('vm-sizes: a bad region is 400; a cross-org accountId is 404', async () => {
    if (!mongoOn) return;
    const { agent } = await loginOrgAccount('22222222-2222-2222-2222-222222222222');
    await agent.get('/api/mt/cost/vm-sizes?accountId=x&region=moonbase-1').expect(400);
    await agent.get('/api/mt/cost/vm-sizes?accountId=not-my-account&region=eastus').expect(404);
  });

  it('vm-sizes: unauthenticated is denied (401/403), no data', async () => {
    if (!mongoOn) return;
    await request(server()).get('/api/mt/cost/vm-sizes?accountId=x&region=eastus')
      .expect((res) => { if (![401, 403].includes(res.status)) throw new Error('unauth should be denied, got ' + res.status); });
  });

  it('regions: returns the subscription’s live regions; cross-org accountId is 404', async () => {
    if (!mongoOn) return;
    const { agent, accountId } = await loginOrgAccount('66666666-6666-6666-6666-666666666666');
    const r = await agent.get(`/api/mt/cost/regions?accountId=${accountId}`).expect(200);
    expect(r.body).toMatchObject({ v: 1, source: 'azure-live' });
    expect(r.body.regions.find((x: { name: string }) => x.name === 'uaenorth')).toMatchObject({ displayName: 'UAE North' });
    await agent.get('/api/mt/cost/regions?accountId=not-my-account').expect(404);
  });

  it('size-price: returns the selected size price (region validated, size shape guarded)', async () => {
    if (!mongoOn) return;
    const { agent } = await loginOrgAccount('33333333-3333-3333-3333-333333333333');
    const r = await agent.get('/api/mt/cost/size-price?region=eastus&size=Standard_D2as_v5').expect(200);
    expect(r.body).toMatchObject({ size: 'Standard_D2as_v5', region: 'eastus', basis: 'payg-list-compute-only' });
    // a malformed size (OData-injection shape) is rejected before the Retail $filter
    await agent.get("/api/mt/cost/size-price?region=eastus&size=D2as' or '1'='1").expect(400);
    await agent.get('/api/mt/cost/size-price?region=Bad-Region!&size=Standard_D2as_v5').expect(400); // malformed region shape (M17 regex)
    // a hyphenated constrained-vCPU size is a REAL catalog name — must NOT 400 (owner-hit bug, 2026-07-19)
    const h = await agent.get('/api/mt/cost/size-price?region=eastus&size=Standard_E4-2s_v3').expect(200);
    expect(h.body).toMatchObject({ size: 'Standard_E4-2s_v3', region: 'eastus' }); // unknown rate prices to null, never 400/$0
  });
});
