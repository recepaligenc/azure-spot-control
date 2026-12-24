/**
 * V21 (design/MULTI-TENANT-DESIGN.md §13.3 "Retention", §13.11): a completed box delete ends with the removal of the VM's
 * registry document (`vm_claims`), in the delete's own bookkeeping step. Real Mongo (a replica set, transactions), the real
 * app and the REAL `BoxDeleteExecutor` + `MongoBoxOperationsRepo`; only the Azure reads of the executor are stubbed (the VM
 * is "already gone" at inventory, so the run is the app's own bookkeeping — the part under test) and the Azure services the
 * adoption uses are the harness's fakes. Nothing here reaches Azure.
 *
 * What it pins: the registry document is gone after a completed delete · a LATER adopt of a VM at the same ARM id by
 * ANOTHER organization is not refused as foreign (before this step it answered 409 "another organization") ·
 * `removeOnBoxDelete`'s filter — organization, state, instance identity — against real documents, including that an `op`
 * document is never removed.
 */
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { BoxDeleteExecutor } from '../src/org/mt-vms/box-delete.executor';
import { MongoBoxOperationsRepo, type BoxOpDoc } from '../src/org/repos/box-operations.repo';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import {
  Booted, Actor, adminOfNewOrg, armId, boot, claimDoc, seedBox, seedUsers, shutdown, SUB, RG,
} from './ownership-ops-harness';

let seq = 0;
const fresh = (p: string) => `${p}${++seq}x${Date.now().toString(36)}`;

describe('box delete removes the registry record (V21) — real Mongo, real executor', () => {
  let b: Booted;
  let A: Actor;
  let B: Actor;
  const claims = () => b.mongo.registryCollection('vm_claims');
  const gov = () => b.app.get(MtGovernanceService);
  const repo = () => b.app.get(OwnershipRepo);

  beforeAll(async () => {
    b = await boot();
    await seedUsers(b.app, ['boxreg-a', 'boxreg-b']);
    A = await adminOfNewOrg(b.app, 'boxreg-a', 'Box Registry Org A');
    B = await adminOfNewOrg(b.app, 'boxreg-b', 'Box Registry Org B');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });

  const adopt = (name: string, actor: Actor) => gov().adopt(actor.ctx, actor.accountId, armId(name), `user:${actor.username}`);

  /** The mirror row an adoption left for `name` in `actor`'s organization. */
  const rowOf = async (name: string, actor: Actor) =>
    await b.store.for(actor.orgId).collection('vms').findOne({ azureId: armId(name) } as never) as unknown as { _id: string; vmId: string | null };

  /** Accept a delete of the box through the real journal (fence + operation in one transaction), then run the real executor. */
  async function deleteBox(name: string, actor: Actor): Promise<BoxOpDoc> {
    const row = await rowOf(name, actor);
    const now = new Date();
    const op: BoxOpDoc = {
      _id: fresh('op_reg-'), orgId: actor.orgId, kind: 'delete', boxId: row._id, boxName: name, createId: null, vmAzureId: armId(name),
      vmId: row.vmId ?? `inst-${name}`, createdOsDiskId: null, accountId: actor.accountId, subscriptionId: SUB, scopeRg: RG, actorUserId: actor.userId,
      choices: { dataDisks: null }, state: 'running', open: true, inventoried: false, acknowledged: false, seenAt: null,
      autoRetry: { count: 0, nextAt: null, stoppedReason: null }, owner: { processBootId: 'p1', attempt: 'a-1' }, steps: [],
      createdAt: now, updatedAt: now, rev: 0,
    };
    await b.app.get(MongoBoxOperationsRepo).accept(actor.ctx, op, now);
    const executor = b.app.get(BoxDeleteExecutor);
    // the VM is already gone when the operation inventories: only the app's own records remain to be removed
    const read = jest.spyOn((executor as unknown as { azure: { readVm: () => Promise<null> } }).azure, 'readVm').mockResolvedValue(null);
    try { return await executor.run(actor.ctx, op, { subscriptionId: SUB } as never, { orgNonce: actor.nonce }); } finally { read.mockRestore(); }
  }

  it('a completed delete removes the registry document, and a later adopt of the same ARM id by ANOTHER organization is not refused', async () => {
    const name = fresh('vr1-');
    b.azure.addVm(name);
    await seedBox(b, A, name); // the mirror row the worker would have written
    await adopt(name, A);
    const id = armId(name);
    expect(await claimDoc(b, id)).toMatchObject({ state: 'confirmed', orgId: A.orgId });
    // the defect this step closes: while A's document stands, B is refused as a foreign claim
    await expect(adopt(name, B)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another organization/) });

    const done = await deleteBox(name, A);
    expect(done.state).toBe('completed');
    expect(done.steps.find((s) => s.kind === 'store-row')).toMatchObject({ status: 'done' });
    expect(await claimDoc(b, id)).toBeNull();
    expect(await rowOf(name, A)).toBeNull();

    // a VM now lives at that address again (untagged, as a fresh machine is) and B adopts it
    b.azure.vm(name).tags = {};
    b.azure.vm(name).instanceId = `inst-${name}-replacement`;
    await adopt(name, B);
    expect(await claimDoc(b, id)).toMatchObject({ state: 'confirmed', orgId: B.orgId });
  });

  describe('removeOnBoxDelete — the filter against real documents', () => {
    const seed = async (name: string, over: Record<string, unknown>) => {
      const id = armId(name).toLowerCase();
      await claims().insertOne({
        _id: id, orgId: A.orgId, accountId: A.accountId, state: 'confirmed', gen: 2, nonce: 'none', claimedAt: new Date(), receipts: [],
        azure: { resourceId: id, subscriptionId: SUB, resourceGroup: RG, name, instanceId: 'inst-1' }, ...over,
      } as never);
      return id;
    };

    it.each(['confirmed', 'unclaimed', 'released'])('a %s document of this organization bound to the deleted instance is removed; a second call is `absent` (idempotent)', async (state) => {
      const id = await seed(fresh(`rm-${state}-`), { state });
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('removed');
      expect(await claims().findOne({ _id: id } as never)).toBeNull();
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('absent');
    });

    it('a document that records no instance id is removed whatever instance was deleted', async () => {
      const id = await seed(fresh('rm-noinst-'), { azure: { resourceId: 'x', subscriptionId: SUB, resourceGroup: RG, name: 'n' } });
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('removed');
    });

    it('a replacement VM at the same address keeps its record: another instance id → nothing removed; an unknown deleted instance (null) does not remove a recorded one', async () => {
      const id = await seed(fresh('rm-repl-'), {});
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-OTHER')).toBe('absent');
      expect(await repo().removeOnBoxDelete(A.ctx, id, null)).toBe('absent');
      expect(await claims().findOne({ _id: id } as never)).toMatchObject({ state: 'confirmed', gen: 2 });
    });

    it('another organization\'s document is never removed (the filter carries orgId)', async () => {
      const id = await seed(fresh('rm-foreign-'), { orgId: B.orgId, accountId: B.accountId });
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('absent');
      expect(await claims().findOne({ _id: id } as never)).toMatchObject({ orgId: B.orgId });
    });

    it('an `op` document is NEVER removed: `kept-op`, the document byte-for-byte unchanged', async () => {
      const t = new Date();
      const id = await seed(fresh('rm-op-'), {
        state: 'op', nonce: 'att-1',
        op: { id: 'op-live', request: 'adopt', kind: 'adopt', attempt: 'att-1', step: 1, phase: 'admitted', startedAt: t, renewedAt: t, maxAgeAt: new Date(t.getTime() + 1_800_000), actor: 'user:x', target: {}, prior: { state: 'absent' }, writes: [] },
      });
      const before = await claims().findOne({ _id: id } as never);
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('kept-op');
      expect(await claims().findOne({ _id: id } as never)).toEqual(before);
    });

    it('a document nobody holds → `absent`, nothing created', async () => {
      const id = armId(fresh('rm-none-')).toLowerCase();
      expect(await repo().removeOnBoxDelete(A.ctx, id, 'inst-1')).toBe('absent');
      expect(await claims().findOne({ _id: id } as never)).toBeNull();
    });
  });
});
