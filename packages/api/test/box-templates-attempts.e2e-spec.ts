import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BoxTemplatesRepo } from '../src/org/mt-box-templates/box-templates.repo';
import { CreateAttemptsService } from '../src/org/mt-box-templates/create-attempts.service';
import { CreateProgressRecorder, initialProgress } from '../src/org/mt-box-templates/create-progress.recorder';
import { CreateTombstonesRepo } from '../src/org/mt-box-templates/create-tombstones.repo';
import { KeptDiskHoldsRepo } from '../src/org/mt-box-templates/kept-disk-holds.repo';
import { KeptDiskReservation } from '../src/org/mt-box-templates/kept-disk-reservation.service';
import { payloadHash } from '../src/org/mt-box-templates/payload-hash';
import type {
  BoxTemplateDoc, CreateProgress, CreateResourceKind, IntendedResource, RequestedManifest,
} from '../src/org/mt-box-templates/box-template.types';
import type { AzureEvidence, OperationReading, ResourceReading } from '../src/org/mt-box-templates/create-attempt';
import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
import { MongoService } from '../src/mongo/mongo.service';
import { adminOfNewOrg, boot, count, rows, seedUsers, shutdown, type Actor, type Booted } from './box-templates-harness';

/**
 * REQ-BOX-TEMPLATE — the create-attempt journal against REAL Mongo (AC6, AC13, AC14, AC15 vii/viii, AC16): every row of the
 * §5 transition table, a crash/error injected at every checkpoint of the provisioner's journal and resolved BY IDENTITY, the
 * hand-over verdict, tombstones, the reaped record, and the account-removal refusal. The provisioner here is a harness that
 * follows the checkpoint protocol over a fake Azure — the real (mocked-mode) provisioner is T4's to wire and re-run.
 */
const SUB = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers';
const arm = (kind: CreateResourceKind) => `${SUB}/Microsoft.Compute/${kind}/box-${kind}`;
const DISK = `${SUB}/Microsoft.Compute/disks/kept-1`;
const ORDER: CreateResourceKind[] = ['public-ip', 'nsg', 'nic', 'os-disk', 'vm', 'data-disk'];
let seq = 0;
const rid = () => `3f2b8c1e-4d5a-4b6c-8d7e-${String(++seq).padStart(12, '0')}`;
const requested = (over: Partial<RequestedManifest> = {}): RequestedManifest => ({
  publicIp: true, dataDisk: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' }, osDiskGb: 64, schedule: null, size: 'Standard_D2as_v5', region: 'eastus', ...over,
});
class Crash extends Error {}

/** A fake Azure with real semantics where they matter: an accepted write has an operation, a resource exists or not. */
class FakeAzure implements AzureEvidence {
  exists = new Set<CreateResourceKind>();
  ops = new Map<string, OperationReading>();
  readLog: string[] = [];
  /** Which resources our compensation delete FAILS to remove (the resource stays, the delete operation ends Failed). */
  stuck = new Set<CreateResourceKind>();
  async readOperation(url: string): Promise<OperationReading> { this.readLog.push(`op:${url}`); return this.ops.get(url) ?? 'unreadable'; }
  async readResource(r: IntendedResource): Promise<ResourceReading> { this.readLog.push(`res:${r.key}`); return this.exists.has(r.key) ? 'present' : 'absent'; }
}

describe('create attempts — the journal, by identity (e2e, real Mongo)', () => {
  let b: Booted;
  let ada: Actor;
  let svc: CreateAttemptsService;
  let rec: CreateProgressRecorder;
  let tomb: CreateTombstonesRepo;
  let res: KeptDiskReservation;
  let holds: KeptDiskHoldsRepo;
  let templates: BoxTemplatesRepo;

  beforeAll(async () => {
    b = await boot();
    if (!b.mongoOn) return;
    await seedUsers(b.app, ['bta2-ada', 'bta2-bob']);
    ada = await adminOfNewOrg(b.app, 'bta2-ada', 'Org Attempts');
    svc = b.app.get(CreateAttemptsService);
    rec = b.app.get(CreateProgressRecorder);
    tomb = b.app.get(CreateTombstonesRepo);
    res = b.app.get(KeptDiskReservation);
    holds = b.app.get(KeptDiskHoldsRepo);
    templates = b.app.get(BoxTemplatesRepo);
  }, 120_000);
  afterAll(() => shutdown(b));

  beforeEach(async () => {
    if (!b.mongoOn) return;
    for (const c of ['vms', 'create_tombstones', 'kept_disk_holds', 'box_templates', 'audit', 'accounts'] as const) {
      await b.store.for(ada.orgId).collection(c).deleteMany({});
    }
  });

  const vms = () => b.store.for(ada.orgId).collection('vms');
  /** The pending row the reservation writes: the attempt record, with the id, the payload hash and the manifest. */
  async function reserve(over: Record<string, unknown> = {}, req: RequestedManifest = requested()) {
    const requestId = (over.createRequestId as string | undefined) ?? rid();
    const id = (over._id as string | undefined) ?? 'v' + requestId.slice(-12);
    const doc = {
      _id: id, orgId: ada.orgId, accountId: 'acc1', azureId: `pending:${id}`, name: `box-${id}`, resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2as_v5',
      priority: 'spot', powerState: 'creating', desiredState: 'running', lastSeenAt: new Date(), createNameLock: true,
      createRequestId: requestId, payloadHash: payloadHash({ id: requestId }), createProgress: initialProgress(req), ...over,
    };
    await b.store.ensureProvisioned(ada.orgId);
    await vms().insertOne(doc as never);
    return { id, requestId, hash: doc.payloadHash as string, doc };
  }
  const hashOf = (requestId: string) => payloadHash({ id: requestId });
  const codeOf = async (p: Promise<unknown>) => {
    const e = await p.then(() => null, (x: { getStatus(): number; getResponse(): Record<string, unknown> }) => x);
    if (!e) throw new Error('expected a refusal');
    return { status: e.getStatus(), ...e.getResponse() } as { status: number; code?: string; state?: string; leftovers?: unknown[]; boxId?: string; message?: string };
  };

  // ── the provisioner harness: intent → send → record the operation → verify, with a crash/error at a chosen checkpoint ──
  type Checkpoint = 'after-intent' | 'after-send' | 'after-record' | 'after-verify';
  const CHECKPOINTS: Checkpoint[] = ['after-intent', 'after-send', 'after-record', 'after-verify'];
  async function provision(rowId: string, az: FakeAzure, upTo: { index: number; at: Checkpoint } | null): Promise<void> {
    for (let i = 0; i < ORDER.length; i++) {
      const key = ORDER[i];
      const stop = (at: Checkpoint) => { if (upTo && upTo.index === i && upTo.at === at) throw new Crash(`injected at ${key}/${at}`); };
      await rec.recordIntent(ada.ctx, rowId, { key, name: `box-${key}`, id: arm(key), at: new Date().toISOString() }); // durable BEFORE the write
      stop('after-intent');
      az.exists.add(key); // Azure accepted and performed the write
      const url = `op://create/${key}`;
      az.ops.set(url, 'Succeeded');
      stop('after-send'); // the micro-window: sent, not yet recorded
      await rec.recordOperation(ada.ctx, rowId, { key, purpose: 'create', url, acceptedAt: new Date().toISOString() });
      stop('after-record');
      await rec.recordVerified(ada.ctx, rowId, { key, instanceId: `inst-${key}`, at: new Date().toISOString() }); // read back
      stop('after-verify');
    }
  }
  /** The provisioner's compensate(): delete what it intended, record each delete operation; a "stuck" resource stays. */
  async function compensate(rowId: string, az: FakeAzure): Promise<void> {
    const progress = (await rec.read(ada.ctx, rowId))!;
    for (const i of progress.intended) {
      const url = `op://delete/${i.key}`;
      await rec.recordOperation(ada.ctx, rowId, { key: i.key, purpose: 'delete', url, acceptedAt: new Date().toISOString() });
      if (az.stuck.has(i.key)) az.ops.set(url, 'Failed');
      else { az.ops.set(url, 'Succeeded'); az.exists.delete(i.key); }
    }
  }
  const progressOf = async (rowId: string) => (await rec.read(ada.ctx, rowId))!;

  describe('AC6 — the progress journal persists at every checkpoint', () => {
    it.each(ORDER.flatMap((key, index) => CHECKPOINTS.map((at) => [key, index, at] as const)))(
      'an error at %s / checkpoint %s-%s leaves exactly what was reached (intent before the write, operation after, verified after read-back)',
      async (key, index, at) => {
        if (!b.mongoOn) return;
        const { id } = await reserve();
        const az = new FakeAzure();
        await expect(provision(id, az, { index, at })).rejects.toBeInstanceOf(Crash);
        const p = await progressOf(id);
        expect(p.intended.map((x) => x.key)).toEqual(ORDER.slice(0, index + 1)); // the intent of the current step is ALWAYS durable first
        const opsDone = at === 'after-intent' || at === 'after-send' ? index : index + 1;
        expect(p.operations.filter((o) => o.purpose === 'create').map((o) => o.key)).toEqual(ORDER.slice(0, opsDone));
        expect(p.verified.map((v) => v.key)).toEqual(ORDER.slice(0, at === 'after-verify' ? index + 1 : index));
        expect(p.requested).toEqual(requested()); // the manifest written WITH the reservation is untouched
        expect(az.exists.has(key)).toBe(at !== 'after-intent'); // after-intent: nothing was sent yet
      },
    );

    it('recordIntent / recordVerified are idempotent per key; recordOperation per key+purpose — a replayed checkpoint never doubles an entry', async () => {
      if (!b.mongoOn) return;
      const { id } = await reserve();
      const intent = { key: 'nic' as const, name: 'n', id: arm('nic'), at: 't' };
      await rec.recordIntent(ada.ctx, id, intent); await rec.recordIntent(ada.ctx, id, intent);
      await rec.recordVerified(ada.ctx, id, { key: 'nic', instanceId: 'i', at: 't' }); await rec.recordVerified(ada.ctx, id, { key: 'nic', instanceId: 'i', at: 't' });
      const op = { key: 'nic' as const, purpose: 'create' as const, url: 'op://1', acceptedAt: 't' };
      await rec.recordOperation(ada.ctx, id, op); await rec.recordOperation(ada.ctx, id, op);
      await rec.recordOperation(ada.ctx, id, { ...op, purpose: 'delete', url: 'op://2' });
      const p = await progressOf(id);
      expect([p.intended.length, p.verified.length, p.operations.length]).toEqual([1, 1, 2]);
    });

    it('concurrent checkpoint writes from two writers lose nothing', async () => {
      if (!b.mongoOn) return;
      const { id } = await reserve();
      await Promise.all(ORDER.map((key) => rec.recordIntent(ada.ctx, id, { key, name: key, id: arm(key), at: 't' })));
      expect((await progressOf(id)).intended.map((i) => i.key).sort()).toEqual([...ORDER].sort());
    });
  });

  describe('AC6 / §5 rows 3–5 — a failure is settled BY IDENTITY, never by absence or time', () => {
    it.each(ORDER.flatMap((_k, index) => CHECKPOINTS.map((at) => [ORDER[index], index, at] as const)))(
      'compensation WORKS after an error at %s/%s: every intended resource proven removed → failed-safely, row gone, journal ends',
      async (_key, index, at) => {
        if (!b.mongoOn) return;
        const { id, requestId } = await reserve();
        const az = new FakeAzure();
        await expect(provision(id, az, { index, at })).rejects.toBeInstanceOf(Crash);
        await compensate(id, az);
        const out = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: { message: 'Creating the box failed: capacity', code: 'azure-capacity', category: 'capacity', stack: 'SECRET STACK' } } }, az);
        expect(out).toEqual({ state: 'failed-safely', closeAdmission: true });
        expect(await vms().countDocuments({ _id: id } as never)).toBe(0);
        const t = await tomb.findByRequestId(ada.ctx, requestId);
        expect(t).toMatchObject({ state: 'failed-safely', error: { status: 502, body: { code: 'azure-capacity', category: 'capacity' } } });
        expect(JSON.stringify(t)).not.toContain('SECRET STACK');
        expect(az.readLog.some((l) => l.startsWith('op:op://delete/'))).toBe(true); // proof was read from the delete operations
      },
    );

    it.each(ORDER.flatMap((_k, index) => CHECKPOINTS.filter((c) => c !== 'after-intent').map((at) => [ORDER[index], index, at] as const)))(
      'compensation FAILS for the resource reached at %s/%s: compensation-unresolved, listed by EXACT id (AC13), row and admission kept',
      async (key, index, at) => {
        if (!b.mongoOn) return;
        const { id, requestId } = await reserve();
        const az = new FakeAzure();
        await expect(provision(id, az, { index, at })).rejects.toBeInstanceOf(Crash);
        az.stuck.add(key);
        await compensate(id, az);
        const out = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: {} } }, az);
        expect(out).toEqual({ state: 'compensation-unresolved', closeAdmission: false, leftovers: [{ kind: key, id: arm(key), name: `box-${key}`, status: 'failed' }] });
        const row = await vms().findOne({ _id: id } as never) as { createState?: string; createLeftovers?: unknown[] };
        expect(row.createState).toBe('compensation-unresolved');
        expect(row.createLeftovers).toHaveLength(1);
        expect(await tomb.findByRequestId(ada.ctx, requestId)).toBeNull(); // a row that is only unresolved is not a tombstone
      },
    );

    it('a failure BEFORE the provisioner\'s first Azure write (intended empty — a preflight rejection) is failed-safely with no evidence needed (AC15 vii)', async () => {
      if (!b.mongoOn) return;
      const { id, requestId } = await reserve();
      const az = new FakeAzure();
      const out = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 400, body: { message: 'region eastus is not available for this account' } } }, az);
      expect(out).toEqual({ state: 'failed-safely', closeAdmission: true });
      expect(az.readLog).toEqual([]); // nothing was read: nothing was written
      // the journal ends: a second submit with the SAME id returns the first error as failed-safely and creates nothing
      const again = await codeOf(svc.replayOrThrow(ada.ctx, requestId, hashOf(requestId)));
      expect(again).toMatchObject({ status: 400, state: 'failed-safely', code: 'CREATE_FAILED_SAFELY', message: 'region eastus is not available for this account' });
      expect(await count(b, ada.orgId, 'vms')).toBe(0);
      expect(await svc.status(ada.ctx, requestId)).toMatchObject({ state: 'failed-safely' });
      // the corrected submit uses a NEW id and proceeds
      await expect(svc.replayOrThrow(ada.ctx, rid(), 'h')).resolves.toBeNull();
    });

    it('AC15 (vii): a changed payload under the failed-safely id is REQUEST_ID_REUSED, never a silent second create', async () => {
      if (!b.mongoOn) return;
      const { id, requestId } = await reserve();
      await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 400, body: {} } }, new FakeAzure());
      expect(await codeOf(svc.replayOrThrow(ada.ctx, requestId, 'a-different-hash'))).toMatchObject({ status: 409, code: 'REQUEST_ID_REUSED' });
    });

    it('AC13: an ORPHANED untagged OS disk that is nevertheless PRESENT keeps the row unresolved; reading the same id later as gone resolves it', async () => {
      if (!b.mongoOn) return;
      const { id } = await reserve();
      const az = new FakeAzure();
      await expect(provision(id, az, { index: 3, at: 'after-record' })).rejects.toBeInstanceOf(Crash); // os-disk created, not verified
      az.stuck.add('os-disk');
      await compensate(id, az);
      const first = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: {} } }, az);
      expect(first).toMatchObject({ state: 'compensation-unresolved', leftovers: [{ kind: 'os-disk', id: arm('os-disk') }] });
      // the reaper reads those exact ids again; the operator (or Azure) removed it meanwhile
      az.exists.delete('os-disk'); az.ops.set('op://delete/os-disk', 'Succeeded');
      expect(await svc.reapCompensationUnresolved(ada.ctx, id, az)).toBe('removed');
      expect(await vms().countDocuments({ _id: id } as never)).toBe(0);
    });

    it('AC14 (v): a failure after Azure accepted the DATA DISK create but before verified[] → the intended identity is read back and listed', async () => {
      if (!b.mongoOn) return;
      const { id } = await reserve();
      const az = new FakeAzure();
      await expect(provision(id, az, { index: 5, at: 'after-record' })).rejects.toBeInstanceOf(Crash);
      // no compensation at all (it never ran): the disk is read by its identity and is a leftover
      const out = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: {} } }, az);
      expect(out).toMatchObject({ state: 'compensation-unresolved' });
      expect((out as { leftovers: Array<{ kind: string; id: string }> }).leftovers.map((l) => [l.kind, l.id])).toContainEqual(['data-disk', arm('data-disk')]);
    });

    it('no operation recorded and the resource reads ABSENT (the send/record micro-window) stays unresolved INDEFINITELY — absence is not proof', async () => {
      if (!b.mongoOn) return;
      const { id } = await reserve();
      const az = new FakeAzure();
      await expect(provision(id, az, { index: 0, at: 'after-intent' })).rejects.toBeInstanceOf(Crash);
      for (let i = 0; i < 3; i++) {
        expect(await svc.reapCompensationUnresolved(ada.ctx, id, az)).toBe('unresolved');
      }
      const out = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: {} } }, az);
      expect(out).toMatchObject({ state: 'compensation-unresolved', leftovers: [{ kind: 'public-ip', status: 'unknown' }] });
    });

    it('a kept-disk hold is released and the reference returned to available ONLY on failed-safely; unresolved KEEPS both', async () => {
      if (!b.mongoOn) return;
      const tpl = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, { diskId: DISK, instanceId: 'inst-1', accountId: 'acc1', holder: 'vrow', targetVm: arm('vm') }, { templateId: tpl.id, versionId: tpl.versionId }, { diskId: DISK, instanceId: 'inst-1' });
      const { id } = await reserve({ _id: 'vrow' });
      const az = new FakeAzure();
      await expect(provision(id, az, { index: 5, at: 'after-record' })).rejects.toBeInstanceOf(Crash);
      az.stuck.add('data-disk');
      await compensate(id, az);
      const unresolved = await svc.settleFailedCreate(ada.ctx, { rowId: id, error: { status: 502, body: {} }, holdId: h._id }, az);
      expect(unresolved.state).toBe('compensation-unresolved');
      expect((await templates.get(ada.ctx, tpl.id))!.reference).toEqual({ kind: 'kept', state: 'reserved', holdId: h._id });
      expect(await holds.get(ada.ctx, h._id)).not.toBeNull();
      // the reaper later proves everything gone: row removed, hold released, reference back to available
      az.stuck.clear(); az.exists.clear(); az.ops.set('op://delete/data-disk', 'Succeeded');
      const settle = res.settleCreateFailedProven.bind(res);
      const fault = jest.spyOn(res, 'settleCreateFailedProven').mockImplementationOnce(async (...args) => {
        await settle(...args);
        throw new Error('injected after hold settlement');
      });
      try {
        await expect(svc.reapCompensationUnresolved(ada.ctx, id, az, h._id)).rejects.toThrow('injected after hold settlement');
      } finally { fault.mockRestore(); }
      expect(await vms().countDocuments({ _id: id } as never)).toBe(1);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
      expect(await holds.get(ada.ctx, h._id)).not.toBeNull();
      expect((await templates.get(ada.ctx, tpl.id))!.reference).toEqual({ kind: 'kept', state: 'reserved', holdId: h._id });
      expect(await svc.reapCompensationUnresolved(ada.ctx, id, az, h._id)).toBe('removed');
      expect((await templates.get(ada.ctx, tpl.id))!.reference).toEqual({ kind: 'kept', state: 'available' });
      expect(await holds.get(ada.ctx, h._id)).toBeNull();
    });
  });

  async function seedTemplate(): Promise<BoxTemplateDoc> {
    const id = 'tpl' + String(++seq).padStart(24, '0');
    const doc = {
      _id: id, orgId: ada.orgId, id, versionId: 'tv' + String(seq).padStart(24, '0'), name: `t-${seq}`, nameLower: `t-${seq}`, requestId: rid(), payloadHash: 'h',
      createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
      source: { boxId: 'v1', boxName: 'old', kind: 'real', azureId: arm('vm'), vmId: 'g', deleteOperationIds: [] },
      settings: { dataDisk: { kind: 'known', value: { kind: 'kept', diskId: DISK.toLowerCase(), instanceId: 'inst-1', sizeGb: 64, sku: 'Premium_LRS' } } },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: { kind: 'kept', state: 'available' },
    } as unknown as BoxTemplateDoc;
    await templates.create(ada.ctx, doc);
    return doc;
  }

  describe('§5 replay column — every state answers its own code', () => {
    it('slot reserved (pending) → CREATE_IN_PROGRESS; timed-out → CREATE_IN_PROGRESS', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ status: 409, code: 'CREATE_IN_PROGRESS' });
      await vms().updateOne({ _id: p.id } as never, { $set: { powerState: 'create-timeout' } } as never);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ code: 'CREATE_IN_PROGRESS' });
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'timed-out', boxId: null });
    });

    it('compensation-unresolved → CREATE_UNRESOLVED with the leftovers; landed-incomplete → CREATE_LANDED_INCOMPLETE with the box id', async () => {
      if (!b.mongoOn) return;
      const u = await reserve();
      await rec.setCreateState(ada.ctx, u.id, 'compensation-unresolved', [{ kind: 'data-disk', id: DISK, name: 'kept-1', status: 'unknown' }]);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, u.requestId, u.hash))).toMatchObject({ code: 'CREATE_UNRESOLVED', leftovers: [{ id: DISK }] });
      expect(await svc.status(ada.ctx, u.requestId)).toMatchObject({ state: 'compensation-unresolved', boxId: null, leftovers: [{ id: DISK }] });
      const l = await reserve({ azureId: arm('vm'), powerState: 'starting' });
      await rec.setCreateState(ada.ctx, l.id, 'landed-incomplete', [{ kind: 'data-disk', id: 'data-disk', name: 'data-disk', status: 'unknown' }]);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, l.requestId, l.hash))).toMatchObject({ code: 'CREATE_LANDED_INCOMPLETE', boxId: l.id });
      expect(await svc.status(ada.ctx, l.requestId)).toMatchObject({ state: 'landed-incomplete', boxId: l.id });
    });

    it('a live complete box → 200 {deduplicated} with the SAME box id (a lost answer finds its first attempt; nothing is created)', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ azureId: arm('vm'), powerState: 'running' });
      const before = await count(b, ada.orgId, 'vms');
      await expect(svc.replayOrThrow(ada.ctx, p.requestId, p.hash)).resolves.toEqual({ deduplicated: true, boxId: p.id });
      expect(await count(b, ada.orgId, 'vms')).toBe(before);
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'succeeded', boxId: p.id });
    });

    it('a changed payload under any row → 409 REQUEST_ID_REUSED', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, 'other-hash'))).toMatchObject({ status: 409, code: 'REQUEST_ID_REUSED' });
    });

    it('an unknown id proceeds (null), and its status is 404 — "not yet reserved", never terminal (R3-08)', async () => {
      if (!b.mongoOn) return;
      await expect(svc.replayOrThrow(ada.ctx, rid(), 'h')).resolves.toBeNull();
      await expect(svc.status(ada.ctx, rid())).rejects.toMatchObject({ status: 404 });
    });

    it('two orgs using the same id are INDEPENDENT', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      const bob = await adminOfNewOrg(b.app, 'bta2-bob', 'Org Bob');
      await expect(svc.replayOrThrow(bob.ctx, p.requestId, p.hash)).resolves.toBeNull();
      await expect(svc.status(bob.ctx, p.requestId)).rejects.toMatchObject({ status: 404 });
    });

    it('the unique partial index: two rows cannot carry one request id (id-less rows are unconstrained)', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      await expect(reserve({ createRequestId: p.requestId, _id: 'vdup' })).rejects.toMatchObject({ code: 11000 });
      // id-less rows (every mirrored box and every legacy create) carry no field and are unconstrained
      await vms().insertOne({ _id: 'vnoid1', orgId: ada.orgId, azureId: 'x1', name: 'noid1' } as never);
      await vms().insertOne({ _id: 'vnoid2', orgId: ada.orgId, azureId: 'x2', name: 'noid2' } as never);
    });
  });

  describe('hand-over (reconcile:959) — AC6, AC14 (ii)', () => {
    const landedFrom = async (reservation: { id: string }) => (await vms().findOne({ _id: reservation.id } as never)) as Record<string, unknown>;

    it('complete: the landed row carries the attempt fields; the hold is released and the reference CONSUMED', async () => {
      if (!b.mongoOn) return;
      const tpl = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, { diskId: DISK, instanceId: 'inst-1', accountId: 'acc1', holder: 'vres', targetVm: arm('vm') }, { templateId: tpl.id, versionId: tpl.versionId }, { diskId: DISK, instanceId: 'inst-1' });
      const p = await reserve({ _id: 'vres', fromTemplate: { templateId: tpl.id, versionId: tpl.versionId } });
      await provision(p.id, new FakeAzure(), null);
      const out = await svc.settleHandOver(ada.ctx, await landedFrom(p), 'landed-box-1', h._id);
      expect(out.complete).toBe(true);
      expect(out.set).toMatchObject({ createRequestId: p.requestId, payloadHash: p.hash, fromTemplate: { templateId: tpl.id } });
      expect(out.set).not.toHaveProperty('createState');
      expect((await templates.get(ada.ctx, tpl.id))!.reference).toEqual({ kind: 'kept', state: 'consumed', consumedBy: 'landed-box-1' });
      expect(await holds.get(ada.ctx, h._id)).toBeNull();
    });

    it('AC14 (ii): the VM landed but the NEW data disk never did → landed-incomplete (listing what is missing), replay 409, reference NOT consumed, hold KEPT', async () => {
      if (!b.mongoOn) return;
      const tpl = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, { diskId: DISK, instanceId: 'inst-1', accountId: 'acc1', holder: 'vres', targetVm: arm('vm') }, { templateId: tpl.id, versionId: tpl.versionId }, { diskId: DISK, instanceId: 'inst-1' });
      const p = await reserve({ _id: 'vres' }, requested({ dataDisk: { kind: 'kept', diskId: DISK, instanceId: 'inst-1' } }));
      await expect(provision(p.id, new FakeAzure(), { index: 4, at: 'after-verify' })).rejects.toBeInstanceOf(Crash); // crash after the VM, before the disk
      const out = await svc.settleHandOver(ada.ctx, await landedFrom(p), 'landed-box-2', h._id);
      expect(out.complete).toBe(false);
      expect(out.set).toMatchObject({ createState: 'landed-incomplete', createRequestId: p.requestId, createLeftovers: [{ kind: 'data-disk', status: 'unknown' }] });
      expect((await templates.get(ada.ctx, tpl.id))!.reference).toEqual({ kind: 'kept', state: 'reserved', holdId: h._id });
      expect(await holds.get(ada.ctx, h._id)).not.toBeNull();
      // the T4 transfer writes `out.set` onto the landed row; the replay then answers CREATE_LANDED_INCOMPLETE
      await vms().updateOne({ _id: p.id } as never, { $set: { ...out.set, azureId: arm('vm') } } as never);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ code: 'CREATE_LANDED_INCOMPLETE', boxId: p.id });
    });

    it('a requested public IP that was never verified is incomplete too; an id-less create hands over exactly as today (no attempt fields)', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ _id: 'vres2' });
      await expect(provision(p.id, new FakeAzure(), { index: 1, at: 'after-verify' })).rejects.toBeInstanceOf(Crash);
      expect((await svc.settleHandOver(ada.ctx, await landedFrom(p), 'x')).complete).toBe(false);
      const idless = await svc.settleHandOver(ada.ctx, { _id: 'old', name: 'old' }, 'x');
      expect(idless).toEqual({ set: {}, complete: true });
    });
  });

  describe('tombstones (§5) — deleted · reaped · failed-safely, never expiring', () => {
    it('a mock delete / a real delete of a row carrying an id → CREATE_DELETED on replay, status deleted; an id-less row leaves none', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ azureId: arm('vm'), powerState: 'running' });
      await svc.tombstoneDeleted(ada.ctx, { ...p.doc, _id: p.id } as never);
      await vms().deleteOne({ _id: p.id } as never);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ status: 409, code: 'CREATE_DELETED' });
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'deleted', boxId: p.id });
      await svc.tombstoneDeleted(ada.ctx, { _id: 'v-old', name: 'legacy' });
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1);
      await svc.tombstoneDeleted(ada.ctx, { ...p.doc, _id: p.id } as never); // idempotent
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1);
    });

    it('a second tombstone for one id keeps the FIRST reason (the first reason is the truth)', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      await svc.settleFailedCreate(ada.ctx, { rowId: p.id, error: { status: 400, body: { message: 'first' } } }, new FakeAzure());
      await svc.tombstoneDeleted(ada.ctx, { _id: 'x', createRequestId: p.requestId });
      expect((await tomb.findByRequestId(ada.ctx, p.requestId))!.state).toBe('failed-safely');
    });
  });

  describe('AC16 — the reaped journal, and the reaper\'s two ways (§5 rows 9–10)', () => {
    it('reap a TIMED-OUT create with a new disk before discovery: the record carries EVERY intended identity and operation; a late operation result and a later discovery append to it and resolve it; the owner sees it listed until then', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ powerState: 'create-timeout' });
      const az = new FakeAzure();
      await expect(provision(p.id, az, { index: 5, at: 'after-record' })).rejects.toBeInstanceOf(Crash);
      const row = (await vms().findOne({ _id: p.id } as never)) as never;
      expect(await svc.recordReaped(ada.ctx, row)).toBe(true);
      await vms().deleteOne({ _id: p.id } as never); // the projection cleanup, as today
      // replay: CREATE_REAPED; status lists the intended identities
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ status: 409, code: 'CREATE_REAPED' });
      const listed = await svc.status(ada.ctx, p.requestId);
      expect(listed.state).toBe('reaped-unresolved');
      expect(listed.leftovers.map((l) => l.id)).toEqual(ORDER.map(arm));
      const rec1 = (await tomb.findByRequestId(ada.ctx, p.requestId))!;
      expect(rec1.createProgress!.intended.map((i) => i.key)).toEqual(ORDER);
      expect(rec1.createProgress!.operations.map((o) => o.url)).toEqual(ORDER.map((k) => `op://create/${k}`));
      expect((await tomb.listUnresolved(ada.ctx)).map((r) => r.requestId)).toEqual([p.requestId]); // the owner sees it listed
      // a LATE operation result appends…
      expect(await svc.appendToReaped(ada.ctx, p.requestId, 'operation-result', 'op://create/data-disk finished Succeeded at 10:44')).toBe(true);
      // …a re-judge with the resources still present does NOT resolve it
      expect(await svc.resolveReaped(ada.ctx, p.requestId, az, null)).toBe('unresolved');
      expect((await tomb.listUnresolved(ada.ctx))).toHaveLength(1);
      // …and a LATER DISCOVERY of the landed VM resolves it
      expect(await svc.resolveReaped(ada.ctx, p.requestId, az, 'discovered-box-1')).toBe('resolved');
      expect(await tomb.listUnresolved(ada.ctx)).toEqual([]);
      const done = (await tomb.findByRequestId(ada.ctx, p.requestId))!;
      expect(done.appends.map((a) => a.kind)).toEqual(['operation-result', 'discovered']);
      expect((await svc.status(ada.ctx, p.requestId)).leftovers).toEqual([]);
      // a resolved record lets the id proceed (nothing exists that could land)
      await expect(svc.replayOrThrow(ada.ctx, p.requestId, p.hash)).resolves.toBeNull();
    });

    it('a reaped record also resolves by EVIDENCE when every intended resource is proven absent', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ powerState: 'create-timeout' });
      const az = new FakeAzure();
      await expect(provision(p.id, az, { index: 2, at: 'after-record' })).rejects.toBeInstanceOf(Crash);
      await svc.recordReaped(ada.ctx, (await vms().findOne({ _id: p.id } as never)) as never);
      expect(await svc.resolveReaped(ada.ctx, p.requestId, az, null)).toBe('unresolved'); // resources are present
      az.exists.clear(); // Azure's own failure cleanup removed them; the create operations are terminal
      expect(await svc.resolveReaped(ada.ctx, p.requestId, az, null)).toBe('resolved');
    });

    it('a reaped attempt WITHOUT a request id is not recorded (id-less creates behave exactly as today)', async () => {
      if (!b.mongoOn) return;
      expect(await svc.recordReaped(ada.ctx, { _id: 'v-old', name: 'legacy' })).toBe(false);
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
    });

    it('reaper preserves terminal history, original error and payload binding; a new ID alone proceeds', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      const az = new FakeAzure();
      await expect(provision(p.id, az, { index: 2, at: 'after-verify' })).rejects.toBeInstanceOf(Crash);
      az.stuck.add('nic');
      await compensate(p.id, az);
      await svc.settleFailedCreate(ada.ctx, { rowId: p.id, error: { status: 502, body: { code: 'CREATE_FAILED', message: 'Original safe failure', providerRaw: 'excluded' } } }, az);
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, az)).toBe('unresolved');
      expect(await codeOf(svc.replayOrThrow(ada.ctx, p.requestId, p.hash))).toMatchObject({ code: 'CREATE_UNRESOLVED' });
      az.stuck.clear(); az.exists.clear(); az.ops.set('op://delete/nic', 'Succeeded');
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, az)).toBe('removed');
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1);
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'failed-safely' });
      expect(await svc.decideReplay(ada.ctx, p.requestId, p.hash)).toMatchObject({ action: 'reject', status: 502, body: { code: 'CREATE_FAILED_SAFELY', message: 'Original safe failure' } });
      expect((await tomb.findByRequestId(ada.ctx, p.requestId))?.error?.body).not.toHaveProperty('providerRaw');
      expect(await svc.decideReplay(ada.ctx, p.requestId, 'changed')).toMatchObject({ action: 'reject', status: 409, body: { code: 'REQUEST_ID_REUSED' } });
      expect(await svc.decideReplay(ada.ctx, rid(), p.hash)).toEqual({ action: 'proceed' });
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, az)).toBe('unresolved');
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1);
    });

    it.each(['new-field', 'handover', 'new-operation'])('refuses stale evidence after concurrent %s without losing history or the row', async (change) => {
      if (!b.mongoOn) return;
      const p = await reserve({ createState: 'compensation-unresolved', createProgress: {
        ...initialProgress(requested()), intended: [{ key: 'nic', name: 'nic', id: arm('nic'), at: 't' }],
        operations: [{ key: 'nic', purpose: 'create', url: 'op://failed', acceptedAt: 't' }],
      } });
      const evidence: AzureEvidence = {
        readOperation: async () => 'Failed',
        readResource: async () => {
          const update = change === 'new-field' ? { $set: { newlyAddedField: true } }
            : change === 'handover' ? { $set: { azureId: arm('vm'), createState: 'landed-incomplete' } }
            : { $push: { 'createProgress.operations': { key: 'vm', purpose: 'create', url: 'op://late', acceptedAt: 'later' } } };
          await vms().updateOne({ _id: p.id } as never, update as never);
          return 'absent';
        },
      };
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, evidence)).toBe('unresolved');
      expect(await vms().countDocuments({ _id: p.id } as never)).toBe(1);
      expect(await tomb.findByRequestId(ada.ctx, p.requestId)).toBeNull();
    });

    it('retains the first failure before concurrent progress arrives during evidence reads', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ createProgress: { ...initialProgress(requested()),
        intended: [{ key: 'nic', name: 'nic', id: arm('nic'), at: 't' }],
        operations: [{ key: 'nic', purpose: 'create', url: 'op://failed', acceptedAt: 't' }],
      } });
      let changed = false;
      const az: AzureEvidence = { readOperation: async () => 'Failed', readResource: async () => {
        if (!changed) { changed = true; await vms().updateOne({ _id: p.id } as never, { $set: { newProgressMarker: true } } as never); }
        return 'present';
      } };
      await svc.settleFailedCreate(ada.ctx, { rowId: p.id, error: { status: 400, body: { message: 'Original validation failure' } } }, az);
      const proven: AzureEvidence = { readOperation: async () => 'Failed', readResource: async () => 'absent' };
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, proven)).toBe('removed');
      expect(await svc.decideReplay(ada.ctx, p.requestId, p.hash)).toMatchObject({ action: 'reject', status: 400, body: { message: 'Original validation failure' } });
    });

    it('keeps an unknown-intent late operation unresolved on every subsequent reap', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ createState: 'compensation-unresolved', createProgress: { ...initialProgress(requested()),
        intended: [{ key: 'nic', name: 'nic', id: arm('nic'), at: 't' }],
        operations: [{ key: 'nic', purpose: 'create', url: 'op://failed', acceptedAt: 't' }, { key: 'vm', purpose: 'create', url: 'op://late', acceptedAt: 't' }],
      } });
      const az: AzureEvidence = { readOperation: async (url) => url === 'op://late' ? 'InProgress' : 'Failed', readResource: async () => 'absent' };
      for (let n = 0; n < 2; n++) expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, az)).toBe('unresolved');
      expect(await vms().countDocuments({ _id: p.id } as never)).toBe(1);
    });

    it('refuses a same-org hold from another attempt and rolls back history and row deletion', async () => {
      if (!b.mongoOn) return;
      const hold = await res.acquire(ada.ctx, { diskId: DISK, instanceId: 'foreign-attempt-disk', accountId: 'acc1', holder: 'another-attempt', targetVm: null, purpose: 'create' });
      const p = await reserve({ createState: 'compensation-unresolved' });
      await expect(svc.reapCompensationUnresolved(ada.ctx, p.id, new FakeAzure(), hold._id)).rejects.toMatchObject({ response: { code: 'CREATE_HOLD_MISMATCH' } });
      expect(await vms().countDocuments({ _id: p.id } as never)).toBe(1);
      expect(await tomb.findByRequestId(ada.ctx, p.requestId)).toBeNull();
      expect(await holds.get(ada.ctx, hold._id)).not.toBeNull();
    });

    it('rolls back admission finalization with terminal history and row deletion; retry settles together', async () => {
      if (!b.mongoOn) return;
      const admissions = b.app.get(BillingAdmissionService);
      const p = await reserve({ createState: 'compensation-unresolved' });
      await admissions.admitOrReuse(ada.orgId, 'create', p.id);
      const root = b.mongo.registryCollection('billing_admission_roots');
      const finish = admissions.finishResource.bind(admissions);
      const fault = jest.spyOn(admissions, 'finishResource').mockImplementationOnce(async (...args) => {
        await finish(...args);
        throw new Error('injected after admission finalization');
      });
      try {
        await expect(svc.reapCompensationUnresolved(ada.ctx, p.id, new FakeAzure())).rejects.toThrow('injected after admission finalization');
      } finally { fault.mockRestore(); }
      expect(await vms().countDocuments({ _id: p.id } as never)).toBe(1);
      expect(await tomb.findByRequestId(ada.ctx, p.requestId)).toBeNull();
      expect((await root.findOne({ _id: ada.orgId } as never))?.pending).toEqual(expect.arrayContaining([expect.objectContaining({ resourceId: p.id })]));
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, new FakeAzure())).toBe('removed');
      expect((await root.findOne({ _id: ada.orgId } as never))?.pending).not.toEqual(expect.arrayContaining([expect.objectContaining({ resourceId: p.id })]));
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'failed-safely' });
    });

    it('legacy missing-error rows retain a safe terminal fallback; a foreign org cannot reap them', async () => {
      if (!b.mongoOn) return;
      const p = await reserve({ createState: 'compensation-unresolved' });
      const other = await adminOfNewOrg(b.app, 'bta2-bob', 'Other reaper org');
      expect(await svc.reapCompensationUnresolved(other.ctx, p.id, new FakeAzure())).toBe('unresolved');
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, new FakeAzure())).toBe('removed');
      expect(await svc.status(ada.ctx, p.requestId)).toMatchObject({ state: 'failed-safely' });
      expect(await svc.decideReplay(ada.ctx, p.requestId, p.hash)).toMatchObject({ action: 'reject', status: 502, body: { code: 'CREATE_FAILED_SAFELY' } });
      expect(await svc.decideReplay(other.ctx, p.requestId, p.hash)).toEqual({ action: 'proceed' });
    });

    it('a row that is not compensation-unresolved is not touched by that reaper path', async () => {
      if (!b.mongoOn) return;
      const p = await reserve();
      expect(await svc.reapCompensationUnresolved(ada.ctx, p.id, new FakeAzure())).toBe('unresolved');
      expect(await vms().countDocuments({ _id: p.id } as never)).toBe(1);
    });
  });

  describe('AC15 (viii) / F1-04 — removing an account', () => {
    const mongo = () => b.app.get(MongoService);
    const accounts = () => b.app.get(MongoAccountsRepo);
    async function removal() {
      return mongo().withTransaction(async (session) => {
        const r = await accounts().removeWithBoxRecords(ada.ctx, 'accR', session);
        if (r.kind === 'create-in-flight' || r.kind === 'delete-in-flight') throw Object.assign(new Error('refused'), { result: r });
        return r;
      }).then((r) => r, (e: { result?: unknown }) => e.result ?? Promise.reject(e));
    }
    const seedAccount = () => b.store.for(ada.orgId).collection('accounts').insertOne({ _id: 'accR', orgId: ada.orgId, name: 'acc-r', subscriptionId: 's' } as never);
    const accountExists = async () => (await b.store.for(ada.orgId).collection('accounts').countDocuments({ _id: 'accR' } as never)) === 1;

    it('refused while the account has a PENDING reservation (as before), with the class counted; the account is NOT deleted', async () => {
      if (!b.mongoOn) return;
      await seedAccount(); await reserve({ accountId: 'accR' });
      expect(await removal()).toEqual({ kind: 'create-in-flight', count: 1, classes: { pendingCreates: 1, unresolvedAttempts: 0, unresolvedRecords: 0, holds: 0 } });
      expect(await accountExists()).toBe(true);
    });

    it('refused for a compensation-unresolved row, a landed-incomplete row, an unresolved reaped record, and a kept-disk hold — each class counted', async () => {
      if (!b.mongoOn) return;
      await seedAccount();
      const u = await reserve({ accountId: 'accR', powerState: 'running', azureId: arm('vm') });
      await rec.setCreateState(ada.ctx, u.id, 'compensation-unresolved', []);
      expect(await removal()).toMatchObject({ kind: 'create-in-flight', classes: { unresolvedAttempts: 1 } });
      await rec.setCreateState(ada.ctx, u.id, 'landed-incomplete', []);
      expect(await removal()).toMatchObject({ kind: 'create-in-flight', classes: { unresolvedAttempts: 1 } });
      await rec.setCreateState(ada.ctx, u.id, null, []);
      const r = await reserve({ accountId: 'accR', powerState: 'create-timeout' });
      await svc.recordReaped(ada.ctx, (await vms().findOne({ _id: r.id } as never)) as never);
      await vms().deleteOne({ _id: r.id } as never);
      expect(await removal()).toMatchObject({ kind: 'create-in-flight', classes: { unresolvedRecords: 1, unresolvedAttempts: 0, pendingCreates: 0 } });
      await tomb.markResolved(ada.ctx, r.requestId, { at: new Date(), kind: 'discovered', detail: 'x' });
      await res.acquire(ada.ctx, { diskId: DISK, instanceId: 'inst-1', accountId: 'accR', holder: 'v', purpose: 'attach', targetVm: arm('vm') });
      expect(await removal()).toMatchObject({ kind: 'create-in-flight', classes: { holds: 1, unresolvedRecords: 0 } });
      expect(await accountExists()).toBe(true);
    });

    it('T8 — the operator\'s "Mark as checked in Azure" closes the unresolved reaped record, so it no longer refuses the account\'s removal (and nothing else does)', async () => {
      if (!b.mongoOn) return;
      await seedAccount();
      const r = await reserve({ accountId: 'accR', powerState: 'create-timeout' });
      await svc.recordReaped(ada.ctx, (await vms().findOne({ _id: r.id } as never)) as never);
      await vms().deleteOne({ _id: r.id } as never);
      expect(await tomb.countUnresolvedForAccount(ada.ctx, 'accR')).toBe(1);
      expect(await removal()).toMatchObject({ kind: 'create-in-flight', classes: { unresolvedRecords: 1 } });
      expect(await svc.markCheckedByOperator(ada.ctx, r.requestId)).toEqual({ resolved: true, already: false });
      expect(await tomb.countUnresolvedForAccount(ada.ctx, 'accR')).toBe(0);
      expect(await removal()).toMatchObject({ kind: 'removed' });
      expect(await accountExists()).toBe(false);
    });

    it('T8 — a crash between closing the record and its audit row heals on the next press: exactly ONE audit row afterwards, never a second', async () => {
      if (!b.mongoOn) return;
      const r = await reserve({ accountId: 'accR', powerState: 'create-timeout' });
      await svc.recordReaped(ada.ctx, (await vms().findOne({ _id: r.id } as never)) as never);
      await vms().deleteOne({ _id: r.id } as never);
      const checkedAudit = () => rows(b, ada.orgId, 'audit', { action: 'create-attempt-checked-by-operator' });
      // the first half of a press that died: the record closed, the audit append never ran
      expect(await tomb.closeIfOpen(ada.ctx, r.requestId, { at: new Date(), kind: 'operator-checked', detail: 'x' })).toBe(true);
      expect(await checkedAudit()).toHaveLength(0);
      expect(await svc.markCheckedByOperator(ada.ctx, r.requestId)).toEqual({ resolved: true, already: true });
      expect(await checkedAudit()).toHaveLength(1);
      expect(await svc.markCheckedByOperator(ada.ctx, r.requestId)).toEqual({ resolved: true, already: true });
      expect(await checkedAudit()).toHaveLength(1);
    });

    it('a removal that goes ahead writes a `deleted` tombstone for every removed box row that carried a request id — and none for id-less rows', async () => {
      if (!b.mongoOn) return;
      await seedAccount();
      const live = await reserve({ accountId: 'accR', powerState: 'running', azureId: arm('vm') });
      await vms().insertOne({ _id: 'vlegacy2', orgId: ada.orgId, accountId: 'accR', azureId: `${SUB}/Microsoft.Compute/virtualMachines/legacy2`, name: 'legacy2', powerState: 'running' } as never);
      expect(await removal()).toMatchObject({ kind: 'removed' });
      expect(await accountExists()).toBe(false);
      expect(await vms().countDocuments({ accountId: 'accR' } as never)).toBe(0);
      const t = await tomb.findByRequestId(ada.ctx, live.requestId);
      expect(t).toMatchObject({ state: 'deleted', boxId: live.id, accountId: 'accR', payloadHash: live.hash });
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(1);
      expect(await codeOf(svc.replayOrThrow(ada.ctx, live.requestId, live.hash))).toMatchObject({ code: 'CREATE_DELETED' });
    });

    it('a refused removal rolls back completely: no tombstone is left behind by an aborted transaction', async () => {
      if (!b.mongoOn) return;
      await seedAccount();
      await reserve({ accountId: 'accR', powerState: 'running', azureId: arm('vm') });
      await res.acquire(ada.ctx, { diskId: DISK, instanceId: 'inst-1', accountId: 'accR', holder: 'v', purpose: 'attach', targetVm: arm('vm') });
      expect(await removal()).toMatchObject({ kind: 'create-in-flight' });
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
      expect(await vms().countDocuments({ accountId: 'accR' } as never)).toBe(1);
    });

    it('with an existing tombstone for the same id, the removal leaves it alone (no duplicate-key abort)', async () => {
      if (!b.mongoOn) return;
      await seedAccount();
      const p = await reserve({ accountId: 'accR', powerState: 'running', azureId: arm('vm') });
      await tomb.write(ada.ctx, { requestId: p.requestId, state: 'failed-safely', payloadHash: p.hash, accountId: 'accR', boxName: null, boxId: null, error: null, fromTemplate: null, createProgress: null });
      expect(await removal()).toMatchObject({ kind: 'removed' });
      expect((await tomb.findByRequestId(ada.ctx, p.requestId))!.state).toBe('failed-safely');
    });
  });

  it('the progress shape stored in Mongo round-trips (nothing is lost to BSON)', async () => {
    if (!b.mongoOn) return;
    const p = await reserve();
    await provision(p.id, new FakeAzure(), null);
    const stored: CreateProgress = await progressOf(p.id);
    expect(stored.intended).toHaveLength(ORDER.length);
    expect(stored.verified).toHaveLength(ORDER.length);
    expect(stored.operations).toHaveLength(ORDER.length);
    expect((await rows(b, ada.orgId, 'vms', { _id: p.id }))).toHaveLength(1);
  });
});
