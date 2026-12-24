process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ClientSession, Document } from 'mongodb';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { StopPowerObservationStore, type PowerObservation, type PowerWriteToken } from '../src/mt-events/stop-runtime/power-observation';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoVmsRepo, type VmDoc } from '../src/org/repos/vms.repo';

const ctx: OrgContext = { userId: 'power-test', orgId: 'powerorg', role: 'org-admin', subtreeIds: ['powerorg'] };
const other: OrgContext = { ...ctx, orgId: 'powerother', subtreeIds: ['powerother'] };
const time = (second: number) => new Date(Date.UTC(2026, 10, 3, 10, 0, second));
const path = (name: string) => '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/' + name;
interface Mirror extends Document { _id: string; orgId: string; accountId: string; azureId: string; observedPowerVersion: number; observedPowerState: string; powerState: string }
describe('Atomic power observation primitive — actual Mongo mirror CAS, not the production worker hook', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, causes: DurableCauseStore, power: StopPowerObservationStore;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); orgs = app.get(OrgStore);
    causes = new DurableCauseStore(orgs, mongo); power = new StopPowerObservationStore(orgs, mongo, causes);
  }, 60000);
  afterAll(async () => { await app?.close(); });
  async function seed(name: string, context = ctx) {
    await orgs.ensureProvisioned(context.orgId);
    await orgs.for(context.orgId).collection<Mirror>('vms').insertOne({ _id: path(name).toLowerCase(), orgId: context.orgId,
      accountId: name, azureId: path(name).toLowerCase(), observedPowerVersion: 0, observedPowerState: 'unknown', powerState: 'starting' });
  }
  const observation = (name: string, id: string, second: number, powerState: string, vmId: string | null = 'vm') : PowerObservation => ({
    observationId: id, accountId: name, resourceId: path(name), vmId, readStartedAt: new Date(time(second).getTime() - 1), observedAt: time(second), powerState, priority: 'spot',
  });
  const mirror = (input: PowerObservation, context = ctx) => async (session: ClientSession, token: PowerWriteToken) => {
    const r = await orgs.for(context.orgId).collection<Mirror>('vms').updateOne({ _id: input.resourceId.toLowerCase(), orgId: context.orgId,
      observedPowerVersion: token.powerVersion - 1 }, { $set: { observedPowerVersion: token.powerVersion,
      observedPowerState: input.powerState, vmId: token.vmId, observedAt: token.observedAt } }, { session });
    return r.matchedCount === 1;
  };
  const commit = async (input: PowerObservation, context = ctx) => power.commit(context,
    await power.prepare(context, input.accountId, input.resourceId), input, mirror(input, context));
  const count = (name: string, context = ctx) => orgs.for(context.orgId).collection('stop_evidence').countDocuments({ accountId: name });
  const repositoryMirror = (input: PowerObservation, context = ctx) => (session: ClientSession, token: PowerWriteToken) =>
    new MongoVmsRepo(orgs).mirrorPowerObservation(context, { _id: input.resourceId.toLowerCase(), accountId: input.accountId,
      azureId: input.resourceId.toLowerCase(), name: input.accountId, resourceGroup: 'r', region: 'eastus', size: 'size',
      priority: 'spot', maxPrice: null, powerState: input.powerState, desiredState: 'running', project: null,
      tagsJson: {}, lastSeenAt: input.observedAt, evictedAt: new Date(0), lastAction: 'deallocate', spotStartFailures: 999 }, token, session);
  const repoCommit = async (input: PowerObservation, context = ctx) => power.commit(context,
    await power.prepare(context, input.accountId, input.resourceId), input, repositoryMirror(input, context));
  it('real VM repository callback records actual power and identity, preserving marker/intent/cost fields', async () => {
    const name = 'repo-fields'; await seed(name);
    const collection = orgs.for(ctx.orgId).collection<VmDoc>('vms');
    await collection.updateOne({ accountId: name }, { $set: { evictedAt: time(0), lastAction: 'start', spotStartFailures: 2, computeRatePerHr: 0.2 } });
    const first = observation(name, 'first', 1, 'running'); expect((await repoCommit(first)).outcome).toBe('written');
    await new MongoVmsRepo(orgs).applyManualIntent(ctx, path(name).toLowerCase(), { powerState: 'deallocated' });
    const down = observation(name, 'down', 2, 'deallocated'); expect((await repoCommit(down)).outcome).toBe('written');
    expect(await count(name)).toBe(1);
    const row = await collection.findOne({ accountId: name });
    expect(row).toMatchObject({ observedPowerState: 'deallocated', observedPowerVersion: 2, observedVmId: 'vm', vmId: 'vm',
      lastAction: 'start', spotStartFailures: 2, computeRatePerHr: 0.2, evictedAt: time(0) });
  });
  it('real repository refuses older replacement reads, keeps the delete fence, and accepts a provably newer instance', async () => {
    const name = 'repo-replacement'; await seed(name);
    const collection = orgs.for(ctx.orgId).collection<VmDoc>('vms');
    await collection.updateOne({ accountId: name }, { $set: { vmId: 'new', vmIdSeenAt: time(3), deleting: 'new-delete' } });
    expect((await repoCommit(observation(name, 'old-read', 2, 'deallocated', 'old'))).outcome).toBe('refused');
    expect(await power.prepare(ctx, name, path(name))).toBe(0);
    expect(await collection.findOne({ accountId: name })).toMatchObject({ vmId: 'new', deleting: 'new-delete', observedPowerVersion: 0 });
    const fresh = observation(name, 'fresh', 4, 'running', 'newer'); expect((await repoCommit(fresh)).outcome).toBe('written');
    const row = await collection.findOne({ accountId: name }); expect(row?.vmId).toBe('newer'); expect(row?.deleting).toBeUndefined();
    expect(await count(name)).toBe(0);
  });
  it('real repository never recreates a removed row or moves a row under a different account', async () => {
    const name = 'repo-gone'; await seed(name);
    const collection = orgs.for(ctx.orgId).collection<VmDoc>('vms');
    const input = observation(name, 'gone', 1, 'running'); await collection.deleteOne({ accountId: name });
    expect((await repoCommit(input)).outcome).toBe('refused'); expect(await power.prepare(ctx, name, path(name))).toBe(0);
    await seed(name); await collection.updateOne({ accountId: name }, { $set: { accountId: 'other-account' } });
    expect((await repoCommit(input)).outcome).toBe('refused'); expect(await count(name)).toBe(0);
  });
  it('real repository preserves known VM identity through a missing cloud identity and rollback undoes its actual write', async () => {
    const name = 'repo-gap'; await seed(name); await repoCommit(observation(name, 'first', 1, 'running'));
    const gap = observation(name, 'gap', 2, 'deallocated', null); await repoCommit(gap);
    const collection = orgs.for(ctx.orgId).collection<VmDoc>('vms');
    expect(await collection.findOne({ accountId: name })).toMatchObject({ vmId: 'vm', observedVmId: null, observedPowerVersion: 2 });
    const down = observation(name, 'abort', 3, 'deallocated');
    await expect(mongo.withTransaction(async session => {
      await power.commit(ctx, await power.prepare(ctx, name, path(name)), down, repositoryMirror(down), session); throw Error('repository rollback');
    })).rejects.toThrow('repository rollback');
    expect(await collection.findOne({ accountId: name })).toMatchObject({ observedVmId: null, observedPowerVersion: 2 });
    expect(await count(name)).toBe(0);
  });
  it('two concurrent identical cloud observations create one transition; receipt replay never calls the mirror twice', async () => {
    const name = 'concurrent'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    const version = await power.prepare(ctx, name, path(name));
    const inputs = [observation(name, 'down-a', 1, 'deallocated'), observation(name, 'down-b', 1, 'deallocated')];
    const results = await Promise.all(inputs.map(i => power.commit(ctx, version, i, mirror(i))));
    expect(results.filter(r => r.outcome === 'written')).toHaveLength(1); expect(results.filter(r => r.outcome === 'refused')).toHaveLength(1);
    expect(await count(name)).toBe(1);
    const winner = inputs[results.findIndex(r => r.outcome === 'written')], callback = jest.fn(mirror(winner));
    const duplicate = await power.commit(ctx, version, winner, callback); expect(duplicate.outcome).toBe('duplicate'); expect(callback).not.toHaveBeenCalled();
    expect((await orgs.for(ctx.orgId).collection<Mirror>('vms').findOne({ _id: path(name).toLowerCase() }))?.observedPowerVersion).toBe(2);
  });
  it('mirror failure and caller-owned transaction abort leave neither a transition nor a new observation version', async () => {
    const name = 'rollback'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    const version = await power.prepare(ctx, name, path(name)), down = observation(name, 'down', 1, 'deallocated');
    await expect(power.commit(ctx, version, down, async (session, token) => { await mirror(down)(session, token); throw Error('mirror downstream failure'); })).rejects.toThrow('downstream');
    await expect(mongo.withTransaction(async session => { await power.commit(ctx, version, down, mirror(down), session); throw Error('caller abort'); })).rejects.toThrow('caller abort');
    expect(await count(name)).toBe(0); expect(await power.prepare(ctx, name, path(name))).toBe(version);
    expect((await orgs.for(ctx.orgId).collection<Mirror>('vms').findOne({ _id: path(name).toLowerCase() }))?.observedPowerVersion).toBe(1);
    expect((await commit(down)).outcome).toBe('written'); expect(await count(name)).toBe(1);
  });
  it('crash after the final receipt write rolls back mirror, history, evidence and pending generation together', async () => {
    const name = 'receipt-abort'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    const version = await power.prepare(ctx, name, path(name)), down = observation(name, 'down', 1, 'deallocated');
    const original = orgs.for.bind(orgs), fault = jest.spyOn(orgs, 'for').mockImplementation(orgId => {
      const tenant = original(orgId), collection = tenant.collection.bind(tenant);
      return Object.assign(Object.create(tenant), { collection: (name: Parameters<typeof collection>[0]) => {
        const c = collection(name); if (name !== 'stop_observations') return c;
        return Object.assign(Object.create(c), { insertOne: async (...args: Parameters<typeof c.insertOne>) => { await c.insertOne(...args); throw Error('receipt crash'); } });
      } });
    });
    try { await expect(power.commit(ctx, version, down, mirror(down))).rejects.toThrow('receipt crash'); } finally { fault.mockRestore(); }
    expect(await count(name)).toBe(0); expect(await power.prepare(ctx, name, path(name))).toBe(version);
    const restarted = new StopPowerObservationStore(orgs, mongo, new DurableCauseStore(orgs, mongo));
    expect((await restarted.commit(ctx, version, down, mirror(down))).outcome).toBe('written'); expect(await count(name)).toBe(1);
  });
  it('replacement at the same resource path resets the stable baseline instead of inventing a cross-VM stop', async () => {
    const name = 'replacement'; await seed(name); await commit(observation(name, 'old', 0, 'running', 'vm-old'));
    const newer = await commit(observation(name, 'new', 1, 'deallocated', 'vm-new'));
    expect(newer.outcome).toBe('written'); if (newer.outcome !== 'refused') expect(newer.receipt.transition).toBeNull();
    expect(await count(name)).toBe(0);
    const running = await commit(observation(name, 'new-running', 2, 'running', 'vm-new'));
    if (running.outcome !== 'refused') expect(running.receipt.transition).toBe('down->running');
    expect(await count(name)).toBe(1);
  });
  it('transitional reads preserve the stable baseline; optimistic manual display state is never observed power evidence', async () => {
    const name = 'transitional'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    const headId = causeDigest([name, path(name).toLowerCase()]), retained = new Date(Date.now() - 60 * 60_000);
    await orgs.for(ctx.orgId).collection<Document & { _id: string }>('stop_resource_heads').updateOne({ _id: headId }, { $set: { stableReceivedAt: retained } });
    await orgs.for(ctx.orgId).collection<Mirror>('vms').updateOne({ _id: path(name).toLowerCase() }, { $set: { powerState: 'deallocated' } });
    await commit(observation(name, 'stopping', 1, 'stopping'));
    expect((await orgs.for(ctx.orgId).collection<Document & { _id: string }>('stop_resource_heads').findOne({ _id: headId }))?.stableReceivedAt).toEqual(retained);
    await commit(observation(name, 'down', 2, 'deallocated')); await commit(observation(name, 'starting', 3, 'starting')); await commit(observation(name, 'running', 4, 'running'));
    expect(await count(name)).toBe(2);
    expect((await orgs.for(ctx.orgId).collection<Mirror>('vms').findOne({ _id: path(name).toLowerCase() }))?.powerState).toBe('deallocated');
  });
  it('missing incarnation proof clears the baseline; later rediscovery cannot manufacture a stop/recovery across the gap', async () => {
    const name = 'unknown'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    await commit(observation(name, 'unknown', 1, 'deallocated', null)); await commit(observation(name, 'known', 2, 'running'));
    expect(await count(name)).toBe(0);
  });
  it('stale snapshots, stale times and refused mirror CAS do not consume a history/power generation', async () => {
    const name = 'stale'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    const version = await power.prepare(ctx, name, path(name)), down = observation(name, 'down', 1, 'deallocated');
    expect((await power.commit(ctx, 0, down, mirror(down))).outcome).toBe('refused');
    expect((await power.commit(ctx, version, down, async () => false)).outcome).toBe('refused');
    const callback = jest.fn(mirror(down));
    expect((await power.commit(ctx, version, observation(name, 'old-time', -1, 'deallocated'), callback)).outcome).toBe('refused');
    expect(callback).not.toHaveBeenCalled(); expect(await power.prepare(ctx, name, path(name))).toBe(version); expect(await count(name)).toBe(0);
  });
  it('an expired90day baseline cannot become a fresh transition from an old head summary', async () => {
    const name = 'horizon'; await seed(name); await commit(observation(name, 'initial', 0, 'running'));
    await orgs.for(ctx.orgId).collection<Document & { _id: string }>('stop_resource_heads').updateOne({ _id: causeDigest([name, path(name).toLowerCase()]) },
      { $set: { stableReceivedAt: new Date(Date.now() - 91 * 24 * 60 * 60_000) } });
    const down = await commit(observation(name, 'down', 1, 'deallocated'));
    expect(down.outcome).toBe('written'); if (down.outcome !== 'refused') { expect(down.receipt.coverage).toBe('baseline-expired'); expect(down.receipt.transition).toBeNull(); }
    expect(await count(name)).toBe(0);
  });
  it('equal account/resource/observation IDs in another org cannot share a mirror, stable baseline or stop fact', async () => {
    const name = 'twoorgs'; await seed(name); await seed(name, other);
    await Promise.all([commit(observation(name, 'initial', 0, 'running')), commit(observation(name, 'initial', 0, 'running'), other)]);
    await commit(observation(name, 'down', 1, 'deallocated'));
    expect(await count(name)).toBe(1); expect(await count(name, other)).toBe(0);
    expect((await orgs.for(other.orgId).collection<Mirror>('vms').findOne({ _id: path(name).toLowerCase() }))?.observedPowerState).toBe('running');
  });
});
