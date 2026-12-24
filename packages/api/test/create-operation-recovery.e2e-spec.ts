import { MongoClient } from 'mongodb';
import { OrgStore } from '../src/org/org-store';
import { CreateProgressRecorder, initialProgress } from '../src/org/mt-box-templates/create-progress.recorder';
import { CreateAttemptsService } from '../src/org/mt-box-templates/create-attempts.service';
import { CreateEvidenceFactory } from '../src/org/mt-box-templates/create-evidence';
import { CreateTombstonesRepo } from '../src/org/mt-box-templates/create-tombstones.repo';
import { CreateJourneyService } from '../src/org/mt-box-templates/create-journey.service';
import { journalCreateWrite, type CreateWriteEvent } from '../src/azure/azure-create-operation';
import type { AccountRef } from '../src/azure/azure-credential';
import type { CreateProgress, RequestedManifest } from '../src/org/mt-box-templates/box-template.types';
import { adminOfNewOrg, boot, seedUsers, shutdown, type Actor, type Booted } from './box-templates-harness';

const sub = '11111111-1111-1111-1111-111111111111';
const target = `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box`;
const pollUrl = `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Compute/locations/eastus/operations/abc?api-version=2024-07-01`;
const manifest: RequestedManifest = { publicIp: false, dataDisk: { kind: 'none' }, osDiskGb: 64, schedule: null, size: 'Standard_D2as_v5', region: 'eastus' };
const account: AccountRef = { subscriptionId: sub, tenantId: 'tenant', source: 'sp', tokenCredential: { getToken: async () => ({ token: 'controlled-test-token', expiresOnTimestamp: Date.now() + 3600000 }) } };

describe('PRD-P2-003 durable operation recovery — real Mongo, controlled ARM transport', () => {
  let b: Booted; let actor: Actor; let recorder: CreateProgressRecorder; let attempts: CreateAttemptsService; let tombstones: CreateTombstonesRepo;
  let seq = 0;
  beforeAll(async () => {
    b = await boot(); if (!b.mongoOn) return;
    await seedUsers(b.app, ['create-lro-admin']); actor = await adminOfNewOrg(b.app, 'create-lro-admin', 'Operation Recovery');
    recorder = b.app.get(CreateProgressRecorder); attempts = b.app.get(CreateAttemptsService); tombstones = b.app.get(CreateTombstonesRepo);
  }, 120000);
  afterAll(() => shutdown(b));
  afterEach(() => jest.restoreAllMocks());
  const vms = () => b.store.for(actor.orgId).collection('vms');
  async function reserve() {
    const id = `lro${++seq}`;
    const row = { _id: id, orgId: actor.orgId, accountId: 'account1', azureId: `pending:${id}`, name: 'box', powerState: 'creating', createRequestId: `request${seq}`,
      payloadHash: `hash${seq}`, createProgress: initialProgress(manifest), resourceGroup: 'rg' };
    await vms().insertOne(row as never);
    await recorder.recordIntent(actor.ctx, id, { key: 'vm', id: target, name: 'box', at: 'now' });
    const binding = await recorder.bind(actor.ctx, id);
    return { id, binding, row };
  }
  const event = (operationId: string, phase: CreateWriteEvent['phase'] = 'intent'): CreateWriteEvent => ({ operationId, phase, purpose: 'create', receipt: { targetId: target, subscriptionId: sub, tenantId: 'tenant', ...(phase !== 'intent' ? { pollUrl, mode: 'status' as const } : {}) } });
  const progress = (id: string) => recorder.read(actor.ctx, id) as Promise<CreateProgress>;
  function evidence(order: string[]) {
    return new CreateEvidenceFactory({ get: async () => ({ _id: 'account1' }) } as never, { toAccountRef: async () => account } as never,
      { readVm: async () => { order.push('resource'); return null; } } as never).forAccount(actor.ctx, 'account1');
  }
  it('persists accepted metadata, reconstructs a Mongo client and services, then settles using only GET + later resource read', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); const order: string[] = []; const sends = jest.fn(async () => ({
      toString: () => JSON.stringify({ state: { config: { metadata: { mode: 'OperationLocation' }, operationLocation: pollUrl } } }),
      pollUntilDone: async () => { throw new Error('process interrupted after acceptance'); },
    }));
    await expect(journalCreateWrite(account, target, 'create', (e) => recorder.recordWrite(actor.ctx, binding, ['vm'], e), sends)).rejects.toThrow('process interrupted');
    const client = await MongoClient.connect(process.env.MONGO_URI!);
    try {
      const freshStore = new OrgStore({ tenantDbForOrgStore: () => client.db(process.env.MONGO_DB!) } as never);
      const freshRecorder = new CreateProgressRecorder(freshStore);
      const saved = await freshRecorder.read(actor.ctx, id);
      expect(saved?.operations[0]).toMatchObject({ receipt: { pollUrl }, binding, resourceId: target });
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
        expect(options?.method).toBe('GET'); order.push('operation'); return new Response('{"status":"Succeeded"}');
      });
      expect(await attempts.settleFailedCreate(actor.ctx, { rowId: id, error: { status: 502, body: { message: 'interrupted' } } }, evidence(order))).toEqual({ state: 'failed-safely', closeAdmission: true });
      expect(order[order.length - 1]).toBe('resource'); expect(order[0]).toBe('operation'); expect(fetchSpy).toHaveBeenCalled();
      expect(sends).toHaveBeenCalledTimes(1); expect(await vms().findOne({ _id: id } as never)).toBeNull();
      expect(await tombstones.findByRequestId(actor.ctx, binding.requestId)).toMatchObject({ state: 'failed-safely', payloadHash: binding.payloadHash });
    } finally { await client.close(); }
  });
  it('a lost send response after an older terminal operation never settles from resource absence', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve();
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('old'));
    await recorder.recordWrite(actor.ctx, binding, ['vm'], { ...event('old', 'completed'), receipt: { ...event('old').receipt, terminal: 'Succeeded' } });
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('later-lost-response'));
    const order: string[] = [];
    expect(await attempts.settleFailedCreate(actor.ctx, { rowId: id, error: { status: 502, body: {} } }, evidence(order))).toMatchObject({ state: 'compensation-unresolved', closeAdmission: false });
    expect(order).toEqual([]); expect((await progress(id)).operations).toHaveLength(2);
    expect(await tombstones.findByRequestId(actor.ctx, binding.requestId)).toBeNull();
  });
  it('keeps distinct same-key operations, deduplicates exact callbacks and routes late acceptance into the reaped record', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve();
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('first'));
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('second'));
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('second'));
    const row = await vms().findOne({ _id: id } as never);
    await b.mongo.withTransaction(async (session) => {
      await attempts.recordReaped(actor.ctx, row as never, session); await vms().deleteOne({ _id: id } as never, { session });
    });
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('first', 'accepted'));
    const saved = await tombstones.findByRequestId(actor.ctx, binding.requestId);
    expect(saved?.createProgress?.operations).toHaveLength(2);
    expect(saved?.createProgress?.operations[0].receipt?.pollUrl).toBe(pollUrl);
    await expect(recorder.recordWrite(actor.ctx, binding, ['vm'], event('new-after-reap'))).rejects.toThrow('no longer owns');
    await expect(recorder.recordWrite(actor.ctx, { ...binding, payloadHash: 'successor' }, ['vm'], event('first', 'accepted'))).rejects.toThrow('unavailable');
  });
  it('stale settlement cannot close a reaped record over a late operation append', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); await recorder.recordWrite(actor.ctx, binding, ['vm'], event('late'));
    await attempts.recordReaped(actor.ctx, (await vms().findOne({ _id: id } as never)) as never); await vms().deleteOne({ _id: id } as never);
    const snapshot = (await tombstones.findByRequestId(actor.ctx, binding.requestId))!;
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('late', 'accepted'));
    expect(await tombstones.markResolved(actor.ctx, binding.requestId, { at: new Date(), kind: 'operation-result', detail: 'stale proof' }, snapshot)).toBe(false);
    expect((await tombstones.findByRequestId(actor.ctx, binding.requestId))?.resolved).toBe(false);
  });
  it('a stale reaper snapshot cannot drop a newly accepted operation', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); const old = (await vms().findOne({ _id: id } as never))!;
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('accepted-during-reap'));
    expect(await b.app.get(CreateJourneyService).reapStaleIntoRecord(actor.ctx, old as never, ['creating'])).toBe(false);
    expect(await vms().findOne({ _id: id } as never)).not.toBeNull();
    expect(await tombstones.findByRequestId(actor.ctx, binding.requestId)).toBeNull();
  });
  it('late acceptance follows handover, while a new writer cannot use the old reservation', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); await recorder.recordWrite(actor.ctx, binding, ['vm'], event('in-flight'));
    const row = (await vms().findOne({ _id: id } as never))!;
    await vms().deleteOne({ _id: id } as never); await vms().insertOne({ ...row, _id: `landed-${id}`, azureId: target } as never);
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('in-flight', 'accepted'));
    expect((await recorder.read(actor.ctx, `landed-${id}`))?.operations[0].receipt?.pollUrl).toBe(pollUrl);
    await expect(recorder.recordWrite(actor.ctx, binding, ['vm'], event('successor-write'))).rejects.toThrow('no longer owns');
  });
  it.each(['pending', 'landed'])('old acceptance reopens its tombstone and leaves a same-request %s successor untouched', async (state) => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); await recorder.recordWrite(actor.ctx, binding, ['vm'], event('old-in-flight'));
    await attempts.recordReaped(actor.ctx, (await vms().findOne({ _id: id } as never)) as never); await vms().deleteOne({ _id: id } as never);
    await tombstones.markResolved(actor.ctx, binding.requestId, { at: new Date(), kind: 'operator-checked', detail: 'controlled previously resolved state' });
    const nextId = 'successor-' + id; const successorBinding = { ...binding, attemptId: nextId };
    const successor = { _id: nextId, orgId: actor.orgId, accountId: binding.accountId, payloadHash: binding.payloadHash, createRequestId: binding.requestId,
      azureId: state === 'pending' ? 'pending:' + nextId : target + '-' + nextId, createProgress: { ...initialProgress(manifest), binding: successorBinding } };
    await vms().insertOne(successor as never);
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('old-in-flight', 'accepted'));
    expect(await vms().findOne({ _id: nextId } as never)).toEqual(successor);
    const old = await tombstones.findByRequestId(actor.ctx, binding.requestId);
    expect(old?.resolved).toBe(false); expect(old?.createProgress?.operations[0].receipt?.pollUrl).toBe(pollUrl);
    expect(old?.createProgress?.binding).toEqual(binding);
  });
  it('duplicate accepted/completed callbacks do not reopen resolved history when they add no new fact', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); const completed = { ...event('completed', 'completed'), receipt: { ...event('completed').receipt, terminal: 'Succeeded' as const } };
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('completed')); await recorder.recordWrite(actor.ctx, binding, ['vm'], completed);
    await attempts.recordReaped(actor.ctx, (await vms().findOne({ _id: id } as never)) as never); await vms().deleteOne({ _id: id } as never);
    await tombstones.markResolved(actor.ctx, binding.requestId, { at: new Date(), kind: 'operation-result', detail: 'controlled settled state' });
    const before = await tombstones.findByRequestId(actor.ctx, binding.requestId);
    await recorder.recordWrite(actor.ctx, binding, ['vm'], completed);
    await recorder.recordWrite(actor.ctx, binding, ['vm'], event('completed', 'accepted'));
    expect(await tombstones.findByRequestId(actor.ctx, binding.requestId)).toEqual(before);
  });
  it('an operation entry carrying a foreign binding cannot be replaced by a matching UUID callback', async () => {
    if (!b.mongoOn) return;
    const { id, binding } = await reserve(); await recorder.recordWrite(actor.ctx, binding, ['vm'], event('binding-tamper'));
    await vms().updateOne({ _id: id } as never, { $set: { 'createProgress.operations.0.binding.requestId': 'foreign-request' } });
    await expect(recorder.recordWrite(actor.ctx, binding, ['vm'], event('binding-tamper', 'accepted'))).rejects.toThrow('identity changed');
  });
  it('wrong organization, missing resource intent and missing send intent fail before any provider write', async () => {
    if (!b.mongoOn) return;
    const { binding } = await reserve();
    await expect(recorder.recordWrite({ ...actor.ctx, orgId: 'other' }, binding, ['vm'], event('x'))).rejects.toThrow('binding');
    await expect(recorder.recordWrite(actor.ctx, binding, ['data-disk'], event('x'))).rejects.toThrow('exact durable');
    await expect(recorder.recordWrite(actor.ctx, binding, ['vm'], event('x', 'accepted'))).rejects.toThrow('no durable');
    await expect(recorder.recordIntent(actor.ctx, 'missing-row', { key: 'vm', id: target, name: 'box', at: 'now' })).rejects.toThrow('could not be persisted');
  });
});
