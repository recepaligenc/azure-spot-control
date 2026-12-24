/** Independent Nest containers and Mongo clients share durable state, with a controlled Azure port.
 * A reconstructed AppModule is an application restart, not a real Azure or OS-process crash test.
 */
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { OwnershipOperationsService, observeVm, type BeginInput } from '../src/org/ownership/ownership-operations.service';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { QuietWindowNotElapsedError, resolveUnknownAfterQuietWindow, sessionOf } from '../src/org/ownership/ownership-ledger';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import {
  boot, seedUsers, seedBox, adminOfNewOrg, armId, claimDoc, auditRows, FakeAzure, CrashError,
  type Booted, type Actor, SUB, RG,
} from './ownership-ops-harness';

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>(resolve => { open = resolve; });
  return { p, open };
};

describe('ownership settlement across independent API instances and application restart', () => {
  let first: Booted;
  let peer: Booted;
  let A: Actor;
  let B: Actor;
  const cloud = new FakeAzure();
  const ops = (app: Booted) => app.app.get(OwnershipOperationsService);
  const gov = (app: Booted) => app.app.get(MtGovernanceService);
  const adopt = (app: Booted, name: string, actor = A) => gov(app).adopt(actor.ctx, actor.accountId, armId(name), `user:${actor.username}`);
  const quiet = (name: string) => first.mongo.registryCollection('vm_claims').updateOne(
    { _id: armId(name).toLowerCase() } as never,
    { $set: { 'op.renewedAt': new Date(0), 'op.writes.0.issueBy': new Date(0) } },
  );
  const input = (name: string, actor = A): BeginInput => ({
    ctx: actor.ctx, accountId: actor.accountId, request: 'adopt', actor: `user:${actor.username}`,
    azure: { resourceId: armId(name).toLowerCase(), subscriptionId: SUB, resourceGroup: RG, name },
    vmAzureId: armId(name), account: null,
    observe: () => observeVm(cloud.compute as never, {} as never, RG, name, actor.nonce),
  });
  const unknown = async (name: string) => {
    cloud.addVm(name);
    cloud.queue.claim = ['unknown'];
    await expect(adopt(first, name)).rejects.toMatchObject({ status: 409 });
    await quiet(name);
    return (await first.app.get(OwnershipRepo).get(armId(name)))!;
  };
  const restartPeer = async () => {
    const oldMongo = peer.mongo;
    await peer.app.close();
    peer = await boot({ azure: cloud, resetDatabase: false });
    expect(peer.mongo).not.toBe(oldMongo);
    expect(peer.app.get(OwnershipRepo)).not.toBe(first.app.get(OwnershipRepo));
  };

  beforeAll(async () => {
    first = await boot({ azure: cloud });
    await seedUsers(first.app, ['multi-own-a', 'multi-own-b']);
    A = await adminOfNewOrg(first.app, 'multi-own-a', 'Multi instance A');
    B = await adminOfNewOrg(first.app, 'multi-own-b', 'Multi instance B');
    peer = await boot({ azure: cloud, resetDatabase: false });
    expect(peer.mongo).not.toBe(first.mongo);
    expect(ops(peer)).not.toBe(ops(first));
  }, 180_000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await peer?.app.close();
    if (first?.mongoOn) await first.mongo.tenantDbForOrgStore().dropDatabase();
    await first?.app.close();
  });

  it.each(['same organization', 'different organization'] as const)(
    'a delayed observation cannot settle a successor operation in the %s', async successor => {
      const name = successor.startsWith('same') ? 'multi-same' : 'multi-foreign';
      const old = await unknown(name);
      const entered = gate(); const held = gate();
      const request = input(name);
      const observe = request.observe;
      request.observe = async () => {
        const snapshot = await observe();
        entered.open(); await held.p;
        return snapshot;
      };
      const stale = ops(first).begin(request).then(result => {
        if (result.kind === 'run') result.handle.stop();
        return null;
      }, (err: unknown) => err);
      await entered.p;
      try {
        await adopt(peer, name); // the independent instance resolves and finishes the original operation
        const row = await seedBox(peer, A, name); // normal worker inventory projection, outside this protocol
        if (successor === 'same organization') {
          cloud.queue.remove = ['unknown'];
          await expect(peer.app.get(MtVmOpsService).release(A.ctx, String(row!._id))).rejects.toMatchObject({ status: 409 });
        } else {
          await peer.app.get(MtVmOpsService).release(A.ctx, String(row!._id));
          // Release keeps spotOrg for billing history. Simulate its explicit external removal
          // before a different organization can legitimately adopt this now-unmanaged VM.
          cloud.vm(name).tags = {};
          cloud.queue.claim = ['unknown'];
          await expect(adopt(peer, name, B)).rejects.toMatchObject({ status: 409 });
        }
        await quiet(name);
        const before = await claimDoc(first, armId(name));
        expect(before!.op.id).not.toBe(old.op!.id);
        expect(before!.op.writes[0].state).toBe('unknown');
        const sends = { ...cloud.sends };
        held.open();
        const refusal = await stale;
        expect(refusal).toMatchObject({ status: 409 });
        const after = await claimDoc(peer, armId(name));
        expect(after!.op.writes).toEqual(before!.op.writes);
        expect(cloud.sends).toEqual(sends);
        expect(await auditRows(peer, B.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(0);
      } finally { held.open(); await stale; }
    },
  );

  it('audit failure rolls back settlement; a restarted instance retries with exactly one durable notification', async () => {
    const name = 'multi-audit-rollback';
    await unknown(name);
    const original = MongoAuditRepo.prototype.append;
    const spy = jest.spyOn(MongoAuditRepo.prototype, 'append').mockImplementation(async function (this: MongoAuditRepo, ctx, entry, session) {
      if (entry.action === 'ownership-write-settled') throw new Error('settlement audit unavailable');
      return original.call(this, ctx, entry, session);
    });
    await expect(ops(peer).begin(input(name))).rejects.toThrow('settlement audit unavailable');
    spy.mockRestore();
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('unknown');
    expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(0);
    await restartPeer();
    await adopt(peer, name);
    expect(await claimDoc(first, armId(name))).toMatchObject({ state: 'confirmed' });
    expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
  });

  it('a peer resolving the same operation gives the delayed resolver a stable conflict, never a server error', async () => {
    const name = 'multi-same-operation';
    await unknown(name);
    const entered = gate(); const held = gate();
    const request = input(name); const observe = request.observe;
    request.observe = async () => { const fresh = await observe(); entered.open(); await held.p; return fresh; };
    const stale = ops(first).begin(request).then(() => null, (err: unknown) => err);
    await entered.p;
    const winning = await ops(peer).begin(input(name));
    expect(winning.kind).toBe('run');
    try {
      held.open();
      expect(await stale).toMatchObject({ status: 409 });
      expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
    } finally {
      held.open(); await stale;
      if (winning.kind === 'run') { winning.handle.stop(); await ops(peer).endAttempt(winning.handle); }
    }
    await adopt(peer, name);
  });

  it('a lost commit acknowledgement and restart preserve the settlement notification without replaying it', async () => {
    const name = 'multi-lost-ack';
    await unknown(name);
    const repo = peer.app.get(OwnershipRepo);
    const real = repo.fencedStep.bind(repo);
    let lost = false;
    const spy = jest.spyOn(repo, 'fencedStep').mockImplementation(async (...args: Parameters<typeof real>) => {
      const result = await real(...args);
      const current = await repo.get(armId(name));
      if (!lost && current?.op?.writes[0]?.state === 'resolved-settled') {
        lost = true; throw new CrashError('commit acknowledgement lost');
      }
      return result;
    });
    await expect(ops(peer).begin(input(name))).rejects.toThrow('commit acknowledgement lost');
    spy.mockRestore();
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('resolved-settled');
    expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
    await restartPeer();
    await adopt(peer, name);
    expect(await auditRows(first, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
  });

  it('the server quiet window blocks both settlement and its transaction-bound notification', async () => {
    const name = 'multi-server-window';
    await unknown(name);
    await first.mongo.registryCollection('vm_claims').updateOne(
      { _id: armId(name).toLowerCase() } as never,
      { $set: { 'op.writes.0.issueBy': new Date(Date.now() + 60_000) } },
    );
    const repo = peer.app.get(OwnershipRepo);
    const session = sessionOf((await repo.get(armId(name)))!);
    const notify = jest.fn();
    await expect(resolveUnknownAfterQuietWindow(repo, session, {
      seq: 0, freshRead: await input(name).observe(), recordSettlement: notify,
    })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
    expect(notify).not.toHaveBeenCalled();
    expect((await claimDoc(first, armId(name)))!.op.writes[0].state).toBe('unknown');
  });

  it('a successor API preserves a newer quarantine episode after the original attempt stops mid-recovery', async () => {
    const name = 'multi-newer-quarantine';
    cloud.addVm(name);
    const box = await seedBox(first, A, name);
    await first.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never,
      { $set: { quarantinedAt: new Date(), quarantineVersion: 1, quarantineReason: 'tag-drift' } });
    const real = ops(first).advance.bind(ops(first));
    let steps = 0;
    const advance = jest.spyOn(ops(first), 'advance').mockImplementation(async (...args: Parameters<typeof real>) => {
      const result = await real(...args);
      if (++steps === 5) throw new CrashError('recovery stopped before finalization');
      return result;
    });
    const noCompensation = jest.spyOn(ops(first), 'settleFailure').mockImplementation(async (_handle, err) => { throw err; });
    try {
      await expect(gov(first).readoptQuarantined(A.ctx, box._id, `user:${A.username}`)).rejects.toThrow('recovery stopped before finalization');
    } finally { advance.mockRestore(); noCompensation.mockRestore(); }
    expect((await claimDoc(first, armId(name)))!.op.target.quarantineEpisode).toBe(1);
    // A worker observed a return and then a NEW drift while the original operation was stopped.
    await peer.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never,
      { $set: { quarantinedAt: new Date(), quarantineVersion: 3, quarantineReason: 'tag-drift' } });
    await quiet(name);
    await gov(peer).readoptQuarantined(A.ctx, box._id, `user:${A.username}`);
    const row = await first.store.for(A.orgId).collection('vms').findOne({ _id: box._id } as never);
    expect(row).toMatchObject({ quarantineVersion: 3 });
    expect(row!.quarantinedAt).not.toBeNull();
    expect(await claimDoc(first, armId(name))).toMatchObject({ state: 'confirmed' });
    const facts = await auditRows(peer, A.orgId, { action: 're-adopt', vmAzureId: armId(name) });
    const success = facts.filter(f => /:recorded$/.test(String(f.providerEventId)));
    expect(success).toHaveLength(1);
    expect(success[0].detail).toMatch(/left management again/);
  });

  it('a reconstructed application resumes the stored accepted disk poller without resending the disk write', async () => {
    const name = 'multi-poller-restart';
    cloud.addVm(name);
    cloud.diskIds = [`/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/restart-data`];
    cloud.queue.disk = ['pending-poller'];
    const sendsBefore = cloud.sends.disk;
    try {
      await expect(adopt(peer, name)).rejects.toMatchObject({ status: 409 });
      expect((await claimDoc(first, armId(name)))!.op.writes.some((w: { state: string }) => w.state === 'accepted')).toBe(true);
      await restartPeer();
      await adopt(peer, name);
      expect(await claimDoc(first, armId(name))).toMatchObject({ state: 'confirmed' });
      expect(cloud.sends.disk).toBe(sendsBefore + 1);
      expect(cloud.resumed.some(p => p.name === 'restart-data')).toBe(true);
    } finally { cloud.diskIds = []; }
  });
});
