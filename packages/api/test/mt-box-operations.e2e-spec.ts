import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { UserStore } from '../src/users/user-store.service';
import { OrgStore } from '../src/org/org-store';
import { BoxOperationsService } from '../src/org/mt-vms/box-operations.service';
import { BoxMutationInterceptor } from '../src/org/mt-vms/box-mutation.interceptor';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { MtActivatorService } from '../src/mt-activator/mt-activator.service';
import { WakeExpiryService } from '../src/mt-activator/wake-expiry.service';
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { KeptDisksService } from '../src/org/mt-vms/kept-disks.service';

/**
 * LIFE-1 box operations — the route security contract (AC12) and the delete fence on box actions (AC6), through the
 * real app. The Azure side of a delete is covered by box-delete.executor.spec.ts (real wrapper, fake SDK); here an
 * operation document is seeded directly, because creating a real one needs a live VM.
 *
 * Pinned: 401 without a session · 403 without CSRF · 403 for an in-org operator · 404 for another org's operation
 * with NO side effect · the owner's own list/get/seen/cancel · a fenced box refuses an action with 409 · the
 * interceptor and the delete share ONE registry instance (a local copy would see nothing).
 */
const PW = 'Sup3r-Secret-Pw!';
const USERS = { ada: { username: 'bop-ada', password: PW }, bo: { username: 'bop-bo', password: PW }, cy: { username: 'bop-cy', password: PW } };
const ACCOUNT = { name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' };

function opDoc(orgId: string, id: string, over: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    _id: id, orgId, kind: 'delete', boxId: 'v-seeded', boxName: 'seeded-box', createId: 'v-seeded',
    vmAzureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/seeded-box', vmId: 'vm-guid',
    createdOsDiskId: null, accountId: 'acc', subscriptionId: 's', scopeRg: 'rg', actorUserId: 'u', choices: { dataDisks: null },
    state: 'unknown', open: true, inventoried: true, acknowledged: false, seenAt: null,
    autoRetry: { count: 0, nextAt: null, stoppedReason: null }, owner: { processBootId: 'p', attempt: 'a-0' },
    steps: [{ kind: 'vm', name: 'seeded-box', resourceId: null, decision: 'delete', status: 'unknown', identity: null, reason: null, category: null, lastMaterial: null, uncertainSince: new Date(), notBefore: null, monthlyCost: null, dependsOn: null }],
    createdAt: now, updatedAt: now, ...over,
  };
}

describe('Multi-tenant box operations — route security + delete fence (e2e)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) await seedUser(app, u.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }
  const ops = (orgId: string) => app.get(OrgStore).for(orgId).collection('vm_operations');

  it('every consumer shares ONE registry instance (composition root): box actions, delete, worker, wake, expiry, adopt', () => {
    const a = (app.get(BoxOperationsService, { strict: false }) as unknown as { registry: unknown }).registry;
    expect(a).toBeDefined();
    expect((app.get(BoxMutationInterceptor, { strict: false }) as unknown as { registry: unknown }).registry).toBe(a);
    expect((app.get(MtReconcileService, { strict: false }) as unknown as { registry: unknown }).registry).toBe(a);
    expect((app.get(MtActivatorService, { strict: false }) as unknown as { boxActivity: unknown }).boxActivity).toBe(a);
    expect((app.get(WakeExpiryService, { strict: false }) as unknown as { boxActivity: unknown }).boxActivity).toBe(a);
    expect((app.get(MtGovernanceService, { strict: false }) as unknown as { boxActivity: unknown }).boxActivity).toBe(a);
  });

  it('no session → 401 on the list and on Resume (with a valid anonymous CSRF token)', async () => {
    if (!mongoOn) return;
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.get('/api/mt/box-operations').expect(401);
    await agent.post('/api/mt/box-operations/op_x/resume').set('x-csrf-token', body.csrfToken as string).expect(401);
  });

  it('every POST is CSRF-guarded → 403 without the token, and nothing changes', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop CSRF' }).expect(201)).body.orgId as string;
    await ops(orgId).insertOne(opDoc(orgId, 'op_csrf') as never);
    for (const action of ['resume', 'cancel', 'acknowledge', 'seen']) {
      await a.agent.post(`/api/mt/box-operations/op_csrf/${action}`).expect(403);
    }
    expect(await ops(orgId).findOne({ _id: 'op_csrf' } as never)).toMatchObject({ owner: { attempt: 'a-0' }, seenAt: null });
  });

  it('an in-org OPERATOR → 403 on every route (org-admin only), and nothing changes', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Role' }).expect(201)).body.orgId as string;
    await ops(orgId).insertOne(opDoc(orgId, 'op_role') as never);
    const cyUser = await app.get(UserStore).findByUsername(USERS.cy.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-cy-${orgId}`, userId: cyUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);
    const c = await login(USERS.cy);
    await c.agent.post('/api/orgs/active').set('x-csrf-token', c.csrf).send({ orgId }).expect(200);
    await c.agent.get('/api/mt/box-operations').expect(403);
    await c.agent.get('/api/mt/box-operations/op_role').expect(403);
    for (const action of ['resume', 'cancel', 'acknowledge', 'seen']) {
      await c.agent.post(`/api/mt/box-operations/op_role/${action}`).set('x-csrf-token', c.csrf).expect(403);
    }
    expect(await ops(orgId).findOne({ _id: 'op_role' } as never)).toMatchObject({ owner: { attempt: 'a-0' }, seenAt: null, state: 'unknown' });
  });

  it('another org\'s operation → 404 on get/resume/cancel/acknowledge/seen, absent from the list, and untouched', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgA = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop A' }).expect(201)).body.orgId as string;
    await ops(orgA).insertOne(opDoc(orgA, 'op_a_private') as never);
    const b = await login(USERS.bo);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Bop B' }).expect(201);
    await b.agent.get('/api/mt/box-operations/op_a_private').expect(404);
    for (const action of ['resume', 'cancel', 'acknowledge', 'seen']) {
      await b.agent.post(`/api/mt/box-operations/op_a_private/${action}`).set('x-csrf-token', b.csrf).expect(404);
    }
    expect((await b.agent.get('/api/mt/box-operations').expect(200)).body).toEqual([]);
    expect(await ops(orgA).findOne({ _id: 'op_a_private' } as never)).toMatchObject({ owner: { attempt: 'a-0' }, seenAt: null, state: 'unknown', open: true });
  });

  it('the owner reads their operations; a finished result leaves the card once seen; Cancel of an uncertain delete → 409', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Own' }).expect(201)).body.orgId as string;
    await ops(orgId).insertOne(opDoc(orgId, 'op_open') as never);
    await ops(orgId).insertOne(opDoc(orgId, 'op_done', { boxId: 'v-other', state: 'completed', open: false, steps: [] }) as never);

    const list = (await a.agent.get('/api/mt/box-operations').expect(200)).body as Array<{ id: string; allowed: Record<string, boolean> }>;
    expect(list.map((o) => o.id).sort()).toEqual(['op_done', 'op_open']);
    const open = (await a.agent.get('/api/mt/box-operations/op_open').expect(200)).body;
    expect(open).toMatchObject({ state: 'unknown', allowed: { resume: true, cancel: false, acknowledge: false } });
    expect(JSON.stringify(open)).not.toMatch(/owner|attempt|processBootId|identity/); // internal bookkeeping stays inside

    await a.agent.post('/api/mt/box-operations/op_open/cancel').set('x-csrf-token', a.csrf).expect(409);
    await a.agent.post('/api/mt/box-operations/op_done/resume').set('x-csrf-token', a.csrf).expect(409);

    await a.agent.post('/api/mt/box-operations/op_done/seen').set('x-csrf-token', a.csrf).expect(204);
    const after = (await a.agent.get('/api/mt/box-operations').expect(200)).body as Array<{ id: string }>;
    expect(after.map((o) => o.id)).toEqual(['op_open']);
  });

  it('a box fenced by a delete refuses a mutating action with 409, and the box is unchanged', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Fence' }).expect(201)).body.orgId as string;
    const accountId = (await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(ACCOUNT).expect(201)).body.id as string;
    const boxId = (await a.agent.post('/api/mt/vms').set('x-csrf-token', a.csrf)
      .send({ name: 'fenced', accountId, region: 'eastus', size: 'Standard_F8s_v2', maxPrice: -1 }).expect(201)).body.id as string;
    await app.get(OrgStore).for(orgId).collection('vms').updateOne({ _id: boxId } as never, { $set: { deleting: 'op_fence' } } as never);
    const before = await app.get(OrgStore).for(orgId).collection('vms').findOne({ _id: boxId } as never);

    const res = await a.agent.post(`/api/mt/vms/${boxId}/project`).set('x-csrf-token', a.csrf).send({ project: 'p1' }).expect(409);
    expect(res.body.message).toMatch(/being deleted/);
    await a.agent.get(`/api/mt/vms/${boxId}/disks`).expect((r) => expect(r.status).not.toBe(409)); // reads are not fenced
    expect(await app.get(OrgStore).for(orgId).collection('vms').findOne({ _id: boxId } as never)).toEqual(before);
  });

  it('malformed input → 400 before the service: a non-choice data-disk value', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Bad' }).expect(201);
    await a.agent.delete('/api/mt/vms/vany').set('x-csrf-token', a.csrf).send({ dataDisks: 'everything' }).expect(400);
    await a.agent.delete('/api/mt/vms/vany').set('x-csrf-token', a.csrf).send({ dataDisks: 'keep', __proto__: { x: 1 }, extra: 1 }).expect(400);
    // W6: the pre-LIFE-1 body is no longer accepted — a stale client cannot delete on an ignored "delete disks" flag
    await a.agent.delete('/api/mt/vms/vany').set('x-csrf-token', a.csrf).send({ deleteDisks: true, deletePublicIp: true }).expect(400);
  });

  // ── LIFE-1 Part D: kept disks ─────────────────────────────────────────────────────────────────────────────────
  const KEPT = encodeURIComponent('/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/someone-elses-rg/providers/Microsoft.Compute/disks/d1');

  it('kept disks: the attach-a-kept-disk action is wired into the box actions (composition root)', () => {
    const ops = app.get(MtVmOpsService, { strict: false }) as unknown as { keptDisks?: unknown };
    expect(ops.keptDisks).toBeInstanceOf(KeptDisksService);
  });

  it('kept disks: no session → 401 on list, delete and attach', async () => {
    if (!mongoOn) return;
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.get('/api/mt/disks?state=kept').expect(401);
    await agent.get(`/api/mt/disks/status?id=${KEPT}&instanceId=u`).expect(401); // LIFE-1 W6 status read
    await agent.delete(`/api/mt/disks/${KEPT}`).set('x-csrf-token', body.csrfToken as string).send({ confirmName: 'd1', instanceId: 'u' }).expect(401);
    await agent.post('/api/mt/vms/vany/disks/attach-existing').set('x-csrf-token', body.csrfToken as string).send({ diskId: 'x' }).expect(401);
  });

  it('kept disks: CSRF on the mutations, org-admin only, malformed input → 400 — all before any Azure call', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Kept' }).expect(201)).body.orgId as string;
    await a.agent.delete(`/api/mt/disks/${KEPT}`).send({ confirmName: 'd1', instanceId: 'u' }).expect(403); // no CSRF
    await a.agent.post('/api/mt/vms/vany/disks/attach-existing').send({ diskId: 'x' }).expect(403); // no CSRF
    await a.agent.get('/api/mt/disks?state=everything').expect(400);
    await a.agent.get('/api/mt/disks').expect(400); // the state filter is required
    await a.agent.get(`/api/mt/disks/status?id=${KEPT}`).expect(400); // the instance id is required
    await a.agent.get('/api/mt/disks/status?instanceId=u').expect(400); // so is the disk id
    await a.agent.delete(`/api/mt/disks/${KEPT}`).set('x-csrf-token', a.csrf).send({}).expect(400);
    await a.agent.post('/api/mt/vms/vany/disks/attach-existing').set('x-csrf-token', a.csrf).send({}).expect(400);
    // an org with no accounts: an empty, honest list
    expect((await a.agent.get('/api/mt/disks?state=kept').expect(200)).body).toEqual({ disks: [], unavailable: [] });
    // a disk outside every account of this org → 404, never a read in someone else's resource group
    await a.agent.delete(`/api/mt/disks/${KEPT}`).set('x-csrf-token', a.csrf).send({ confirmName: 'd1', instanceId: 'u' }).expect(404);
    await a.agent.get(`/api/mt/disks/status?id=${KEPT}&instanceId=u`).expect(404); // same scope rule for the status read

    const cyUser = await app.get(UserStore).findByUsername(USERS.cy.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-cy-kept-${orgId}`, userId: cyUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);
    const c = await login(USERS.cy);
    await c.agent.post('/api/orgs/active').set('x-csrf-token', c.csrf).send({ orgId }).expect(200);
    await c.agent.get('/api/mt/disks?state=kept').expect(403);
    await c.agent.get(`/api/mt/disks/status?id=${KEPT}&instanceId=u`).expect(403);
    await c.agent.delete(`/api/mt/disks/${KEPT}`).set('x-csrf-token', c.csrf).send({ confirmName: 'd1', instanceId: 'u' }).expect(403);
    await c.agent.post('/api/mt/vms/vany/disks/attach-existing').set('x-csrf-token', c.csrf).send({ diskId: 'x' }).expect(403);
  });

  it('kept disks: attaching to a box being deleted → 409 (the box-action fence), to another org\'s box → 404', async () => {
    if (!mongoOn) return;
    const a = await login(USERS.ada);
    const orgId = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Bop Kept Fence' }).expect(201)).body.orgId as string;
    const accountId = (await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(ACCOUNT).expect(201)).body.id as string;
    const boxId = (await a.agent.post('/api/mt/vms').set('x-csrf-token', a.csrf)
      .send({ name: 'kept-fenced', accountId, region: 'eastus', size: 'Standard_F8s_v2', maxPrice: -1 }).expect(201)).body.id as string;
    await app.get(OrgStore).for(orgId).collection('vms').updateOne({ _id: boxId } as never, { $set: { deleting: 'op_k' } } as never);
    await a.agent.post(`/api/mt/vms/${boxId}/disks/attach-existing`).set('x-csrf-token', a.csrf).send({ diskId: decodeURIComponent(KEPT) }).expect(409);
    const b = await login(USERS.bo);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Bop Kept Other' }).expect(201);
    await b.agent.post(`/api/mt/vms/${boxId}/disks/attach-existing`).set('x-csrf-token', b.csrf).send({ diskId: decodeURIComponent(KEPT) }).expect(404);
  });
});

