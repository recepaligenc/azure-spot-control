import { CreateAttemptsService } from '../src/org/mt-box-templates/create-attempts.service';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { MtBoxTemplatesModule } from '../src/org/mt-box-templates/mt-box-templates.module';
import { LandedCreateVerifier } from '../src/org/mt-box-templates/landed-create-verifier';
import { adminOfNewOrg, memberOf, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';

describe('landed-incomplete closure — real HTTP/Mongo atomicity and provenance', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, actor: Actor;
  let id: string, rowId: string, viewer: Actor, foreign: Actor, rootId: string;
  const verifier = { verify: jest.fn() };
  const col = (name: 'vms' | 'kept_disk_holds' | 'box_templates' | 'audit') => store.for(actor.orgId).collection(name);
  const path = (kind: string) => `/api/mt/vms/attempts/${id}/${kind}-complete`;
  const body = async () => ({ expectedRevision: (await actor.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body.completionRevision });
  const post = (kind: string, data: object) => actor.agent.post(path(kind)).set('x-csrf-token', actor.csrf).send(data);
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(LandedCreateVerifier).useValue(verifier).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    store = app.get(OrgStore); await seedUsers(app, ['closure-admin', 'closure-viewer', 'closure-foreign']); actor = await adminOfNewOrg(app, 'closure-admin', 'Closure');
    viewer = await memberOf(app, actor.orgId, 'closure-viewer', 'viewer'); foreign = await adminOfNewOrg(app, 'closure-foreign', 'Foreign');
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    id = randomUUID(); rowId = 'original-' + id;
    for (const name of ['vms', 'kept_disk_holds', 'box_templates', 'audit'] as const) await col(name).deleteMany({});
    const azureId = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
    const diskId = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute/disks/data';
    const requested = { publicIp: false, dataDisk: { kind: 'kept', diskId, instanceId: 'disk-instance' }, osDiskGb: 30, schedule: null, size: 'Standard_D2as_v5', region: 'eastus' };
    await col('vms').insertOne({ _id: rowId, orgId: actor.orgId, accountId: 'a1', azureId, name: 'box', powerState: 'running', createdVmId: 'vm-instance', createdOsDiskId: 'os-instance',
      createRequestId: id, payloadHash: 'a'.repeat(64), createState: 'landed-incomplete', createHoldId: 'hold1', fromTemplate: { templateId: 'template1', versionId: 'version1' },
      createLeftovers: [{ kind: 'data-disk', id: diskId, name: 'data', status: 'unknown' }],
      createProgress: { requested, binding: { orgId: actor.orgId, attemptId: rowId, requestId: id, accountId: 'a1', payloadHash: 'a'.repeat(64) }, intended: [], verified: [], operations: [] },
    } as never);
    await col('kept_disk_holds').insertOne({ _id: 'hold1', orgId: actor.orgId, diskIdLower: diskId.toLowerCase(), instanceId: 'disk-instance', accountId: 'a1', holder: rowId, purpose: 'create', targetVm: azureId,
      templateRef: { templateId: 'template1', versionId: 'version1' }, generation: 1, since: new Date(), expiresAt: new Date(Date.now() + 60000), submittedAt: new Date(), lastRequest: 'possibly-sent', operations: [], doNotReuse: false } as never);
    await col('box_templates').insertOne({ _id: 'template1', orgId: actor.orgId, reference: { kind: 'kept', state: 'reserved', holdId: 'hold1' } } as never);
    rootId = (await app.get(BillingAdmissionService).admitOrReuse(actor.orgId, 'create', rowId)).rootOrgId;
    verifier.verify.mockReset().mockResolvedValue(['vm', 'nic', 'os-disk', 'data-disk'].map(key => ({ key, instanceId: key + '-instance', at: new Date().toISOString() })));
  });
  it('atomically consumes the reference/releases the hold and records explicit operator provenance without cloud reads', async () => {
    const confirmation = { ...await body(), reason: 'I checked and accept the missing data disk result' };
    const first = await post('attest', confirmation).expect(200);
    expect(first.body).toMatchObject({ completed: true, already: false, completion: { kind: 'operator-attested', reason: confirmation.reason } });
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(await mongo.registryCollection('billing_admission_roots').findOne({ _id: rootId } as never)).toMatchObject({ everManaged: true });
    expect(await mongo.registryCollection('billing_admission_roots').countDocuments({ _id: rootId, 'pending.resourceId': rowId } as never)).toBe(0);
    expect(await col('kept_disk_holds').countDocuments({})).toBe(0);
    expect(await col('box_templates').findOne({ _id: 'template1' } as never)).toMatchObject({ reference: { state: 'consumed', consumedBy: rowId } });
    const status = (await actor.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body;
    expect(status).toMatchObject({ state: 'succeeded', resolvedBy: 'operator-attested', completion: { acceptedUnverified: [{ kind: 'data-disk' }] } });
    expect(await app.get(CreateAttemptsService).replayOrThrow(actor.ctx, id, 'a'.repeat(64))).toEqual({ deduplicated: true, boxId: rowId });
    await expect(app.get(CreateAttemptsService).replayOrThrow(actor.ctx, id, 'b'.repeat(64))).rejects.toThrow();
    expect((await post('attest', confirmation).expect(200)).body.already).toBe(true);
    expect(await col('audit').countDocuments({ action: 'create-attempt-completed' } as never)).toBe(1);
    await post('attest', { ...confirmation, reason: 'different confirmation' }).expect(409);
  });
  it('requires a reason, valid confirmation, authenticated admin and CSRF; foreign/unknown requests disclose nothing', async () => {
    await request(app.getHttpServer()).get(`/api/mt/vms/attempts/${id}`).expect(401);
    await request(app.getHttpServer()).post(path('attest')).send({ ...await body(), reason: 'why' }).expect(r => expect([401, 403]).toContain(r.status));
    await viewer.agent.post(path('attest')).set('x-csrf-token', viewer.csrf).send({ ...await body(), reason: 'forbidden' }).expect(403);
    await foreign.agent.post(path('attest')).set('x-csrf-token', foreign.csrf).send({ ...await body(), reason: 'foreign' }).expect(404);
    await post('attest', { ...await body(), reason: '' }).expect(400);
    await post('attest', { expectedRevision: 'b'.repeat(64), reason: 'stale' }).expect(409);
    await actor.agent.post(`/api/mt/vms/attempts/${randomUUID()}/attest-complete`).set('x-csrf-token', actor.csrf).send({ ...await body(), reason: 'missing' }).expect(404);
    expect(await col('kept_disk_holds').countDocuments({})).toBe(1);
  });
  it('rolls back the journal, reference, hold and admission when the audit fails', async () => {
    const audit = app.select(MtBoxTemplatesModule).get(MongoAuditRepo, { strict: true });
    const spy = jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('injected audit failure'));
    await post('attest', { ...await body(), reason: 'audit atomicity' }).expect(500); spy.mockRestore();
    expect(await col('vms').findOne({ _id: rowId } as never)).toMatchObject({ createState: 'landed-incomplete' });
    expect(await col('kept_disk_holds').countDocuments({})).toBe(1);
    expect(await col('box_templates').findOne({ _id: 'template1' } as never)).toMatchObject({ reference: { state: 'reserved' } });
    expect(await col('audit').countDocuments({ action: 'create-attempt-completed' } as never)).toBe(0);
    expect(await mongo.registryCollection('billing_admission_roots').countDocuments({ _id: rootId, 'pending.resourceId': rowId } as never)).toBe(1);
  });
  it('technical closure requires fresh proof and refuses a source change while the read is in flight', async () => {
    verifier.verify.mockImplementationOnce(async () => { await col('vms').updateOne({ _id: rowId } as never, { $set: { createdVmId: 'replacement' } }); return []; });
    await post('verify', await body()).expect(409);
    expect(await col('kept_disk_holds').countDocuments({})).toBe(1);
    verifier.verify.mockRejectedValueOnce(new Error('unreadable proof'));
    await post('verify', await body()).expect(500);
    const r = await post('verify', await body()).expect(200);
    expect(r.body.completion.kind).toBe('technical-verified');
    expect((await actor.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body.resolvedBy).toBe('technical-verified');
  });
  it('concurrent identical confirmations settle once', async () => {
    const confirmation = { ...await body(), reason: 'concurrent acceptance' };
    const responses = await Promise.all([post('attest', confirmation), post('attest', confirmation)]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect(responses.filter(r => r.body.already === false)).toHaveLength(1);
    expect(await col('audit').countDocuments({ action: 'create-attempt-completed' } as never)).toBe(1);
  });
  it('refuses a hold owned by another attempt and preserves the reserved reference', async () => {
    await col('kept_disk_holds').updateOne({ _id: 'hold1' } as never, { $set: { holder: 'another-attempt' } });
    await post('attest', { ...await body(), reason: 'ownership mismatch' }).expect(409);
    expect(await col('kept_disk_holds').countDocuments({})).toBe(1);
    expect(await col('vms').findOne({ _id: rowId } as never)).toMatchObject({ createState: 'landed-incomplete' });
    expect(await col('box_templates').findOne({ _id: 'template1' } as never)).toMatchObject({ reference: { state: 'reserved' } });
  });

});
