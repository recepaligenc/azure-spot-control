/** AC9: real isolated Mongo transactions, controlled read-only Azure, fake deployment supervisor.
 * This does not stop the deployed stack or start a real old binary.
 */
import { OwnershipRollback, type RollbackObservation } from '../src/org/ownership/ownership-rollback';
import { OwnershipOperationsService } from '../src/org/ownership/ownership-operations.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { ClaimView } from '../src/org/ownership/ownership-record';
import { boot, shutdown, seedUsers, adminOfNewOrg, armId, claimDoc, auditRows, type Booted, type Actor, SUB, RG } from './ownership-ops-harness';

describe('offline ownership rollback acceptance (isolated Mongo, fake supervisor)', () => {
  let b: Booted; let A: Actor; let seq = 0;
  let stopped: boolean;
  const oldStart = jest.fn();
  const writers = { assertStopped: jest.fn(async () => { if (!stopped) throw new Error('writer running'); }) };
  const observation = (claim: ClaimView, observed: RollbackObservation['observed'] = 'ours'): RollbackObservation => ({
    orgId: claim.orgId, accountId: claim.accountId!, resourceId: claim._id, instanceId: claim.azure.instanceId, readAt: new Date(), observed,
  });
  const observer = jest.fn(async (claim: ClaimView) => observation(claim));
  const command = () => new OwnershipRollback(b.mongo, b.app.get(MongoAuditRepo), writers, observer);
  const apply = async (force = true) => {
    const receipt = await command().run({ apply: true, force, actor: 'operator:test' });
    if (receipt.legacyStartAllowed) oldStart();
    return receipt;
  };
  const op = async () => {
    const name = `rollback-${++seq}`; const id = armId(name).toLowerCase();
    const result = await b.app.get(OwnershipOperationsService).begin({ ctx: A.ctx, accountId: A.accountId, request: 'adopt', actor: 'test',
      azure: { resourceId: id, subscriptionId: SUB, resourceGroup: RG, name, instanceId: 'original-instance' }, vmAzureId: armId(name), account: null,
      observe: async () => ({ observed: 'unmanaged', tagNames: [], readAt: new Date() }) });
    if (result.kind !== 'run') throw new Error('expected operation');
    result.handle.stop();
    await b.mongo.registryCollection('vm_claims').updateOne({ _id: id, orgId: A.orgId } as never, { $set: { 'op.writes':
      ['issuing', 'unknown', 'accepted'].map((state, seq) => ({ seq, state, kind: 'vm-tags-merge', resourceId: id, intent: { private: 'archived-only' }, issueBy: new Date(), ...(state === 'accepted' ? { poller: 'private-poller' } : {}) })) } });
    return id;
  };
  beforeAll(async () => {
    b = await boot(); await seedUsers(b.app, ['rollback-owner']);
    A = await adminOfNewOrg(b.app, 'rollback-owner', 'Rollback exercise');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });
  beforeEach(async () => {
    await b.mongo.registryCollection('vm_claims').deleteMany({ orgId: A.orgId });
    await b.mongo.registryCollection('rollback_unresolved_writes').deleteMany({ orgId: A.orgId });
    stopped = true; oldStart.mockClear(); writers.assertStopped.mockClear(); observer.mockReset();
    observer.mockImplementation(async claim => observation(claim));
  });
  afterEach(() => jest.restoreAllMocks());

  it('dry-run reads but never converts; non-forced unfinished work refuses', async () => {
    const id = await op();
    expect(await command().run({ actor: 'operator:test', force: true })).toMatchObject({ planned: 1, converted: 0, archived: 0, legacyStartAllowed: false });
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' });
    await expect(apply(false)).rejects.toThrow('explicit force');
    expect(oldStart).not.toHaveBeenCalled();
  });
  it('archives ALL unresolved entries with audit and converts ours to old-compatible confirmed before old-start', async () => {
    const id = await op();
    expect(await apply()).toMatchObject({ converted: 1, archived: 3, legacyStartAllowed: true });
    const row = await claimDoc(b, id);
    expect(row).toMatchObject({ state: 'confirmed', nonce: 'none', accountId: A.accountId, orgId: A.orgId, claimedAt: expect.any(Date) });
    expect(row!.op).toBeUndefined();
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId, azureId: id })).toBe(3);
    const facts = await auditRows(b, A.orgId, { action: 'ownership-rollback', vmAzureId: id });
    expect(facts).toHaveLength(1); expect(JSON.stringify(facts)).not.toMatch(/private-poller|archived-only/);
    expect(oldStart).toHaveBeenCalledTimes(1);
    expect(await apply()).toMatchObject({ converted: 0, archived: 0, legacyStartAllowed: true });
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId, azureId: id })).toBe(3);
  });
  it.each(['not-ours', 'absent'] as const)('fresh %s removes the claim only after unresolved archive', async observed => {
    const id = await op(); observer.mockImplementation(async claim => observation(claim, observed));
    await apply(); expect(await claimDoc(b, id)).toBeNull();
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId, azureId: id })).toBe(3);
  });
  it('unreadable second VM aborts preflight before ANY conversion', async () => {
    const id = await op(); const second = await op();
    observer.mockImplementation(async claim => { if (claim._id === second) throw new Error('provider denied'); return observation(claim); });
    await expect(apply()).rejects.toThrow('provider denied');
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' });
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId })).toBe(0);
    expect(oldStart).not.toHaveBeenCalled();
  });
  it('an audit failure rolls back archive and conversion together', async () => {
    const id = await op(); jest.spyOn(b.app.get(MongoAuditRepo), 'append').mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(apply()).rejects.toThrow('audit unavailable');
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' });
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId })).toBe(0);
    expect(oldStart).not.toHaveBeenCalled();
  });
  it.each(['wrong-instance', 'wrong-account', 'stale', 'invalid-date'] as const)('refuses %s evidence without conversion', async why => {
    const id = await op(); observer.mockImplementation(async claim => ({ ...observation(claim),
      ...(why === 'wrong-instance' ? { instanceId: 'replacement' } : why === 'wrong-account' ? { accountId: 'other' } : { readAt: why === 'invalid-date' ? new Date(NaN) : new Date(0) }) }));
    await expect(apply()).rejects.toThrow('matching identity');
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' }); expect(oldStart).not.toHaveBeenCalled();
  });
  it('refuses while a writer runs, before even observing the provider', async () => {
    await op(); stopped = false; await expect(apply()).rejects.toThrow('writer running');
    expect(observer).not.toHaveBeenCalled(); expect(oldStart).not.toHaveBeenCalled();
  });
  it('removes released/unclaimed rows and preserves legacy confirmed fields for old getTime readers', async () => {
    const ids = ['released', 'unclaimed', 'confirmed'].map(state => armId(`legacy-${state}`).toLowerCase());
    const date = new Date('2026-01-01T00:00:00Z');
    for (let n = 0; n < ids.length; n++) await b.mongo.registryCollection('vm_claims').insertOne({ _id: ids[n], orgId: A.orgId,
      accountId: A.accountId, state: ['released', 'unclaimed', 'confirmed'][n], nonce: 'legacy-nonce', claimedAt: date, receipts: [], gen: 2,
      azure: { resourceId: ids[n], subscriptionId: SUB, resourceGroup: RG, name: `legacy-${n}` } } as never);
    expect(await apply(false)).toMatchObject({ planned: 2, converted: 2, archived: 0, legacyStartAllowed: true });
    expect(await claimDoc(b, ids[0])).toBeNull(); expect(await claimDoc(b, ids[1])).toBeNull();
    const row = await claimDoc(b, ids[2]);
    expect(row!.claimedAt.getTime()).toBe(date.getTime()); expect(row!.nonce).toBe('legacy-nonce');
    expect(observer).not.toHaveBeenCalled();
  });
  it('changed operation during the second read loses the conversion compare-and-set', async () => {
    const id = await op(); let reads = 0;
    observer.mockImplementation(async claim => {
      if (++reads === 2) await b.mongo.registryCollection('vm_claims').updateOne({ _id: id, orgId: A.orgId } as never, { $inc: { 'op.step': 1 } });
      return observation(claim);
    });
    await expect(apply()).rejects.toThrow('claim changed');
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' });
    expect(await b.mongo.registryCollection('rollback_unresolved_writes').countDocuments({ orgId: A.orgId })).toBe(0);
    expect(oldStart).not.toHaveBeenCalled();
  });
  it('a writer becoming active after a fresh read blocks all conversions', async () => {
    const id = await op(); observer.mockImplementation(async claim => { stopped = false; return observation(claim); });
    await expect(apply()).rejects.toThrow('writer running');
    expect(await claimDoc(b, id)).toMatchObject({ state: 'op' }); expect(oldStart).not.toHaveBeenCalled();
  });
  it('a new unsafe claim after conversions is caught by final verification before old-start', async () => {
    const id = await op(); const unexpected = armId('unexpected-writer-row').toLowerCase();
    writers.assertStopped.mockImplementation(async () => {
      if (!stopped) throw new Error('writer running');
      if ((await claimDoc(b, id))?.state === 'confirmed' && !(await claimDoc(b, unexpected))) {
        await b.mongo.registryCollection('vm_claims').insertOne({ _id: unexpected, orgId: A.orgId, state: 'unclaimed', nonce: 'none', claimedAt: new Date() } as never);
      }
    });
    try {
      await expect(apply()).rejects.toThrow('unsafe shape remains');
      expect(oldStart).not.toHaveBeenCalled();
    } finally { writers.assertStopped.mockImplementation(async () => { if (!stopped) throw new Error('writer running'); }); }
  });

});
