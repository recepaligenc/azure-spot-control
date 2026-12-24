import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { MongoBoxOperationsRepo, StaleAttemptError, type BoxOpDoc } from '../src/org/repos/box-operations.repo';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import type { OrgContext } from '../src/org/org.service';

/**
 * The two multi-store writes of the journaled delete, against REAL Mongo transactions (§2 core 3 — partial
 * completion here would orphan a fence or lose an operation record):
 *  - ACCEPT inserts the operation AND fences the box in one transaction (A3): a refused fence leaves no operation;
 *  - ROW REMOVAL removes the box row AND its idle policy/state/signals in one transaction (B5), only for this
 *    operation's fence and VM, and never for a row now mirroring a replacement VM.
 * Plus the partial unique index "one open operation per box", the attempt-conditional writes and claims, and the
 * "Box operations" view window.
 */
describe('MongoBoxOperationsRepo — transactions and indexes (e2e, real Mongo)', () => {
  let app: INestApplication;
  let mongoOn = false;
  let repo: MongoBoxOperationsRepo;
  let store: OrgStore;
  let n = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) await mongo.tenantDbForOrgStore().dropDatabase();
    repo = app.get(MongoBoxOperationsRepo, { strict: false });
    store = app.get(OrgStore);
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  /** A fresh org with its collections provisioned, and one box row. */
  async function freshOrg(row: Record<string, unknown> = {}) {
    const orgId = `oboxops${++n}`;
    await store.provision(orgId);
    const ctx = { orgId, userId: 'u1' } as OrgContext;
    await store.for(orgId).collection('vms').insertOne({ _id: 'v1', orgId, azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', name: 'box', vmId: 'vm-guid-1', ...row } as never);
    return { ctx, orgId, vms: store.for(orgId).collection('vms'), ops: store.for(orgId).collection('vm_operations') };
  }
  const op = (orgId: string, id: string, over: Partial<BoxOpDoc> = {}): BoxOpDoc => {
    const now = new Date();
    return {
      _id: id, orgId, kind: 'delete', boxId: 'v1', boxName: 'box', createId: 'v1', vmAzureId: 'x', vmId: 'vm-guid-1',
      createdOsDiskId: null, accountId: 'a1', subscriptionId: 's', scopeRg: 'rg', actorUserId: 'u1', choices: { dataDisks: null },
      state: 'running', open: true, inventoried: false, acknowledged: false, seenAt: null,
      autoRetry: { count: 0, nextAt: null, stoppedReason: null }, owner: { processBootId: 'p', attempt: 'a-0' }, steps: [],
      createdAt: now, updatedAt: now, rev: 0, ...over,
    };
  };

  it('accept: the operation and the fence land together', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg();
    await repo.accept(ctx, op(orgId, 'op_1'), new Date());
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_1' });
    expect(await ops.countDocuments({})).toBe(1);
  });

  it('accept on an already-fenced box → 409 and NO operation is left behind (the insert rolls back)', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg({ deleting: 'op_earlier' });
    await expect(repo.accept(ctx, op(orgId, 'op_2'), new Date())).rejects.toThrow(/already being deleted/);
    expect(await ops.countDocuments({})).toBe(0);
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_earlier' });
  });

  it('accept for a box row that no longer exists → 409, nothing recorded', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg();
    await vms.deleteOne({ _id: 'v1' } as never);
    await expect(repo.accept(ctx, op(orgId, 'op_3'), new Date())).rejects.toThrow(/no longer exists/);
    expect(await ops.countDocuments({})).toBe(0);
  });

  it('one OPEN operation per box (partial unique index); a closed one does not block the next', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg();
    await ops.insertOne(op(orgId, 'op_open') as never);
    await expect(repo.accept(ctx, op(orgId, 'op_second'), new Date())).rejects.toThrow(/already in progress/);
    expect(await vms.findOne({ _id: 'v1' } as never)).not.toHaveProperty('deleting'); // the fence rolled back too
    await ops.updateOne({ _id: 'op_open' } as never, { $set: { open: false, state: 'failed' } } as never);
    await repo.accept(ctx, op(orgId, 'op_after'), new Date());
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_after' });
  });

  it('claim: of two claims from the same read, exactly one wins; a stale write is refused and changes nothing', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    await ops.insertOne(op(orgId, 'op_c') as never);
    const [a, b] = await Promise.all([
      repo.claim(ctx, 'op_c', 'a-0', { processBootId: 'p1', attempt: 'a-1' }),
      repo.claim(ctx, 'op_c', 'a-0', { processBootId: 'p1', attempt: 'a-2' }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const winner = (a ?? b)!.owner.attempt;
    const loser = winner === 'a-1' ? 'a-2' : 'a-1';
    await expect(repo.write(ctx, 'op_c', loser, { state: 'failed' })).rejects.toBeInstanceOf(StaleAttemptError);
    await repo.write(ctx, 'op_c', winner, { state: 'unknown' });
    expect(await ops.findOne({ _id: 'op_c' } as never)).toMatchObject({ state: 'unknown', owner: { attempt: winner } });
  });

  it('row removal takes the row AND this box\'s idle policy/state/signals in one go — and nothing else', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms } = await freshOrg({ deleting: 'op_r' });
    const t = store.for(orgId);
    await t.collection('idle_policy').insertMany([{ _id: 'v1', orgId }, { _id: 'org-default', orgId }, { _id: 'v2', orgId }] as never);
    await t.collection('idle_state').insertMany([{ _id: 'v1', orgId }, { _id: 'v2', orgId }] as never);
    await t.collection('idle_signals').insertMany([{ _id: 's1', orgId, vmId: 'v1', seq: 1 }, { _id: 's2', orgId, vmId: 'v1', seq: 2 }, { _id: 's3', orgId, vmId: 'v2', seq: 1 }] as never);
    expect(await repo.removeRowAndIdle(ctx, 'v1', 'op_r', 'vm-guid-1')).toBe('removed');
    expect(await vms.countDocuments({ _id: 'v1' } as never)).toBe(0);
    expect((await t.collection('idle_policy').find({}).toArray()).map((d) => d._id).sort()).toEqual(['org-default', 'v2']);
    expect((await t.collection('idle_state').find({}).toArray()).map((d) => d._id)).toEqual(['v2']);
    expect((await t.collection('idle_signals').find({}).toArray()).map((d) => d._id)).toEqual(['s3']);
  });

  it('row removal refuses a row that now mirrors a REPLACEMENT VM (or carries another fence): nothing removed', async () => {
    if (!mongoOn) return;
    const replaced = await freshOrg({ deleting: 'op_r', vmId: 'a-replacement-vm' });
    await store.for(replaced.orgId).collection('idle_policy').insertOne({ _id: 'v1', orgId: replaced.orgId } as never);
    expect(await repo.removeRowAndIdle(replaced.ctx, 'v1', 'op_r', 'vm-guid-1')).toBe('replaced');
    expect(await replaced.vms.countDocuments({ _id: 'v1' } as never)).toBe(1);
    expect(await store.for(replaced.orgId).collection('idle_policy').countDocuments({ _id: 'v1' } as never)).toBe(1);

    const otherFence = await freshOrg({ deleting: 'op_someone_else' });
    expect(await repo.removeRowAndIdle(otherFence.ctx, 'v1', 'op_r', 'vm-guid-1')).toBe('replaced');
    expect(await otherFence.vms.countDocuments({ _id: 'v1' } as never)).toBe(1);

    const gone = await freshOrg();
    await gone.vms.deleteOne({ _id: 'v1' } as never);
    expect(await repo.removeRowAndIdle(gone.ctx, 'v1', 'op_r', 'vm-guid-1')).toBe('gone');
  });

  it('closeFailed: the operation closes as failed AND its own fence clears, in one transaction', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg({ deleting: 'op_f' });
    await ops.insertOne(op(orgId, 'op_f') as never);
    await repo.closeFailed(ctx, { _id: 'op_f', boxId: 'v1' }, 'a-0', { steps: [] });
    expect(await ops.findOne({ _id: 'op_f' } as never)).toMatchObject({ state: 'failed', open: false });
    expect(await vms.findOne({ _id: 'v1' } as never)).not.toHaveProperty('deleting');
  });

  it('closeFailed by a replaced attempt changes NEITHER the operation nor the fence', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg({ deleting: 'op_g' });
    await ops.insertOne(op(orgId, 'op_g', { owner: { processBootId: 'p', attempt: 'a-newer' } }) as never);
    await expect(repo.closeFailed(ctx, { _id: 'op_g', boxId: 'v1' }, 'a-0', {})).rejects.toBeInstanceOf(StaleAttemptError);
    expect(await ops.findOne({ _id: 'op_g' } as never)).toMatchObject({ state: 'running', open: true });
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_g' });
  });

  it('closeFailed never clears ANOTHER operation\'s fence', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg({ deleting: 'op_someone_else' });
    await ops.insertOne(op(orgId, 'op_h') as never);
    await repo.closeFailed(ctx, { _id: 'op_h', boxId: 'v1' }, 'a-0', {});
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_someone_else' });
  });

  it('claim with eligibility: a finished operation cannot be claimed, even with the right attempt (W4A-B2)', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    await ops.insertOne(op(orgId, 'op_done', { state: 'failed', open: false }) as never);
    const eligible = { open: true, state: { $in: ['running', 'unknown', 'partial-failed'] } };
    expect(await repo.claim(ctx, 'op_done', 'a-0', { processBootId: 'p1', attempt: 'a-1' }, eligible)).toBeNull();
    expect(await ops.findOne({ _id: 'op_done' } as never)).toMatchObject({ owner: { attempt: 'a-0' } });
  });

  it('W4b recordInstanceId: first sighting sets it; a REPLACEMENT re-points the row and lifts the fence in one update', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const { ctx, vms } = await freshOrg({ vmId: null, deleting: 'op_old' });
    const azureId = (await vms.findOne({ _id: 'v1' } as never) as unknown as { azureId: string }).azureId;
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-A', new Date(Date.now() - 2000))).toBe('first');
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ vmId: 'vm-A', deleting: 'op_old' }); // first sighting never touches a fence
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-A', new Date(Date.now() - 1000))).toBe('unchanged');
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-B', new Date())).toBe('replaced');
    const row = await vms.findOne({ _id: 'v1' } as never);
    expect(row).toMatchObject({ vmId: 'vm-B' });
    expect(row).not.toHaveProperty('deleting');
  });

  it('W4b discovery tombstone: only an operation that saw THIS instance removed counts', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const vmStep = (status: string) => [{ kind: 'vm', name: 'box', resourceId: 'x', decision: 'delete', status }];
    await ops.insertMany([
      op(orgId, 'op_removed', { boxId: 'b1', vmId: 'vm-gone', open: false, state: 'completed', steps: vmStep('removed') as never }),
      op(orgId, 'op_failed', { boxId: 'b2', vmId: 'vm-kept', open: false, state: 'failed', steps: vmStep('failed') as never }),
    ] as never);
    expect(await repo.vmWasDeletedByApp(ctx, 'vm-gone')).toBe(true);
    expect(await repo.vmWasDeletedByApp(ctx, 'vm-kept')).toBe(false);
    expect(await repo.vmWasDeletedByApp(ctx, 'vm-never')).toBe(false);
  });

  it('W4b account removal refuses while a box delete on that account is unfinished — and removes nothing', async () => {
    if (!mongoOn) return;
    const accountsRepo = app.get(MongoAccountsRepo, { strict: false });
    const mongo = app.get(MongoService);
    const { ctx, orgId, vms, ops } = await freshOrg({ accountId: 'acc-1' });
    await store.for(orgId).collection('accounts').insertOne({ _id: 'acc-1', orgId, name: 'a', subscriptionId: 's' } as never);
    await ops.insertOne(op(orgId, 'op_open', { accountId: 'acc-1' }) as never);
    const r = await mongo.withTransaction((session) => accountsRepo.removeWithBoxRecords(ctx, 'acc-1', session).then(async (res) => {
      if (res.kind !== 'removed') throw Object.assign(new Error('refused'), { res });
      return res;
    })).catch((e: { res?: unknown }) => e.res);
    expect(r).toEqual({ kind: 'delete-in-flight', count: 1 });
    expect(await store.for(orgId).collection('accounts').countDocuments({ _id: 'acc-1' } as never)).toBe(1); // rolled back
    expect(await vms.countDocuments({ _id: 'v1' } as never)).toBe(1);
    await ops.updateOne({ _id: 'op_open' } as never, { $set: { open: false, state: 'completed' } } as never);
    const ok = await mongo.withTransaction((session) => accountsRepo.removeWithBoxRecords(ctx, 'acc-1', session));
    expect(ok).toEqual({ kind: 'removed', boxRecords: 1, boxAzureIds: ['/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box'] });
  });

  it('W4b P1 transfer: create id always; the OS-disk identity only onto the SAME instance; rolled back with a failed removal', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const mongo = app.get(MongoService);
    const { ctx, orgId, vms } = await freshOrg({ powerState: 'create-timeout', createdVmId: 'vm-9', createdOsDiskId: 'os-9', azureId: 'pending:v1' });
    const landedSame = { _id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', orgId, azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', vmId: 'vm-9', tagsJson: { spotCreateId: 'v1' } };
    await vms.insertOne(landedSame as never);
    const reservation = await vmsRepo.get(ctx, 'v1');
    // a reclaimed reservation (no longer pending): nothing removed AND nothing transferred
    await vms.updateOne({ _id: 'v1' } as never, { $set: { powerState: 'starting' } } as never);
    const NOT = Symbol('reclaimed');
    await mongo.withTransaction(async (session) => {
      await vmsRepo.transferCreateIdentity(ctx, reservation!, landedSame as never, session);
      if (!(await vmsRepo.removeIfStillPendingCreate(ctx, 'v1', ['creating', 'create-timeout'], session))) throw NOT;
    }).catch((e) => { if (e !== NOT) throw e; });
    expect(await vms.findOne({ _id: landedSame._id } as never)).not.toHaveProperty('createId');
    expect(await vms.countDocuments({ _id: 'v1' } as never)).toBe(1);
    // still pending: both land together, the identity pair included (same instance)
    await vms.updateOne({ _id: 'v1' } as never, { $set: { powerState: 'create-timeout' } } as never);
    await mongo.withTransaction(async (session) => {
      await vmsRepo.transferCreateIdentity(ctx, reservation!, landedSame as never, session);
      if (!(await vmsRepo.removeIfStillPendingCreate(ctx, 'v1', ['creating', 'create-timeout'], session))) throw NOT;
    });
    expect(await vms.findOne({ _id: landedSame._id } as never)).toMatchObject({ createId: 'v1', createdVmId: 'vm-9', createdOsDiskId: 'os-9' });
    expect(await vms.countDocuments({ _id: 'v1' } as never)).toBe(0);
  });

  it('W4b P1 transfer onto a DIFFERENT instance: the create id moves, the OS-disk identity does not', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const { ctx, orgId, vms } = await freshOrg({ powerState: 'create-timeout', createdVmId: 'vm-9', createdOsDiskId: 'os-9', azureId: 'pending:v1' });
    const other = { _id: '/x/other', orgId, azureId: '/x/other', vmId: 'vm-OTHER', tagsJson: { spotCreateId: 'v1' } };
    await vms.insertOne(other as never);
    await vmsRepo.transferCreateIdentity(ctx, (await vmsRepo.get(ctx, 'v1'))!, other as never);
    const row = await vms.findOne({ _id: '/x/other' } as never);
    expect(row).toMatchObject({ createId: 'v1' });
    expect(row).not.toHaveProperty('createdOsDiskId');
  });

  it('W4B-C2 transfer onto a destination that CHANGED since it was judged writes nothing', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const { ctx, orgId, vms } = await freshOrg({ powerState: 'create-timeout', createdVmId: 'vm-9', createdOsDiskId: 'os-9', azureId: 'pending:v1' });
    const judged = { _id: '/x/landed', orgId, azureId: '/x/landed', vmId: 'vm-9', tagsJson: { spotCreateId: 'v1' } };
    await vms.insertOne({ ...judged, vmId: 'vm-B' } as never); // re-pointed to another instance after the snapshot
    expect(await vmsRepo.transferCreateIdentity(ctx, (await vmsRepo.get(ctx, 'v1'))!, judged as never)).toBe(false);
    expect(await vms.findOne({ _id: '/x/landed' } as never)).not.toHaveProperty('createdOsDiskId');
  });

  it('W4B-C3 a delete acceptance records WHICH instance it fenced; an OLDER observation can neither overwrite it nor lift the fence', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const { ctx, orgId, vms } = await freshOrg({ vmId: 'vm-A', vmIdSeenAt: new Date(Date.now() - 60_000) });
    const azureId = (await vms.findOne({ _id: 'v1' } as never) as unknown as { azureId: string }).azureId;
    const before = new Date(Date.now() - 1000); // a worker read that began BEFORE the acceptance's read
    const acceptedAt = new Date();
    await repo.accept(ctx, op(orgId, 'op_b', { vmId: 'vm-B' }), acceptedAt); // the portal replaced A with B; Delete accepted B
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ vmId: 'vm-B', deleting: 'op_b' });
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-A', before)).toBe('unchanged'); // stale A cannot come back
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ vmId: 'vm-B', deleting: 'op_b' });
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-B', new Date())).toBe('unchanged'); // the fenced instance: kept
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ deleting: 'op_b' });
    expect(await vmsRepo.recordInstanceId(ctx, azureId, 'vm-C', new Date(acceptedAt.getTime() + 1000))).toBe('replaced'); // a NEWER, different instance
    expect(await vms.findOne({ _id: 'v1' } as never)).not.toHaveProperty('deleting');
  });

  it('W4b P1 recordCreationIdentity writes the create id and the identity pair onto the reservation row', async () => {
    if (!mongoOn) return;
    const vmsRepo = app.get(MongoVmsRepo, { strict: false });
    const { ctx, vms } = await freshOrg();
    await vmsRepo.recordCreationIdentity(ctx, 'v1', { createdVmId: 'vm-1', createdOsDiskId: 'os-1' });
    expect(await vms.findOne({ _id: 'v1' } as never)).toMatchObject({ createId: 'v1', createdVmId: 'vm-1', createdOsDiskId: 'os-1' });
  });

  it('W4B-D4 round 4: every progress, claim and close write bumps the revision atomically; retry bookkeeping does not', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, vms, ops } = await freshOrg({ deleting: 'op_r' });
    void vms;
    await ops.insertOne(op(orgId, 'op_r', { state: 'unknown' }) as never);
    const rev = async () => (await ops.findOne({ _id: 'op_r' } as never) as unknown as { rev: number }).rev;
    await repo.write(ctx, 'op_r', 'a-0', { state: 'unknown' });
    expect(await rev()).toBe(1);
    const claimed = await repo.claim(ctx, 'op_r', 'a-0', { processBootId: 'p', attempt: 'a-1' });
    expect(claimed?.rev).toBe(2);
    expect(await repo.scheduleRetry(ctx, 'op_r', 0, { count: 1, nextAt: new Date() }, 2)).toBe(true);
    expect(await rev()).toBe(2); // bookkeeping only
    await repo.closeFailed(ctx, { _id: 'op_r', boxId: 'v1' }, 'a-1', {});
    expect(await rev()).toBe(3);
  });

  it('W4B-R5: an operation stored before `rev` existed is still retried (revision 0 matches a missing field)', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const legacy = op(orgId, 'op_legacy', { state: 'unknown' }) as unknown as Record<string, unknown>;
    delete legacy.rev;
    await ops.insertOne(legacy as never);
    expect(await repo.scheduleRetry(ctx, 'op_legacy', 0, { count: 1, nextAt: new Date() }, 0)).toBe(true);
    expect(await repo.stopRetry(ctx, 'op_legacy', 'stopped', 0)).toBe(true);
    await repo.write(ctx, 'op_legacy', 'a-0', { state: 'unknown' });
    expect(await ops.findOne({ _id: 'op_legacy' } as never)).toMatchObject({ rev: 1 });
  });

  it('W4b Part R: a try is claimed once (conditional on the count); a stopped or closed operation is not listed as due', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const t0 = new Date();
    await ops.insertMany([
      op(orgId, 'due', { boxId: 'b1', state: 'unknown' }),
      op(orgId, 'later', { boxId: 'b2', state: 'partial-failed', autoRetry: { count: 1, nextAt: new Date(t0.getTime() + 600_000), stoppedReason: null } }),
      op(orgId, 'stopped', { boxId: 'b3', state: 'unknown', autoRetry: { count: 2, nextAt: null, stoppedReason: 'needs you' } }),
      op(orgId, 'closed', { boxId: 'b4', state: 'failed', open: false }),
      op(orgId, 'acked', { boxId: 'b5', state: 'partial-failed', open: false, acknowledged: true }),
    ] as never);
    const now = new Date(); // the sweep starts AFTER these were last changed (its snapshot bound)
    expect((await repo.listDueForRetry(ctx, now)).map((o) => o._id)).toEqual(['due']);
    const next = { count: 1, nextAt: new Date(now.getTime() + 300_000) };
    const v = (await ops.findOne({ _id: 'due' } as never) as unknown as { rev: number }).rev;
    expect(await repo.scheduleRetry(ctx, 'due', 0, next, v + 1)).toBe(false); // W4B-D4: another revision claims nothing
    expect(await repo.scheduleRetry(ctx, 'due', 0, next, v)).toBe(true);
    expect(await repo.scheduleRetry(ctx, 'due', 0, next, v)).toBe(false); // the same try cannot be claimed twice
    expect(await repo.stopRetry(ctx, 'due', 'stale', v + 1)).toBe(false); // W4B-D4: another revision stops nothing
    expect(await repo.stopRetry(ctx, 'due', 'stopped after 6 automatic tries', v)).toBe(true);
    expect(await ops.findOne({ _id: 'due' } as never)).toMatchObject({ autoRetry: { count: 1, nextAt: null, stoppedReason: 'stopped after 6 automatic tries' } });
    expect(await repo.scheduleRetry(ctx, 'due', 1, { count: 2, nextAt: now }, v)).toBe(false); // a stopped one is never re-armed
  });

  it('W4B-D1 the retry list is OLDEST first, so operations that must be skipped cannot starve one that needs a retry', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const t = (m: number) => new Date(Date.now() - m * 60_000);
    // inserted newest first, so natural order and the required order differ
    await ops.insertMany([
      op(orgId, 'new', { boxId: 'b1', state: 'unknown', updatedAt: t(5) }),
      op(orgId, 'mid', { boxId: 'b2', state: 'unknown', updatedAt: t(30) }),
      op(orgId, 'old', { boxId: 'b3', state: 'running', updatedAt: t(300) }),
    ] as never);
    expect((await repo.listDueForRetry(ctx, new Date())).map((o) => o._id)).toEqual(['old', 'mid', 'new']);
    // W4B-D1 round 3: the walk is a snapshot — an operation changed after the sweep began is left for the next sweep
    expect((await repo.listDueForRetry(ctx, t(10))).map((o) => o._id)).toEqual(['old', 'mid']);
  });

  it('W4B-D1 round 2: the due list pages by (updatedAt, _id) without skipping or repeating an operation', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const same = new Date(Date.now() - 600_000);
    await ops.insertMany(Array.from({ length: 7 }, (_, i) => op(orgId, `p${i}`, { boxId: `b${i}`, state: 'unknown', updatedAt: i < 4 ? same : new Date(same.getTime() + i * 1000) })) as never);
    const seen: string[] = [];
    let after: { updatedAt: Date; _id: string } | undefined;
    for (;;) {
      const page = await repo.listDueForRetry(ctx, new Date(), after, 3);
      seen.push(...page.map((o) => o._id));
      if (page.length < 3) break;
      after = { updatedAt: page[2].updatedAt, _id: page[2]._id };
    }
    expect(seen).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  });

  it('W5 keptFrom: the NEWEST delete that kept each disk, matched without regard to id casing', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const D = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/data1';
    const step = (status: string, uid = 'uid-1', id = D) => [{ kind: 'vm', status: 'removed' }, { kind: 'data-disk', name: 'data1', resourceId: id, identity: { instanceId: uid, tags: {} }, decision: status === 'kept' ? 'keep-by-choice' : 'delete', status }];
    await ops.insertMany([
      op(orgId, 'older', { boxId: 'b1', boxName: 'first-box', state: 'completed', open: false, steps: step('kept') as never, updatedAt: new Date(Date.now() - 86_400_000) }),
      op(orgId, 'newer', { boxId: 'b2', boxName: 'second-box', state: 'completed', open: false, steps: step('kept') as never }),
      op(orgId, 'deleted', { boxId: 'b3', boxName: 'third-box', state: 'completed', open: false, steps: step('removed') as never }),
    ] as never);
    const m = await repo.keptFrom(ctx, [{ id: D.toUpperCase(), instanceId: 'uid-1' }]); // any casing of the id
    expect(m.get(D.toLowerCase())).toMatchObject({ boxName: 'second-box', operationId: 'newer' });
    // W5-E3: a later disk REUSING the name (another instance) is not attributed to the old box
    expect((await repo.keptFrom(ctx, [{ id: D, instanceId: 'uid-NEW' }])).size).toBe(0);
    expect((await repo.keptFrom(ctx, [])).size).toBe(0);
  });

  it('W5-E2 accountKeptDisks: true only when a Delete of THAT account kept a disk', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    await ops.insertMany([
      op(orgId, 'k1', { boxId: 'b1', accountId: 'acc-kept', state: 'completed', open: false, steps: [{ kind: 'vm', status: 'removed' }, { kind: 'data-disk', status: 'kept' }] as never }),
      op(orgId, 'k2', { boxId: 'b2', accountId: 'acc-none', state: 'completed', open: false, steps: [{ kind: 'vm', status: 'removed' }, { kind: 'data-disk', status: 'removed' }] as never }),
    ] as never);
    expect(await repo.accountKeptDisks(ctx, 'acc-kept')).toBe(true);
    expect(await repo.accountKeptDisks(ctx, 'acc-none')).toBe(false);
  });

  it('the view: open ones, plus finished results not yet seen from the last 7 days', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const old = new Date(Date.now() - 8 * 86_400_000);
    await ops.insertMany([
      op(orgId, 'open', { boxId: 'b1' }),
      op(orgId, 'done-unseen', { boxId: 'b2', open: false, state: 'completed' }),
      op(orgId, 'done-seen', { boxId: 'b3', open: false, state: 'completed', seenAt: new Date() }),
      op(orgId, 'done-old', { boxId: 'b4', open: false, state: 'completed', updatedAt: old }),
    ] as never);
    expect((await repo.listForView(ctx)).map((o) => o._id).sort()).toEqual(['done-unseen', 'open']);
    expect(await repo.markSeen(ctx, 'done-unseen')).toBe(true);
    expect(await repo.markSeen(ctx, 'done-unseen')).toBe(false); // the first view is the one recorded
    expect((await repo.listForView(ctx)).map((o) => o._id)).toEqual(['open']);
  });

  it('W6 review R5-2: EVERY open operation is in the view — 60 newer finished results never hide an older open one', async () => {
    if (!mongoOn) return;
    const { ctx, orgId, ops } = await freshOrg();
    const t = (minAgo: number) => new Date(Date.now() - minAgo * 60_000);
    const open = Array.from({ length: 55 }, (_, i) => op(orgId, `open-${i}`, { boxId: `ob${i}`, state: 'unknown', updatedAt: t(30 + i) }));
    open.push(op(orgId, 'open-ancient', { boxId: 'ob-ancient', state: 'unknown', updatedAt: t(10 * 24 * 60) })); // older than 7 days
    const finished = Array.from({ length: 60 }, (_, i) => op(orgId, `done-${String(i).padStart(2, '0')}`, { boxId: `fb${i}`, open: false, state: 'completed', updatedAt: t(i + 1) }));
    await ops.insertMany([...open, ...finished,
      op(orgId, 'done-seen', { boxId: 'fseen', open: false, state: 'completed', seenAt: new Date() }),
      op(orgId, 'done-old', { boxId: 'fold', open: false, state: 'completed', updatedAt: t(8 * 24 * 60) }),
    ] as never);
    const ids = (await repo.listForView(ctx)).map((o) => o._id);
    expect(ids.filter((id) => id.startsWith('open-')).sort()).toEqual(open.map((o) => o._id).sort()); // all 56, uncapped
    // only finished results are capped: the 50 NEWEST (done-00 … done-49), seen and older-than-7-days excluded
    expect(ids.filter((id) => id.startsWith('done-')).sort()).toEqual(Array.from({ length: 50 }, (_, i) => `done-${String(i).padStart(2, '0')}`));
  });
});
