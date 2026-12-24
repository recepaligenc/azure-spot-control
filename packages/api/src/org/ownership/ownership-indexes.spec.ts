import { MongoService, VM_CLAIMS_INDEX_NAMES } from '../../mongo/mongo.service';

/** AC13 (kept test): reconcileRegistryIndexes creates the two ownership indexes, orgId first, with the names the repository relies on. */
describe('vm_claims ownership indexes (design AC13)', () => {
  it('reconcileRegistryIndexes creates op.target.mirrorId + orgId and receipts.mirrorId + orgId, both scoped by orgId', async () => {
    const created: Array<{ coll: string; spec: Record<string, number>; opts?: { name?: string } }> = [];
    const db = { collection: (coll: string) => ({ createIndex: async (spec: Record<string, number>, opts?: { name?: string }) => { created.push({ coll, spec, opts }); return opts?.name ?? 'auto'; } }) };
    const mongo = new MongoService();
    (mongo as unknown as { database: unknown }).database = db;
    await mongo.reconcileRegistryIndexes();
    const mine = created.filter((c) => c.coll === 'vm_claims');
    expect(mine.map((c) => c.opts?.name).sort()).toEqual([VM_CLAIMS_INDEX_NAMES.opTargetMirror, VM_CLAIMS_INDEX_NAMES.receiptsMirror, VM_CLAIMS_INDEX_NAMES.settlementScan].sort());
    expect(mine.find((c) => c.opts?.name === VM_CLAIMS_INDEX_NAMES.opTargetMirror)!.spec).toEqual({ orgId: 1, 'op.target.mirrorId': 1 });
    expect(mine.find((c) => c.opts?.name === VM_CLAIMS_INDEX_NAMES.receiptsMirror)!.spec).toEqual({ orgId: 1, 'receipts.mirrorId': 1 });
    expect(mine.find((c) => c.opts?.name === VM_CLAIMS_INDEX_NAMES.settlementScan)!.spec).toEqual({ orgId: 1, state: 1, _id: 1 });
    expect(Object.keys(mine[0].spec)[0]).toBe('orgId');
  });
});
