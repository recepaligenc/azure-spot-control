/** Actual independent AppModules/Mongo clients; controlled Azure reads, no live provider mutations. */
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { OwnershipModule } from '../src/org/ownership/ownership.module';
import { OwnershipSettlementService } from '../src/org/ownership/ownership-settlement.service';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { boot, seedUsers, seedBox, adminOfNewOrg, armId, claimDoc, auditRows, FakeAzure, type Booted, type Actor } from './ownership-ops-harness';

const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open }; };

describe('background ownership settlement and cross-instance quarantine ordering', () => {
  let first: Booted; let peer: Booted; let A: Actor; let B: Actor;
  const cloud = new FakeAzure();
  const worker = (app: Booted) => app.app.get(OwnershipSettlementService);
  const claims = () => first.mongo.registryCollection('vm_claims');
  const unknown = async (name: string) => {
    cloud.addVm(name); cloud.queue.claim = ['unknown'];
    await expect(first.app.get(MtGovernanceService).adopt(A.ctx, A.accountId, armId(name), A.username)).rejects.toMatchObject({ status: 409 });
    await claims().updateOne({ _id: armId(name).toLowerCase() } as never,
      { $set: { 'op.renewedAt': new Date(0), 'op.writes.0.issueBy': new Date(0) } });
    return (await claimDoc(first, armId(name)))!;
  };
  const facts = (name: string) => auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name).toLowerCase() });

  beforeAll(async () => {
    first = await boot({ azure: cloud });
    await seedUsers(first.app, ['settle-own-a', 'settle-own-b']);
    A = await adminOfNewOrg(first.app, 'settle-own-a', 'Settlement A');
    B = await adminOfNewOrg(first.app, 'settle-own-b', 'Settlement B');
    peer = await boot({ azure: cloud, resetDatabase: false });
    expect(peer.mongo).not.toBe(first.mongo);
    expect(worker(first)).toBe(first.moduleRef.select(OwnershipModule).get(OwnershipSettlementService, { strict: true }));
    expect((worker(first) as unknown as { repo: OwnershipRepo }).repo).toBe(first.app.get(OwnershipRepo));
  }, 180_000);
  beforeEach(async () => {
    jest.restoreAllMocks();
    await claims().deleteMany({ orgId: A.orgId });
    await claims().deleteMany({ orgId: B.orgId });
    cloud.vms.clear(); cloud.queue = { claim: [], remove: [], disk: [], ip: [] };
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await peer?.app.close();
    if (first?.mongoOn) await first.mongo.tenantDbForOrgStore().dropDatabase();
    await first?.app.close();
  });

  it('settles a due write without a user retry, phase advance, takeover or cloud write; survives app reconstruction', async () => {
    const name = 'job-due'; const before = await unknown(name); const sends = { ...cloud.sends };
    const result = await worker(first).runOnce();
    expect(result).toMatchObject({ scanned: 1, settled: 1, failed: 0 });
    expect(await claimDoc(peer, armId(name))).toMatchObject({ op: { id: before.op.id, phase: before.op.phase, attempt: 'none', writes: [{ state: 'resolved-settled' }] } });
    expect(cloud.sends).toEqual(sends);
    expect(await facts(name)).toHaveLength(1);
    await peer.app.close();
    peer = await boot({ azure: cloud, resetDatabase: false });
    expect((await worker(peer).runOnce()).settled).toBe(0);
    expect(await facts(name)).toHaveLength(1);
    expect(cloud.sends).toEqual(sends);
  });

  it('two schedulers settle once and retain exactly one notification', async () => {
    const name = 'job-concurrent'; await unknown(name); const sends = { ...cloud.sends };
    const results = await Promise.all([worker(first).runOnce(), worker(peer).runOnce()]);
    expect(results.reduce((n, r) => n + r.settled, 0)).toBe(1);
    expect(results.every(r => r.failed === 0)).toBe(true);
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('resolved-settled');
    expect(await facts(name)).toHaveLength(1);
    expect(cloud.sends).toEqual(sends);
  });

  it('keeps the mirror Azure ID spelling so a background settlement appears on the actual box timeline', async () => {
    const name = 'job-mixed-case-timeline'; await unknown(name);
    const box = await seedBox(first, A, name);
    expect(box.azureId).not.toBe(box.azureId.toLowerCase());
    expect((await worker(peer).runOnce()).settled).toBe(1);
    expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: box.azureId })).toHaveLength(1);
  });

  it('an ahead application clock cannot bypass Mongo quiet time or produce a premature notification', async () => {
    const name = 'job-clock-skew'; await unknown(name);
    await claims().updateOne({ _id: armId(name).toLowerCase() } as never,
      { $set: { 'op.writes.0.issueBy': new Date(Date.now() + 60_000) } });
    const now = Date.now(); const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 2 * 3600_000);
    try { expect((await worker(peer).runOnce()).settled).toBe(0); } finally { clock.mockRestore(); }
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('unknown');
    expect(await facts(name)).toHaveLength(0);
  });

  it.each(['foreign account', 'different subscription', 'replaced instance'])(
    'keeps %s evidence unresolved without crossing the account boundary', async scenario => {
      const name = `job-bind-${scenario.split(' ')[0]}`; await unknown(name);
      const patch = scenario === 'foreign account' ? { accountId: B.accountId }
        : scenario === 'different subscription' ? { 'azure.subscriptionId': 'not-this-account' }
          : { 'azure.instanceId': 'old-instance' };
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: patch });
      const read = jest.spyOn(cloud.compute, 'getVmIdentityTags');
      const sends = { ...cloud.sends };
      expect((await worker(peer).runOnce()).settled).toBe(0);
      if (scenario !== 'replaced instance') expect(read).not.toHaveBeenCalled();
      expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('unknown');
      expect(await facts(name)).toHaveLength(0);
      expect(cloud.sends).toEqual(sends);
    },
  );

  it('bounded round-robin scanning reaches a later healthy candidate despite 25 permanently unreadable rows', async () => {
    const base = await unknown('fair-00');
    for (let i = 1; i <= 25; i++) {
      const name = `fair-${String(i).padStart(2, '0')}`; cloud.addVm(name);
      const id = armId(name).toLowerCase();
      await claims().insertOne({ ...base, _id: id, azure: { ...base.azure, resourceId: id, name },
        op: { ...base.op, id: `op-fair-${i}`, writes: base.op.writes.map((w: Record<string, unknown>) => ({ ...w, resourceId: id })) } } as never);
    }
    const actual = cloud.compute.getVmIdentityTags;
    jest.spyOn(cloud.compute, 'getVmIdentityTags').mockImplementation(async (...args) => {
      if (args[2] !== 'fair-25') throw new Error('account read unavailable');
      return actual(...args);
    });
    const firstPass = await worker(peer).runOnce();
    expect(firstPass).toMatchObject({ scanned: 25, settled: 0, failed: 25 });
    expect(await worker(peer).runOnce()).toMatchObject({ scanned: 1, settled: 1, failed: 0 });
    expect((await claimDoc(first, armId('fair-25')))!.op.writes[0].state).toBe('resolved-settled');
  });

  it('a newer no-change observation fences an older mark; generic mirror writes cannot restore the stale token', async () => {
    const name = 'ordering-mark'; const box = await seedBox(first, A, name);
    const oldRepo = new MongoVmsRepo(first.store); const newRepo = new MongoVmsRepo(peer.store);
    const old = await oldRepo.beginQuarantineObservation(A.ctx, A.accountId);
    const staleRow = (await oldRepo.get(A.ctx, box._id))!;
    const newer = await newRepo.beginQuarantineObservation(A.ctx, A.accountId);
    expect(newer.versions.get(box.azureId)).toBe(old.versions.get(box.azureId)); // NO marker change
    await oldRepo.upsertByAzureId(A.ctx, box.azureId, staleRow);
    expect(await oldRepo.markQuarantinedIfUnchanged(A.ctx, box.azureId, 'tag-drift', old.versions.get(box.azureId)!, old.token)).toBe(false);
    expect(await newRepo.markQuarantinedIfUnchanged(A.ctx, box.azureId, 'tag-drift', newer.versions.get(box.azureId)!, newer.token)).toBe(true);
  });

  it('a newer no-change observation fences an older clear and stays scoped to its account and org', async () => {
    const box = await seedBox(first, A, 'ordering-clear', { quarantinedAt: new Date(), quarantineVersion: 4, quarantineReason: 'tag-drift' });
    const oldRepo = new MongoVmsRepo(first.store); const newRepo = new MongoVmsRepo(peer.store);
    const old = await oldRepo.beginQuarantineObservation(A.ctx, A.accountId);
    await newRepo.beginQuarantineObservation(B.ctx, B.accountId);
    expect((await oldRepo.get(A.ctx, box._id))!.quarantineObservationId).toBe(old.token);
    const newer = await newRepo.beginQuarantineObservation(A.ctx, A.accountId);
    expect(await oldRepo.clearQuarantineIfUnchanged(A.ctx, box.azureId, 4, undefined, old.token)).toBe(false);
    expect(await newRepo.clearQuarantineIfUnchanged(A.ctx, box.azureId, 4, undefined, newer.token)).toBe(true);
  });

  it('shutdown waits for an admitted read and refuses late settlement or another pass', async () => {
    const name = 'job-shutdown'; await unknown(name);
    const entered = gate(); const held = gate(); const actual = cloud.compute.getVmIdentityTags;
    jest.spyOn(cloud.compute, 'getVmIdentityTags').mockImplementation(async (...args) => {
      const value = await actual(...args); entered.open(); await held.p; return value;
    });
    const job = worker(peer); const pass = job.runOnce();
    await entered.p;
    let stopped = false; const drain = job.onModuleDestroy().then(() => { stopped = true; });
    try {
      await Promise.resolve(); expect(stopped).toBe(false);
      expect((await job.runOnce()).scanned).toBe(0);
    } finally { held.open(); await pass; await drain; }
    expect(stopped).toBe(true);
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('unknown');
    expect(await facts(name)).toHaveLength(0);
  });
});
