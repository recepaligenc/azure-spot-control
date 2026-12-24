import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { BoxOperationsService } from '../src/org/mt-vms/box-operations.service';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { MANAGED_BY_VALUE, TAG } from '../src/azure/vm-tags';
import { AzureOperationError } from '../src/azure/azure-error';
import { createPayloadHash } from '../src/org/mt-box-templates/create-journey.service';
import type { BoxTemplateDoc } from '../src/org/mt-box-templates/box-template.types';
import { adminOfNewOrg, seedUsers, shutdown, count, type Actor } from './box-templates-harness';
import { addAccount, bootWired, diskArm, keptDiskInv, liveOff, RG, SUB, uuid, vmArm, armId, type Wired } from './box-templates-wired-harness';

/**
 * REQ-BOX-TEMPLATE T4 — the delete path (save-before-accept receipt, identity-bound data-disk choice, the `deleted` tombstone),
 * the reaper (tombstones, unresolved attempts, the hand-over, AC16) and the hold sweeper, against real Mongo through the REAL
 * routes and services. Azure is the harness's in-memory fake; nothing here reaches Azure or spends money.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;
const MIN = 60_000;

describe('box templates — delete, reaper and sweeper through the real paths (e2e, real Mongo)', () => {
  let b: Wired;
  let ada: Actor;
  let acct: { id: string; nonce: string };

  beforeAll(async () => {
    b = await bootWired();
    if (!b.mongoOn) return;
    await seedUsers(b.app, ['btl-ada', 'btl-bob']);
    ada = await adminOfNewOrg(b.app, 'btl-ada', 'Org Wired Lifecycle');
    acct = await addAccount(b, ada);
  }, 120_000);
  afterAll(async () => { liveOff(); await shutdown(b); });

  beforeEach(async () => {
    liveOff();
    if (!b.mongoOn) return;
    for (const c of ['vms', 'create_tombstones', 'kept_disk_holds', 'box_templates', 'audit', 'vm_operations'] as const) await b.store.for(ada.orgId).collection(c as never).deleteMany({});
    b.azure.clear();
    b.provisioner.fail = null;
  });

  const col = (name: string) => b.store.for(ada.orgId).collection(name as never);
  const docs = async (name: string, filter: Record<string, unknown> = {}) => (await col(name).find(filter as never).toArray()) as unknown as Doc[];
  const create = (body: Record<string, unknown>) => ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body);
  const status = (requestId: string) => ada.agent.get(`/api/mt/vms/attempts/${requestId}`);
  const mockBody = (name: string, extra: Record<string, unknown> = {}) => ({ name, accountId: acct.id, region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1, ...extra });
  const saveTemplate = (boxId: string, name: string) =>
    ada.agent.post('/api/mt/box-templates').set('x-csrf-token', ada.csrf).send({ boxId, name, requestId: uuid(), dataDiskChoice: 'none', sshKey: { kind: 'none' } });
  const del = (boxId: string, body: Record<string, unknown> = {}) => ada.agent.delete(`/api/mt/vms/${boxId}`).set('x-csrf-token', ada.csrf).send(body);
  const tplDoc = async (id: string) => (await docs('box_templates', { _id: id }))[0];
  const seedMockBox = (name: string, over: Record<string, unknown> = {}) => seedMockBoxIn(b, ada, acct.id, name, over);

  // ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('delete a MOCK box: the receipt (AC1)', () => {
    it('with a receipt for THIS box: 204, the audit id is appended to deleteOperationIds, and a journaled create is tombstoned `deleted`', async () => {
      const id = uuid();
      const box = (await create(mockBody('mock-del', { requestId: id })).expect(201)).body;
      const tpl = (await saveTemplate(box.id, 'from-mock-del').expect(201)).body;
      await del(box.id, { templateReceipt: { templateId: tpl.id } }).expect(204);
      expect(await docs('vms', { _id: box.id })).toHaveLength(0);
      const delAudit = await docs('audit', { action: 'delete', vmAzureId: box.azureId });
      expect(delAudit).toHaveLength(1);
      expect((await tplDoc(tpl.id)).source.deleteOperationIds).toEqual([delAudit[0]._id]);
      expect(await docs('create_tombstones', { requestId: id })).toMatchObject([{ state: 'deleted', boxId: box.id }]);
      // a retry of that create finds WHY the box is gone instead of starting a second machine
      const replay = await create(mockBody('mock-del', { requestId: id })).expect(409);
      expect(replay.body.code).toBe('CREATE_DELETED');
      expect((await status(id).expect(200)).body).toMatchObject({ state: 'deleted', boxId: box.id });
    });

    it('a receipt for another box: 409 and the box stays (the template is not for this machine)', async () => {
      const boxA = await seedMockBox('recv-a');
      const boxB = await seedMockBox('recv-b');
      const tplA = (await saveTemplate(boxA._id, 'tpl-a').expect(201)).body;
      const r = await del(boxB._id, { templateReceipt: { templateId: tplA.id } }).expect(409);
      expect(r.body.message).toMatch(/not for this machine/);
      expect(await docs('vms', { _id: boxB._id })).toHaveLength(1);
      expect((await tplDoc(tplA.id)).source.deleteOperationIds).toEqual([]);
      expect(await docs('audit', { action: 'delete' })).toHaveLength(0);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
    });

    it('a receipt for a template that does not exist in this org → 404 and the box stays', async () => {
      const box = await seedMockBox('recv-404');
      await del(box._id, { templateReceipt: { templateId: 'tpl' + 'f'.repeat(24) } }).expect(404);
      expect(await docs('vms', { _id: box._id })).toHaveLength(1);
      expect(await docs('audit', { action: 'delete' })).toHaveLength(0);
    });

    it('two deletes of a re-created same-name box append TWO ids (deleteOperationIds is append-only)', async () => {
      const first = await seedMockBox('same-name');
      const tpl = (await saveTemplate(first._id, 'tpl-same').expect(201)).body;
      await del(first._id, { templateReceipt: { templateId: tpl.id } }).expect(204);
      // the box is re-created under the same name and ARM id; the SAME template (saved from the first) no longer matches its id
      const second = await seedMockBox('same-name', { _id: first._id });
      await del(second._id, { templateReceipt: { templateId: tpl.id } }).expect(204);
      expect((await tplDoc(tpl.id)).source.deleteOperationIds).toHaveLength(2);
    });

    it('a delete WITHOUT a receipt is exactly today\'s: 204, one audit row, and a journaled create is still tombstoned', async () => {
      const id = uuid();
      const box = (await create(mockBody('no-receipt', { requestId: id })).expect(201)).body;
      await del(box.id).expect(204);
      expect(await docs('vms', { _id: box.id })).toHaveLength(0);
      expect(await docs('audit', { action: 'delete' })).toHaveLength(1);
      expect(await docs('create_tombstones', { requestId: id })).toMatchObject([{ state: 'deleted' }]);
      const idless = await seedMockBox('idless');
      await del(idless._id).expect(204);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1); // an id-less create leaves none
    });

    it('a box still being provisioned is refused 409 as always — before any receipt is looked at', async () => {
      const pending = await seedMockBox('pending-one', { azureId: 'pending:v-p', powerState: 'creating' });
      const r = await del(pending._id, { templateReceipt: { templateId: 'tpl' + 'f'.repeat(24) } }).expect(409);
      expect(r.body.message).toMatch(/still being provisioned/);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('delete a REAL box: the receipt is checked INSIDE the acceptance transaction; the choice binds to the disks shown', () => {
    const E = diskArm('box-data-e');
    const D = diskArm('box-data-d');
    const appDisk = (name: string, over: Record<string, unknown> = {}) => keptDiskInv(name, acct.nonce, { attachedTo: vmArm('real-box'), diskState: 'Attached', ...over });
    let ops: BoxOperationsService;
    let acctDoc: Doc;

    /** A real box: the row, and its VM, NIC, OS disk and data disks in the fake Azure, carrying the markers the executor requires. */
    async function seedRealBox(o: { disks?: string[]; id?: string; createRequestId?: string } = {}): Promise<Doc> {
      const id = o.id ?? 'v-real';
      const tags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: acct.nonce, [TAG.spotCreateId]: id };
      const disks = o.disks ?? ['box-data-e'];
      const nicId = armId('Microsoft.Network', 'networkInterfaces', 'real-box-nic');
      b.azure.put({ kind: 'vm', id: vmArm('real-box'), inv: {
        id: vmArm('real-box'), name: 'real-box', vmId: 'vmguid-real', location: 'eastus', zones: [], tags, provisioningState: 'Succeeded',
        osDisk: { id: diskArm('real-box-osdisk'), name: 'real-box-osdisk', deleteOption: 'Detach' },
        dataDisks: disks.map((n, lun) => ({ id: diskArm(n), name: n, lun, deleteOption: 'Detach' })), nics: [{ id: nicId, deleteOption: 'Detach' }],
      } });
      b.azure.put({ kind: 'nic', id: nicId, inv: { id: nicId, name: 'real-box-nic', instanceId: 'nicguid', tags, provisioningState: 'Succeeded', nsgId: null, ipConfigs: [] } });
      b.azure.put({ kind: 'os-disk', id: diskArm('real-box-osdisk'), inv: keptDiskInv('real-box-osdisk', acct.nonce, { tags: {}, attachedTo: vmArm('real-box'), diskState: 'Attached' }) });
      for (const n of disks) b.azure.put({ kind: 'disk', id: diskArm(n), inv: appDisk(n) });
      const row = {
        _id: id, orgId: ada.orgId, accountId: acct.id, azureId: vmArm('real-box'), name: 'real-box', resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5',
        priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: tags, lastSeenAt: new Date(),
        vmId: 'vmguid-real', createId: id, createdOsDiskId: 'uid-real-box-osdisk',
        ...(o.createRequestId ? { createRequestId: o.createRequestId, payloadHash: 'h' } : {}),
      };
      await b.store.ensureProvisioned(ada.orgId);
      await col('vms').insertOne(row as never);
      return row;
    }
    const template = async (box: Doc, over: Record<string, unknown> = {}): Promise<BoxTemplateDoc> => {
      const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
      const t = {
        _id: id, orgId: ada.orgId, id, versionId: 'tv' + 'a'.repeat(24), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`, requestId: uuid(), payloadHash: 'h',
        createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
        source: { boxId: box._id, boxName: box.name, kind: 'real', azureId: box.azureId, vmId: 'vmguid-real', deleteOperationIds: [] },
        settings: {}, os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: null, ...over,
      } as unknown as BoxTemplateDoc;
      await col('box_templates').insertOne(t as never);
      return t;
    };
    const accept = async (box: Doc, o: { dataDisks?: 'delete' | 'keep' | null; ids?: Array<{ id: string; instanceId: string }> | null; receipt?: string | null } = {}) =>
      ops.acceptAndRun(ada.ctx, {
        acct: acctDoc as never, account: { subscriptionId: SUB } as never, vm: box as never, nonce: acct.nonce,
        dataDisks: o.dataDisks === undefined ? 'delete' : o.dataDisks, dataDiskIds: o.ids ?? null, templateReceipt: o.receipt ? { templateId: o.receipt } : null,
      });
    const shown = (name: string) => ({ id: diskArm(name).toLowerCase(), instanceId: `uid-${name}` });

    beforeAll(async () => {
      if (!b.mongoOn) return;
      ops = b.app.get(BoxOperationsService);
    });
    beforeEach(async () => {
      if (!b.mongoOn) return;
      acctDoc = (await b.app.get(MongoAccountsRepo).get(ada.ctx, acct.id)) as unknown as Doc;
    });

    it('a receipt for this box AND this machine: the delete runs, the operation id is appended to deleteOperationIds, the row goes, a journaled create is tombstoned', async () => {
      const rid = uuid();
      const box = await seedRealBox({ createRequestId: rid });
      const tpl = await template(box);
      const op = await accept(box, { ids: [shown('box-data-e')], receipt: tpl._id });
      expect(op.state).toBe('completed');
      expect((await tplDoc(tpl._id)).source.deleteOperationIds).toEqual([op.id]);
      expect(await docs('vms', { _id: box._id })).toHaveLength(0);
      expect(await docs('create_tombstones', { requestId: rid })).toMatchObject([{ state: 'deleted', boxId: box._id }]);
      expect(b.azure.has(E)).toBe(false); // the listed disk was deleted
    });

    it('a receipt whose template names ANOTHER box → 409, nothing fenced, no operation, nothing appended', async () => {
      const box = await seedRealBox();
      const tpl = await template(box, { source: { boxId: 'v-another', boxName: 'x', kind: 'real', azureId: box.azureId, vmId: 'vmguid-real', deleteOperationIds: [] } });
      await expect(accept(box, { ids: [shown('box-data-e')], receipt: tpl._id })).rejects.toMatchObject({ status: 409 });
      expect((await docs('vms', { _id: box._id }))[0].deleting).toBeUndefined();
      expect(await docs('vm_operations')).toHaveLength(0);
      expect((await tplDoc(tpl._id)).source.deleteOperationIds).toEqual([]);
      expect(b.azure.deleted).toEqual([]);
    });

    it('a receipt for a REPLACED machine (same ARM id, different VM instance) → 409 and the box is not fenced (the new machine is not the one that was saved)', async () => {
      const box = await seedRealBox();
      const tpl = await template(box, { source: { boxId: box._id, boxName: box.name, kind: 'real', azureId: box.azureId, vmId: 'an-older-instance', deleteOperationIds: [] } });
      await expect(accept(box, { ids: [shown('box-data-e')], receipt: tpl._id })).rejects.toMatchObject({ status: 409 });
      expect((await docs('vms', { _id: box._id }))[0].deleting).toBeUndefined();
      expect(await docs('vm_operations')).toHaveLength(0);
    });

    it('a MOCK-kind template for a real box is not a receipt for it (no null branch)', async () => {
      const box = await seedRealBox();
      const tpl = await template(box, { source: { boxId: box._id, boxName: box.name, kind: 'mock', azureId: box.azureId, vmId: '', deleteOperationIds: [] } });
      await expect(accept(box, { ids: [shown('box-data-e')], receipt: tpl._id })).rejects.toMatchObject({ status: 409 });
      expect(await docs('vm_operations')).toHaveLength(0);
    });

    it('a template of ANOTHER org is a 404 and nothing is fenced', async () => {
      const box = await seedRealBox();
      await expect(accept(box, { ids: [shown('box-data-e')], receipt: 'tpl' + 'e'.repeat(24) })).rejects.toMatchObject({ status: 404 });
      expect((await docs('vms', { _id: box._id }))[0].deleting).toBeUndefined();
      expect(await docs('vm_operations')).toHaveLength(0);
    });

    it('`delete` without the list of disks the dialog showed is refused 400 — nothing is recorded or fenced; `keep` without it is still fine', async () => {
      const box = await seedRealBox();
      await expect(accept(box, { dataDisks: 'delete', ids: null })).rejects.toMatchObject({ status: 400 });
      expect(await docs('vm_operations')).toHaveLength(0);
      expect((await docs('vms', { _id: box._id }))[0].deleting).toBeUndefined();
      const kept = await accept(box, { dataDisks: 'keep', ids: null });
      expect(kept.state).toBe('completed');
      expect(b.azure.has(E)).toBe(true); // kept
    });

    it('a choice that names a disk this box does not have → 400 before anything is recorded', async () => {
      const box = await seedRealBox();
      await expect(accept(box, { ids: [shown('box-data-e'), { id: diskArm('somebody-elses-disk').toLowerCase(), instanceId: 'x' }] })).rejects.toMatchObject({ status: 400 });
      expect(await docs('vm_operations')).toHaveLength(0);
      expect(b.azure.deleted).toEqual([]);
    });

    it('AC15 (vi): a disk that attached after the person confirmed is KEPT and reported; only the shown disk is deleted', async () => {
      const box = await seedRealBox({ disks: ['box-data-e', 'box-data-d'] });
      const op = await accept(box, { ids: [shown('box-data-e')] });
      expect(b.azure.has(E)).toBe(false);
      expect(b.azure.has(D)).toBe(true);
      const late = op.steps.find((s) => s.name === 'box-data-d')!;
      expect(late).toMatchObject({ kind: 'data-disk', decision: 'keep-by-choice', status: 'kept' });
      expect(late.reason).toMatch(/not among the disks you were shown/);
      expect(op.state).toBe('completed');
    });

    it('an EMPTY list with the choice "delete" deletes no data disk', async () => {
      const box = await seedRealBox({ disks: ['box-data-e'] });
      await accept(box, { ids: [] });
      expect(b.azure.has(E)).toBe(true);
    });

    it('stored on the operation: the shown identities (lower-cased) ride in `choices` so a RESUME applies the same binding', async () => {
      const box = await seedRealBox();
      await accept(box, { ids: [{ id: E, instanceId: 'uid-box-data-e' }] });
      expect((await docs('vm_operations'))[0].choices).toEqual({ dataDisks: 'delete', dataDiskIds: [{ id: E.toLowerCase(), instanceId: 'uid-box-data-e' }] });
    });

    it('AC1: an OPEN operation is resumed as today and the receipt is IGNORED — nothing is appended, a bogus receipt is not even looked at', async () => {
      const box = await seedRealBox();
      const tpl = await template(box);
      // make the VM delete uncertain so the operation stays open: Azure accepted it and the wait broke off
      const original = b.azure.deleteResource.bind(b.azure);
      (b.azure as unknown as Record<string, unknown>).deleteResource = async (a: unknown, kind: string, id: string, accepted: (p: string | null) => Promise<void>) => {
        if (kind === 'vm') { await accepted(null); throw Object.assign(new AzureOperationError('delete the VM', 'network', 'poll lost', undefined, null), { phase: 'poll' }); }
        return original(a, kind, id, accepted);
      };
      let first;
      try { first = await accept(box, { ids: [shown('box-data-e')], receipt: tpl._id }); } finally { delete (b.azure as unknown as Record<string, unknown>).deleteResource; }
      expect(first.state).toBe('unknown');
      expect((await tplDoc(tpl._id)).source.deleteOperationIds).toEqual([first.id]); // appended ONCE, at acceptance
      const resumed = await b.app.get(MtVmOpsService).deleteVm(ada.ctx, box._id, { templateReceipt: { templateId: 'tpl' + 'f'.repeat(24) } });
      expect(resumed).toMatchObject({ id: first.id });
      expect((await tplDoc(tpl._id)).source.deleteOperationIds).toEqual([first.id]); // still ONE: the receipt of a resume is ignored
    });
  });

  // ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('the reaper (AC6, AC16)', () => {
    let reconcile: MtReconcileService;
    beforeAll(() => { if (b.mongoOn) reconcile = b.app.get(MtReconcileService); });
    const reap = () => (reconcile as unknown as { reapStalePendingCreates(ctx: unknown, accountId: string): Promise<void> }).reapStalePendingCreates(ada.ctx, acct.id);
    const ago = (min: number) => new Date(Date.now() - min * MIN);
    const progress = (over: Record<string, unknown> = {}) => ({
      requested: { publicIp: true, dataDisk: { kind: 'none' }, osDiskGb: 64, schedule: null, size: 'Standard_D2as_v5', region: 'eastus' },
      intended: [], verified: [], operations: [], ...over,
    });
    const intent = (key: string, name: string, id: string | null) => ({ key, name, id, at: new Date().toISOString() });
    async function pendingRow(name: string, over: Record<string, unknown> = {}): Promise<Doc> {
      const id = 'v' + Math.random().toString(16).slice(2, 14);
      const row = {
        _id: id, orgId: ada.orgId, accountId: acct.id, azureId: `pending:${id}`, name, resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1,
        powerState: 'create-timeout', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: ago(31), lastActionAt: ago(31), createNameLock: true, ...over,
      };
      await b.store.ensureProvisioned(ada.orgId);
      await col('vms').insertOne(row as never);
      return row;
    }
    const journaled = (requestId: string, prog: Record<string, unknown>, extra: Record<string, unknown> = {}, name?: string) =>
      ({ createRequestId: requestId, payloadHash: name ? createPayloadHash(mockBody(name)) : 'h-' + requestId, createProgress: prog, ...extra });

    it('a stale timed-out reservation WITH a request id leaves a `reaped-unresolved` record carrying every intended identity — and the owner sees it listed', async () => {
      const rid = uuid();
      const nsg = armId('Microsoft.Network', 'networkSecurityGroups', 'reaped-nsg');
      const row = await pendingRow('reaped', journaled(rid, progress({ intended: [intent('nsg', 'reaped-nsg', nsg), intent('vm', 'reaped', vmArm('reaped'))], verified: [{ key: 'nsg', instanceId: null, at: 't' }] }), {}, 'reaped'));
      await reap();
      expect(await docs('vms', { _id: row._id })).toHaveLength(0); // the projection is cleaned up as always: the cap slot is free
      const rec = (await docs('create_tombstones', { requestId: rid }))[0];
      expect(rec).toMatchObject({ state: 'reaped-unresolved', boxId: row._id, resolved: false, accountId: acct.id });
      expect(rec.createProgress.intended.map((i: Doc) => [i.key, i.id])).toEqual([['nsg', nsg], ['vm', vmArm('reaped')]]);
      expect((await status(rid).expect(200)).body).toMatchObject({ state: 'reaped-unresolved', boxId: null, leftovers: [{ kind: 'nsg', id: nsg }, { kind: 'vm', id: vmArm('reaped') }] });
      const replay = await create(mockBody('reaped', { requestId: rid })).expect(409);
      expect(replay.body.code).toBe('CREATE_REAPED');
      // LISTED to the owner, with the exact identities, until it is resolved
      const listed = (await ada.agent.get('/api/mt/vms').expect(200)).body as Doc[];
      expect(listed.find((v) => v.createRequestId === rid)).toMatchObject({ name: 'reaped', createState: 'compensation-unresolved', createLeftovers: [{ kind: 'nsg', id: nsg }, { kind: 'vm', id: vmArm('reaped') }] });
      // and it holds the account: removal is refused, naming the kind
      const refused = await ada.agent.delete(`/api/mt/accounts/${acct.id}`).set('x-csrf-token', ada.csrf).expect(409);
      expect(refused.body.message).toMatch(/still being created \(1\).*Unfinished: 1 cleaned-up create/);
      expect(await docs('accounts', { _id: acct.id })).toHaveLength(1);
    });

    it('an id-less stale reservation is reaped exactly as before: removed, no record', async () => {
      const row = await pendingRow('idless-stale');
      await reap();
      expect(await docs('vms', { _id: row._id })).toHaveLength(0);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
    });

    it('a YOUNG reservation is left alone, journaled or not', async () => {
      const row = await pendingRow('young', { ...journaled(uuid(), progress()), lastSeenAt: ago(5), lastActionAt: ago(5) });
      await reap();
      expect(await docs('vms', { _id: row._id })).toHaveLength(1);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
    });

    it('AC16: a box DISCOVERED later takes the attempt\'s journal and closes the record — a replay finds THAT box, never a second machine', async () => {
      const rid = uuid();
      const verifiedAll = ['nsg', 'nic', 'public-ip', 'os-disk', 'vm'].map((k) => ({ key: k, instanceId: null, at: 't' }));
      const row = await pendingRow('late-lander', journaled(rid, progress({ intended: [intent('vm', 'late-lander', vmArm('late-lander'))], verified: verifiedAll }), {}, 'late-lander'));
      await reap();
      expect((await docs('create_tombstones', { requestId: rid }))[0]).toMatchObject({ state: 'reaped-unresolved', resolved: false });
      // the VM turns up in a later list: the worker mirrors it as its own row, tagged with the old reservation's id
      const landedId = vmArm('late-lander');
      await col('vms').insertOne({
        _id: landedId, orgId: ada.orgId, accountId: acct.id, azureId: landedId, name: 'late-lander', resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
        maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: { [TAG.spotCreateId]: row._id }, lastSeenAt: new Date(),
      } as never);
      await reap();
      expect((await docs('create_tombstones', { requestId: rid }))[0]).toMatchObject({ resolved: true });
      expect(await docs('vms', { _id: landedId })).toMatchObject([{ createRequestId: rid, payloadHash: createPayloadHash(mockBody('late-lander')) }]);
      const listed = (await ada.agent.get('/api/mt/vms').expect(200)).body as Doc[];
      expect(listed.filter((v) => v.createRequestId === rid)).toHaveLength(1); // the box, no longer the reaped line
      expect(listed.find((v) => v.createRequestId === rid)!.id).toBe(landedId);
      // the retry of that create finds the box that exists — it does not start another
      const callsBefore = b.provisioner.calls;
      const again = await create(mockBody('late-lander', { requestId: rid })).expect(200);
      expect(again.body).toMatchObject({ id: landedId, deduplicated: true });
      expect(b.provisioner.calls).toBe(callsBefore);
      expect((await status(rid).expect(200)).body).toMatchObject({ state: 'succeeded', boxId: landedId });
    });

    it('AC16: a discovered box whose requested resources were NOT all verified is adopted as landed-incomplete (the box is usable, the gap is listed)', async () => {
      const rid = uuid();
      const row = await pendingRow('late-partial', journaled(rid, progress({ intended: [intent('vm', 'late-partial', vmArm('late-partial'))] }), {}, 'late-partial'));
      await reap();
      const landedId = vmArm('late-partial');
      await col('vms').insertOne({
        _id: landedId, orgId: ada.orgId, accountId: acct.id, azureId: landedId, name: 'late-partial', resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
        maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: { [TAG.spotCreateId]: row._id }, lastSeenAt: new Date(),
      } as never);
      await reap();
      expect((await docs('create_tombstones', { requestId: rid }))[0].resolved).toBe(true);
      expect((await docs('vms', { _id: landedId }))[0]).toMatchObject({ createRequestId: rid, createState: 'landed-incomplete' });
      expect((await status(rid).expect(200)).body).toMatchObject({ state: 'landed-incomplete', boxId: landedId });
    });

    it('a reaped record whose intended resources are ALL proven removed by operation evidence + a later read closes by evidence in the SAME pass (a retry then proceeds as new)', async () => {
      const rid = uuid();
      // the nic was deleted by the provisioner's own awaited delete (recorded), and it reads absent now
      await pendingRow('proven-reaped', journaled(rid, progress({
        intended: [intent('nic', 'proven-reaped-nic', armId('Microsoft.Network', 'networkInterfaces', 'proven-reaped-nic'))],
        operations: [{ key: 'nic', purpose: 'delete', url: 'awaited:delete:nic:proven-reaped-nic', acceptedAt: 't' }],
      }), {}, 'proven-reaped'));
      await reap(); // the stale row becomes a record, and the account sweep that follows in the same pass re-judges it
      const rec = (await docs('create_tombstones', { requestId: rid }))[0];
      expect(rec).toMatchObject({ resolved: true });
      expect(rec.appends).toEqual([expect.objectContaining({ kind: 'operation-result' })]);
      // resolved by evidence and no box discovered ⇒ nothing exists: the same id may proceed as a new attempt
      const ok = await create(mockBody('proven-reaped', { requestId: rid })).expect(201);
      expect(ok.body.name).toBe('proven-reaped');
    });

    it('a reaped record with an intended resource NO evidence can clear stays listed — absence alone is never proof (R5-02)', async () => {
      const rid = uuid();
      await pendingRow('unproven-reaped', journaled(rid, progress({ intended: [intent('vm', 'unproven-reaped', vmArm('unproven-reaped'))] })));
      await reap();
      await reap();
      await reap();
      expect((await docs('create_tombstones', { requestId: rid }))[0].resolved).toBe(false);
    });

    describe('a compensation-unresolved row is not a stale reservation to drop on age', () => {
      const unresolvedRow = (name: string, prog: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        pendingRow(name, { powerState: 'creating', createState: 'compensation-unresolved', createLeftovers: [], ...journaled(uuid(), prog), ...extra });

      it('stays when a leftover is still in Azure (read present → "failed"), however old', async () => {
        const nic = armId('Microsoft.Network', 'networkInterfaces', 'left-nic');
        b.azure.put({ kind: 'nic', id: nic, inv: { id: nic, name: 'left-nic', instanceId: 'g', tags: {}, provisioningState: 'Succeeded', nsgId: null, ipConfigs: [] } });
        const row = await unresolvedRow('left-over', progress({ intended: [intent('nic', 'left-nic', nic)] }));
        await reap();
        const after = (await docs('vms', { _id: row._id }))[0];
        expect(after).toMatchObject({ createState: 'compensation-unresolved', createLeftovers: [{ kind: 'nic', id: nic, status: 'failed' }] });
        expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
      });

      it('stays when the resource now reads ABSENT but nothing proves it was never made or was removed (no operation recorded)', async () => {
        const row = await unresolvedRow('absent-no-proof', progress({ intended: [intent('vm', 'absent-no-proof', vmArm('absent-no-proof'))] }));
        await reap();
        expect(await docs('vms', { _id: row._id })).toHaveLength(1);
      });

      it('is removed — with terminal history, the hold released, the reference back to available — only when EVERY leftover is proven', async () => {
        await b.store.ensureProvisioned(ada.orgId);
        const tpl = await template2();
        const hold = await insertHold(tpl, { submittedAt: ago(40) });
        await col('box_templates').updateOne({ _id: tpl._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': hold._id } } as never);
        const row = await unresolvedRow('all-proven', progress({
          intended: [intent('nic', 'ap-nic', armId('Microsoft.Network', 'networkInterfaces', 'ap-nic'))],
          operations: [{ key: 'nic', purpose: 'delete', url: 'awaited:delete:nic:ap-nic', acceptedAt: 't' }],
        }), { createHoldId: hold._id, fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } });
        await col('kept_disk_holds').updateOne({ _id: hold._id } as never, { $set: { holder: row._id } } as never);
        await reap();
        expect(await docs('vms', { _id: row._id })).toHaveLength(0);
        expect(await docs('create_tombstones', { requestId: row.createRequestId })).toMatchObject([{ state: 'failed-safely', payloadHash: row.payloadHash }]);
        expect(await docs('kept_disk_holds')).toHaveLength(0);
        expect((await tplDoc(tpl._id)).reference).toEqual({ kind: 'kept', state: 'available' });
      });

      it('a VM that LANDED after all hands the row over instead (it is no longer an unresolved attempt)', async () => {
        const rid = uuid();
        const row = await pendingRow('landed-after', { powerState: 'creating', createState: 'compensation-unresolved', createLeftovers: [], ...journaled(rid, progress({ intended: [intent('vm', 'landed-after', vmArm('landed-after'))], verified: [{ key: 'vm', instanceId: 'g', at: 't' }] })) });
        const landedId = vmArm('landed-after');
        await col('vms').insertOne({ _id: landedId, orgId: ada.orgId, accountId: acct.id, azureId: landedId, name: 'landed-after', resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: { [TAG.spotCreateId]: row._id }, vmId: 'g', lastSeenAt: new Date() } as never);
        await reap();
        expect(await docs('vms', { _id: row._id })).toHaveLength(0);
        expect((await docs('vms', { _id: landedId }))[0]).toMatchObject({ createRequestId: rid });
      });
    });

    describe('hand-over: the VM landed as its own row (AC6)', () => {
      const landed = async (reservation: Doc, name: string) => {
        const landedId = vmArm(name);
        await col('vms').insertOne({
          _id: landedId, orgId: ada.orgId, accountId: acct.id, azureId: landedId, name, resourceGroup: RG, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1,
          powerState: 'running', desiredState: 'running', project: null, tagsJson: { [TAG.spotCreateId]: reservation._id }, vmId: `vmguid-${name}`, lastSeenAt: new Date(),
        } as never);
        return landedId;
      };
      const complete = { intended: [intent('nic', 'h-nic', null), intent('os-disk', 'h-os', null), intent('vm', 'h', null), intent('nsg', 'h-nsg', null), intent('public-ip', 'h-ip', null)],
        verified: ['nic', 'os-disk', 'vm', 'nsg', 'public-ip'].map((k) => ({ key: k, instanceId: null, at: 't' })) };

      it('carries the request id, hash, template and progress to the landed row in the SAME transaction that removes the reservation; complete ⇒ no createState', async () => {
        const rid = uuid();
        const reservation = await pendingRow('h', { ...journaled(rid, progress(complete)), fromTemplate: { templateId: 'tpl' + 'a'.repeat(24), versionId: 'tv' + 'a'.repeat(24) } });
        const landedId = await landed(reservation, 'h');
        await reap();
        expect(await docs('vms', { _id: reservation._id })).toHaveLength(0);
        const row = (await docs('vms', { _id: landedId }))[0];
        expect(row).toMatchObject({ createRequestId: rid, payloadHash: 'h-' + rid, createId: reservation._id, fromTemplate: { templateId: 'tpl' + 'a'.repeat(24) } });
        expect(row.createState).toBeUndefined();
        expect(row.createProgress.verified).toHaveLength(5);
        expect((await status(rid).expect(200)).body).toMatchObject({ state: 'succeeded', boxId: landedId });
      });

      it('a requested resource NOT verified ⇒ the landed row is `landed-incomplete` with what is missing; replay 409; status landed-incomplete', async () => {
        const rid = uuid();
        const prog = progress({ ...complete, requested: { ...progress().requested, dataDisk: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' } } });
        const reservation = await pendingRow('hi', journaled(rid, prog));
        const landedId = await landed(reservation, 'hi');
        await reap();
        const row = (await docs('vms', { _id: landedId }))[0];
        expect(row).toMatchObject({ createRequestId: rid, createState: 'landed-incomplete' });
        expect(row.createLeftovers).toEqual([expect.objectContaining({ kind: 'data-disk' })]);
        expect((await status(rid).expect(200)).body).toMatchObject({ state: 'landed-incomplete', boxId: landedId });
      });

      it('complete ⇒ the kept-disk reference is CONSUMED and the hold released AFTER the commit; incomplete ⇒ the hold stays and the reference stays reserved', async () => {
        const full = await template2();
        const hold = await insertHold(full, { submittedAt: ago(40) });
        await col('box_templates').updateOne({ _id: full._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': hold._id } } as never);
        const done = await pendingRow('hk', { ...journaled(uuid(), progress(complete)), createHoldId: hold._id, fromTemplate: { templateId: full._id, versionId: full.versionId } });
        const landedId = await landed(done, 'hk');
        await reap();
        expect((await tplDoc(full._id)).reference).toEqual({ kind: 'kept', state: 'consumed', consumedBy: landedId });
        expect(await docs('kept_disk_holds')).toHaveLength(0);

        const t2 = await template2();
        const h2 = await insertHold(t2, { submittedAt: ago(40), diskIdLower: diskArm('other-kept').toLowerCase() });
        await col('box_templates').updateOne({ _id: t2._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': h2._id } } as never);
        const partial = await pendingRow('hk2', { ...journaled(uuid(), progress({ ...complete, verified: [] })), createHoldId: h2._id, fromTemplate: { templateId: t2._id, versionId: t2.versionId } });
        await landed(partial, 'hk2');
        await reap();
        expect((await tplDoc(t2._id)).reference).toMatchObject({ state: 'reserved', holdId: h2._id });
        expect(await docs('kept_disk_holds')).toHaveLength(1);
      });

      it('the saga that is still working keeps its row: a landed VM does not take a YOUNG `creating` reservation (F04 unchanged)', async () => {
        const reservation = await pendingRow('still-working', { powerState: 'creating', lastSeenAt: ago(2), lastActionAt: ago(2), ...journaled(uuid(), progress(complete)) });
        const landedId = await landed(reservation, 'still-working');
        await reap();
        expect(await docs('vms', { _id: reservation._id })).toHaveLength(1);
        expect((await docs('vms', { _id: landedId }))[0].createRequestId).toBeUndefined();
      });
    });

    // ── the hold sweeper, called once per account per pass ────────────────────────────────────────────────────────────
    describe('the hold sweeper (expiry alone never releases)', () => {
      it('a hold that was NEVER submitted is released when due, and a template reference it reserved returns to available', async () => {
        const tpl = await template2();
        const hold = await insertHold(tpl, { submittedAt: null, expiresAt: ago(1) });
        await col('box_templates').updateOne({ _id: tpl._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': hold._id } } as never);
        await reap();
        expect(await docs('kept_disk_holds')).toHaveLength(0);
        expect((await tplDoc(tpl._id)).reference).toEqual({ kind: 'kept', state: 'available' });
      });

      it('a hold that is NOT yet due is left alone', async () => {
        const tpl = await template2();
        await insertHold(tpl, { submittedAt: null, expiresAt: new Date(Date.now() + 10 * MIN) });
        await reap();
        expect(await docs('kept_disk_holds')).toHaveLength(1);
      });

      // T6 CHANGE (2026-10-28): T4 pinned "no recorded operation → never released by a read". Design §3.2 says the sweeper settles by
      // reading the TARGET VM: the disk in its list is positive proof (consumed + released) even when the operation URL was never
      // recorded; only ABSENCE needs a recorded terminal operation. So: attached → settled; settled without the disk → still unconfirmed.
      it('a SUBMITTED hold with no recorded operation whose target VM LISTS the disk is settled by that read: released, the reference CONSUMED', async () => {
        const tpl = await template2();
        const hold = await insertHold(tpl, { submittedAt: ago(60), expiresAt: ago(1), targetVm: vmArm('some-vm') });
        await col('box_templates').updateOne({ _id: tpl._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': hold._id } } as never);
        b.azure.put({ kind: 'vm', id: vmArm('some-vm'), inv: { id: vmArm('some-vm'), name: 'some-vm', vmId: 'g', location: 'eastus', zones: [], tags: {}, provisioningState: 'Succeeded', osDisk: null, dataDisks: [{ id: diskArm('kept-1'), name: 'kept-1', lun: 0, deleteOption: null }], nics: [] } });
        await reap();
        expect(await docs('kept_disk_holds')).toHaveLength(0);
        expect((await tplDoc(tpl._id)).reference).toMatchObject({ state: 'consumed' });
      });

      it('a SUBMITTED hold with no recorded operation whose target VM is settled WITHOUT the disk is NOT released by time or by that read — it stays unconfirmed (an audited operator action only)', async () => {
        const tpl = await template2();
        const hold = await insertHold(tpl, { submittedAt: ago(60), expiresAt: ago(1), targetVm: vmArm('some-vm') });
        await col('box_templates').updateOne({ _id: tpl._id } as never, { $set: { 'reference.state': 'reserved', 'reference.holdId': hold._id } } as never);
        b.azure.put({ kind: 'vm', id: vmArm('some-vm'), inv: { id: vmArm('some-vm'), name: 'some-vm', vmId: 'g', location: 'eastus', zones: [], tags: {}, provisioningState: 'Succeeded', osDisk: null, dataDisks: [], nics: [] } });
        await reap();
        expect(await docs('kept_disk_holds')).toHaveLength(1);
        expect((await tplDoc(tpl._id)).reference).toMatchObject({ state: 'reserved' });
      });

      it('a DELETE hold: the disk reads GONE → released; the disk still there → marked do-not-reuse (a delete whose acceptance was not recorded is never released for reuse)', async () => {
        await insertHold(null, { purpose: 'delete', submittedAt: ago(60), expiresAt: ago(1), diskIdLower: diskArm('gone-1').toLowerCase(), instanceId: 'uid-gone-1' });
        const stays = await insertHold(null, { purpose: 'delete', submittedAt: ago(60), expiresAt: ago(1), diskIdLower: diskArm('stays-1').toLowerCase(), instanceId: 'uid-stays-1' });
        b.azure.put({ kind: 'disk', id: diskArm('stays-1'), inv: keptDiskInv('stays-1', acct.nonce) });
        await reap();
        const left = await docs('kept_disk_holds');
        expect(left.map((h) => h._id)).toEqual([stays._id]);
        expect(left[0].doNotReuse).toBe(true);
      });

      it('T8 — a DELETE hold the sweeper settles because the disk READS GONE marks the `available` references to THAT instance gone; another instance at the same address and a disk that is still there are untouched', async () => {
        const known = <T,>(value: T) => ({ kind: 'known', value });
        const tplOf = async (diskName: string, instanceId: string): Promise<Doc> => {
          const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
          const t = {
            _id: id, orgId: ada.orgId, id, versionId: 'tv' + 'a'.repeat(24), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`, requestId: uuid(), payloadHash: 'h',
            createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
            source: { boxId: 'v-src', boxName: 'old', kind: 'real', azureId: vmArm('old'), vmId: 'g', deleteOperationIds: [] },
            settings: { dataDisk: known({ kind: 'kept', diskId: diskArm(diskName).toLowerCase(), instanceId, sizeGb: 32, sku: 'Premium_LRS' }) },
            os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: { kind: 'kept', state: 'available' },
          };
          await col('box_templates').insertOne(t as never);
          return t;
        };
        const refOf = async (id: string) => ((await docs('box_templates', { _id: id }))[0] as { reference: Record<string, unknown> }).reference;
        const mine = await tplOf('gone-2', 'uid-gone-2');
        const otherInstance = await tplOf('gone-2', 'uid-gone-2-OLD');
        const stillThere = await tplOf('stays-2', 'uid-stays-2');
        await insertHold(null, { purpose: 'delete', submittedAt: ago(60), expiresAt: ago(1), diskIdLower: diskArm('gone-2').toLowerCase(), instanceId: 'uid-gone-2' });
        await insertHold(null, { purpose: 'delete', submittedAt: ago(60), expiresAt: ago(1), diskIdLower: diskArm('stays-2').toLowerCase(), instanceId: 'uid-stays-2' });
        b.azure.put({ kind: 'disk', id: diskArm('stays-2'), inv: keptDiskInv('stays-2', acct.nonce) });
        await reap();
        expect(await refOf(mine._id)).toEqual({ kind: 'kept', state: 'gone' });
        expect(await refOf(otherInstance._id)).toEqual({ kind: 'kept', state: 'available' });
        expect(await refOf(stillThere._id)).toEqual({ kind: 'kept', state: 'available' }); // do-not-reuse, not gone
      });

      it('another account\'s due hold is not this account\'s to settle', async () => {
        const tpl = await template2();
        await insertHold(tpl, { submittedAt: null, expiresAt: ago(1), accountId: 'some-other-account' });
        await reap();
        expect(await docs('kept_disk_holds')).toHaveLength(1);
      });
    });

    // helpers for the holds above
    async function template2(): Promise<Doc> {
      const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
      const t = {
        _id: id, orgId: ada.orgId, id, versionId: 'tv' + Math.random().toString(16).slice(2, 14).padEnd(24, '0'), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`, requestId: uuid(), payloadHash: 'h',
        createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
        source: { boxId: 'v-src', boxName: 'old', kind: 'real', azureId: vmArm('old'), vmId: 'g', deleteOperationIds: [] },
        settings: {}, os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: { kind: 'kept', state: 'available' },
      };
      await col('box_templates').insertOne(t as never);
      return t;
    }
    async function insertHold(tpl: Doc | null, over: Record<string, unknown> = {}): Promise<Doc> {
      const h = {
        _id: 'h' + Math.random().toString(16).slice(2, 14), orgId: ada.orgId, diskIdLower: diskArm('kept-1').toLowerCase(), instanceId: 'uid-kept-1', accountId: acct.id, holder: 'v-holder',
        purpose: 'create', targetVm: vmArm('target'), templateRef: tpl ? { templateId: tpl._id, versionId: tpl.versionId } : null, since: ago(60), expiresAt: ago(1), generation: 0,
        submittedAt: null, lastRequest: null, operations: [], doNotReuse: false, ...over,
      };
      await b.store.ensureProvisioned(ada.orgId);
      await col('kept_disk_holds').insertOne(h as never);
      return h;
    }
  });

  // ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('kept disks: "held by" and the standalone delete under a hold (AC12)', () => {
    const kept = () => diskArm('kept-1');
    beforeEach(() => { b.azure.put({ kind: 'disk', id: kept(), inv: keptDiskInv('kept-1', acct.nonce) }); });
    const holdIt = async (purpose: 'create' | 'attach' | 'delete', over: Record<string, unknown> = {}) => {
      await b.store.ensureProvisioned(ada.orgId);
      await col('kept_disk_holds').insertOne({
        _id: 'h-x', orgId: ada.orgId, diskIdLower: kept().toLowerCase(), instanceId: 'uid-kept-1', accountId: acct.id, holder: 'x', purpose, targetVm: null, templateRef: null,
        since: new Date(Date.now() - 5 * MIN), expiresAt: new Date(Date.now() + 10 * MIN), generation: 0, submittedAt: new Date(), lastRequest: null, operations: [], doNotReuse: false, ...over,
      } as never);
    };
    const delDisk = () => ada.agent.delete(`/api/mt/disks/${encodeURIComponent(kept())}`).set('x-csrf-token', ada.csrf).send({ confirmName: 'kept-1', instanceId: 'uid-kept-1' });

    it('the Kept disks list says who holds the disk and since when (only for THIS instance)', async () => {
      await holdIt('create');
      const view = (await ada.agent.get('/api/mt/disks?state=kept').expect(200)).body;
      expect(view.disks).toHaveLength(1);
      expect(view.disks[0].heldBy).toMatchObject({ purpose: 'create', since: expect.any(String) });
      await col('kept_disk_holds').updateOne({ _id: 'h-x' } as never, { $set: { instanceId: 'a-different-instance' } } as never);
      expect((await ada.agent.get('/api/mt/disks?state=kept').expect(200)).body.disks[0].heldBy).toBeUndefined();
    });

    it('a disk a template start (or anything) holds CANNOT be deleted: 409 DISK_HELD, and Azure is not asked', async () => {
      await holdIt('create');
      const r = await delDisk().expect(409);
      expect(r.body).toMatchObject({ code: 'DISK_HELD', purpose: 'create' });
      expect(b.azure.deleted).toEqual([]);
      expect(b.azure.has(kept())).toBe(true);
    });

    it('an unheld disk is deleted, and the delete\'s own hold is gone afterwards (Azure\'s terminal success settles it)', async () => {
      const r = await delDisk().expect(200);
      expect(r.body.state).toBe('deleted');
      expect(b.azure.deleted).toEqual([kept()]);
      expect(await docs('kept_disk_holds')).toHaveLength(0);
    });

    // T8 / R06 — the writer of a template reference's `gone` state
    describe('a template whose reference points at the deleted disk reads `gone` (REQ-BOX-TEMPLATE T8)', () => {
      const known = <T,>(value: T) => ({ kind: 'known', value });
      const tplFor = async (instanceId: string, reference: Record<string, unknown> | null, diskId = kept().toLowerCase()): Promise<BoxTemplateDoc> => {
        const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
        const t = {
          _id: id, orgId: ada.orgId, id, versionId: 'tv' + 'a'.repeat(24), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`, requestId: uuid(), payloadHash: 'h',
          createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
          source: { boxId: 'v-src', boxName: 'old', kind: 'real', azureId: vmArm('old'), vmId: 'g', deleteOperationIds: [] },
          settings: {
            accountId: known(acct.id), region: known('eastus'), size: known('Standard_D2as_v5'), priority: known('spot'), maxPrice: known(-1), project: known(null),
            osDiskGb: known(64), publicIp: known(false), dataDisk: known({ kind: 'kept', diskId, instanceId, sizeGb: 32, sku: 'Premium_LRS' }),
            sshKey: known({ kind: 'none' }), schedule: known(null),
          },
          os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference,
        } as unknown as BoxTemplateDoc;
        await b.store.ensureProvisioned(ada.orgId);
        await col('box_templates').insertOne(t as never);
        return t;
      };
      const refOf = async (id: string) => ((await docs('box_templates', { _id: id }))[0] as { reference: Record<string, unknown> | null }).reference;

      it('deleting the kept disk marks ONLY the `available` references to THAT disk instance gone; another instance at the same address, a reserved / consumed reference and another disk are untouched', async () => {
        const mine = await tplFor('uid-kept-1', { kind: 'kept', state: 'available' });
        const otherInstance = await tplFor('uid-kept-OLD', { kind: 'kept', state: 'available' });
        const consumed = await tplFor('uid-kept-1', { kind: 'kept', state: 'consumed', consumedBy: 'v-x' });
        const reserved = await tplFor('uid-kept-1', { kind: 'kept', state: 'reserved', holdId: 'h-z' });
        const otherDisk = await tplFor('uid-kept-1', { kind: 'kept', state: 'available' }, diskArm('kept-2').toLowerCase());
        const r = await delDisk().expect(200);
        expect(r.body.state).toBe('deleted');
        expect(await refOf(mine._id)).toEqual({ kind: 'kept', state: 'gone' });
        expect(await refOf(otherInstance._id)).toEqual({ kind: 'kept', state: 'available' });
        expect(await refOf(consumed._id)).toEqual({ kind: 'kept', state: 'consumed', consumedBy: 'v-x' });
        expect(await refOf(reserved._id)).toEqual({ kind: 'kept', state: 'reserved', holdId: 'h-z' });
        expect(await refOf(otherDisk._id)).toEqual({ kind: 'kept', state: 'available' });
      });

      it('Start again on that template then answers `gone` from the SAVED state (the live read still says the disk is there), and shows no disk to re-attach', async () => {
        const mine = await tplFor('uid-kept-1', { kind: 'kept', state: 'available' });
        b.kept.next = { state: 'unreadable', reason: 'must not be consulted' }; // a persisted `gone` is answered before any live read
        await delDisk().expect(200);
        const res = await ada.agent.get(`/api/mt/box-templates/${mine._id}/start-again`).expect(200);
        expect(res.body.keptDisk).toMatchObject({ state: 'gone', reason: 'the kept disk no longer exists', disk: null });
        expect(res.body.template.reference).toMatchObject({ state: 'gone' });
      });

      it('a delete that is REFUSED (a hold on the disk) marks nothing', async () => {
        const mine = await tplFor('uid-kept-1', { kind: 'kept', state: 'available' });
        await holdIt('create');
        await delDisk().expect(409);
        expect(await refOf(mine._id)).toEqual({ kind: 'kept', state: 'available' });
      });
    });

    it('a delete whose acceptance was not recorded and which Azure refused with a connection error leaves the disk HELD (not offered for reuse)', async () => {
      (b.azure as unknown as Record<string, unknown>).deleteResource = async () => { throw Object.assign(new Error('reset'), { phase: 'send' }); };
      try {
        await delDisk().expect((x) => { if (x.status < 400) throw new Error('expected failure'); });
      } finally {
        delete (b.azure as unknown as Record<string, unknown>).deleteResource; // back to the prototype's
      }
      expect(await docs('kept_disk_holds')).toHaveLength(1);
      expect((await ada.agent.get('/api/mt/disks?state=kept').expect(200)).body.disks[0].heldBy).toMatchObject({ purpose: 'delete' });
    });
  });
});

/** A mock box row as the create saga leaves it, for the delete tests. */
async function seedMockBoxIn(b: Wired, ada: Actor, accountId: string, name: string, over: Record<string, unknown> = {}): Promise<Doc> {
  await b.store.ensureProvisioned(ada.orgId);
  const id = (over._id as string | undefined) ?? 'v' + Math.random().toString(16).slice(2, 14);
  const doc = {
    _id: id, orgId: ada.orgId, accountId, azureId: `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${id}`, name, resourceGroup: 'spot-rg',
    region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: {}, lastSeenAt: new Date(), ...over,
  };
  await b.store.for(ada.orgId).collection('vms').insertOne(doc as never);
  return doc;
}
