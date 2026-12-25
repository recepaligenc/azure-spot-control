import type { BoxTemplateV1 } from '@idlezero/contracts';
import { BoxTemplatesRepo } from '../src/org/mt-box-templates/box-templates.repo';
import { KeptDiskHoldsRepo } from '../src/org/mt-box-templates/kept-disk-holds.repo';
import { FenceRefused, FENCE_ABORT_MS } from '../src/org/mt-box-templates/hold-fence';
import {
  KeptDiskReservation, type DiskReading, type HoldProbe, type VmReading,
} from '../src/org/mt-box-templates/kept-disk-reservation.service';
import type { BoxTemplateDoc, KeptDiskHoldDoc } from '../src/org/mt-box-templates/box-template.types';
import type { OperationReading } from '../src/org/mt-box-templates/create-attempt';
import { adminOfNewOrg, boot, count, rows, seedUsers, shutdown, type Actor, type Booted } from './box-templates-harness';

/**
 * REQ-BOX-TEMPLATE — the kept-disk reservation against REAL Mongo (AC12, AC14, AC15). The decisions are pure and unit-tested;
 * here the claims that need a database: the hold + reference transaction (compare-and-set), the unique hold per disk
 * INSTANCE, the sweeper's read-back settlement with a fake clock, the fenced writer, and the documented residual on a fake ARM
 * that enforces per-resource ETags and single attachment. No Azure call anywhere.
 */
const SUB = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute';
const DISK = `${SUB}/disks/data-1`;
const VM_A = `${SUB}/virtualMachines/vm-a`;
const VM_B = `${SUB}/virtualMachines/vm-b`;
const T0 = new Date('2026-10-27T10:00:00.000Z');
const plus = (ms: number) => new Date(T0.getTime() + ms);

describe('KeptDiskReservation — holds, the template reference, the sweeper, the fence (e2e, real Mongo)', () => {
  let b: Booted;
  let ada: Actor;
  let res: KeptDiskReservation;
  let holds: KeptDiskHoldsRepo;
  let templates: BoxTemplatesRepo;
  let seq = 0;

  beforeAll(async () => {
    b = await boot();
    if (!b.mongoOn) return;
    await seedUsers(b.app, ['bth-ada']);
    ada = await adminOfNewOrg(b.app, 'bth-ada', 'Org Holds');
    res = b.app.get(KeptDiskReservation);
    holds = b.app.get(KeptDiskHoldsRepo);
    templates = b.app.get(BoxTemplatesRepo);
  }, 120_000);
  afterAll(() => shutdown(b));

  beforeEach(async () => {
    if (!b.mongoOn) return;
    await b.store.for(ada.orgId).collection('kept_disk_holds').deleteMany({});
    await b.store.for(ada.orgId).collection('box_templates').deleteMany({});
    await b.store.for(ada.orgId).collection('audit').deleteMany({});
  });

  /** A template that points at a kept disk, reference in the given state. */
  async function seedTemplate(state: 'available' | 'reserved' | 'consumed' | 'gone' = 'available', diskId = DISK, instanceId = 'inst-1'): Promise<BoxTemplateDoc> {
    seq += 1;
    const id = `tpl${String(seq).padStart(24, '0')}`;
    const doc: BoxTemplateDoc = {
      _id: id, orgId: ada.orgId, id, versionId: `tv${String(seq).padStart(24, '0')}`, name: `tpl-${seq}`, nameLower: `tpl-${seq}`,
      requestId: `3f2b8c1e-4d5a-4b6c-8d7e-${String(seq).padStart(12, '0')}`, payloadHash: 'h', createdAt: T0.toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
      source: { boxId: 'v1', boxName: 'old-box', kind: 'real', azureId: `${SUB}/virtualMachines/old-box`, vmId: 'g1', deleteOperationIds: ['op1'] },
      settings: {
        accountId: { kind: 'known', value: 'acc1' }, region: { kind: 'known', value: 'eastus' }, size: { kind: 'known', value: 'Standard_D2as_v5' },
        priority: { kind: 'known', value: 'spot' }, maxPrice: { kind: 'known', value: -1 }, project: { kind: 'known', value: null },
        osDiskGb: { kind: 'known', value: 64 }, publicIp: { kind: 'known', value: true },
        dataDisk: { kind: 'known', value: { kind: 'kept', diskId: diskId.toLowerCase(), instanceId, sizeGb: 128, sku: 'Premium_LRS' } },
        sshKey: { kind: 'known', value: { kind: 'none' } }, schedule: { kind: 'known', value: null },
      },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: { kind: 'kept', state, ...(state === 'reserved' ? { holdId: 'hother' } : {}) },
    } as BoxTemplateDoc;
    await templates.create(ada.ctx, doc);
    return doc;
  }
  const from = (t: BoxTemplateDoc) => ({ templateId: t.id, versionId: t.versionId });
  const fresh = (instanceId = 'inst-1', diskId = DISK) => ({ diskId, instanceId });
  const args = (holder: string, over: Record<string, unknown> = {}) => ({ diskId: DISK, instanceId: 'inst-1', accountId: 'acc1', holder, targetVm: VM_A, now: T0, ...over });
  const ref = async (t: BoxTemplateDoc) => (await templates.get(ada.ctx, t.id))!.reference;
  const holdCount = () => count(b, ada.orgId, 'kept_disk_holds');
  const codeOf = async (p: Promise<unknown>): Promise<{ status: number; code?: string; body: Record<string, unknown> }> => {
    const e = await p.then(() => null, (x: { getStatus(): number; getResponse(): Record<string, unknown> }) => x);
    if (!e) throw new Error('expected a refusal');
    const body = e.getResponse();
    return { status: e.getStatus(), code: body.code as string | undefined, body };
  };

  describe('contention — AC12: one holder per disk INSTANCE', () => {
    it('start vs start (concurrent): exactly ONE gets the disk; the other is refused; one hold; the reference is reserved by the winner', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const [x, y] = await Promise.allSettled([
        res.acquireForTemplateStart(ada.ctx, args('v-start-1'), from(t), fresh()),
        res.acquireForTemplateStart(ada.ctx, args('v-start-2', { targetVm: VM_B }), from(t), fresh()),
      ]);
      const ok = [x, y].filter((r) => r.status === 'fulfilled');
      const refused = [x, y].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason.getStatus()).toBe(409);
      expect(['DISK_HELD', 'TEMPLATE_REFERENCE_CONSUMED']).toContain(refused[0].reason.getResponse().code);
      expect(await holdCount()).toBe(1);
      const winner = (ok[0] as PromiseFulfilledResult<KeptDiskHoldDoc>).value;
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'reserved', holdId: winner._id });
    });

    it('start vs attach, attach vs start, start vs delete: whoever holds first wins; the loser sees DISK_HELD naming the purpose', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const started = await res.acquireForTemplateStart(ada.ctx, args('v-start'), from(t), fresh());
      expect(await codeOf(res.acquire(ada.ctx, { ...args('op-attach'), purpose: 'attach' }))).toMatchObject({ status: 409, code: 'DISK_HELD', body: { purpose: 'create' } });
      expect(await codeOf(res.acquire(ada.ctx, { ...args('op-delete'), purpose: 'delete', targetVm: null }))).toMatchObject({ code: 'DISK_HELD', body: { purpose: 'create' } });
      await res.release(ctxOf(), started._id);
      // reverse order: an attach holds it, a template start loses and leaves NOTHING behind (the transaction rolled back)
      await b.store.for(ada.orgId).collection('box_templates').updateOne({ _id: t.id } as never, { $set: { 'reference.state': 'available' }, $unset: { 'reference.holdId': '' } } as never);
      await res.acquire(ada.ctx, { ...args('op-attach2'), purpose: 'attach' });
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v-start-late'), from(t), fresh()))).toMatchObject({ status: 409, code: 'DISK_HELD', body: { purpose: 'attach' } });
      expect(await holdCount()).toBe(1);
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'available' }); // not reserved: the failed start changed nothing
    });

    it('mixed-case ids are one disk: an upper-case address meets the lower-case hold', async () => {
      if (!b.mongoOn) return;
      await res.acquire(ada.ctx, { ...args('v1'), purpose: 'attach', diskId: DISK.toLowerCase() });
      expect(await codeOf(res.acquire(ada.ctx, { ...args('v2'), purpose: 'attach', diskId: DISK.toUpperCase() }))).toMatchObject({ code: 'DISK_HELD' });
      expect(await holdCount()).toBe(1);
    });

    it('a DIFFERENT instance at the same address is a different disk and is not blocked', async () => {
      if (!b.mongoOn) return;
      await res.acquire(ada.ctx, { ...args('v1'), purpose: 'attach' });
      await expect(res.acquire(ada.ctx, { ...args('v2', { instanceId: 'inst-2' }), purpose: 'attach' })).resolves.toBeTruthy();
      expect(await holdCount()).toBe(2);
    });

    it('releasing a hold frees the disk for the next holder', async () => {
      if (!b.mongoOn) return;
      const h = await res.acquire(ada.ctx, { ...args('v1'), purpose: 'delete', targetVm: null });
      await res.release(ada.ctx, h._id);
      await expect(res.acquire(ada.ctx, { ...args('v2'), purpose: 'attach' })).resolves.toBeTruthy();
    });
  });

  describe('the template reference — single use (AC4, AC15 ix/x)', () => {
    it('AC4: the disk was REPLACED between prefill and POST → 409 DISK_REPLACED, no hold, no spend, reference untouched', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v1'), from(t), fresh('another-instance')))).toMatchObject({ status: 409, code: 'DISK_REPLACED' });
      expect(await holdCount()).toBe(0);
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'available' });
    });

    it('a stale version or a foreign template id is refused before anything is held', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v1'), { ...from(t), versionId: 'tv' + '0'.repeat(24) }, fresh()))).toMatchObject({ code: 'TEMPLATE_VERSION_MISMATCH' });
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v1'), { templateId: 'tpl' + '9'.repeat(24), versionId: t.versionId }, fresh()))).toMatchObject({ status: 404 });
      expect(await holdCount()).toBe(0);
    });

    it('create verified: reserved → consumed (consumedBy the box), the hold is RELEASED', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v-new'), from(t), fresh());
      await res.settleCreateVerified(ada.ctx, h._id, 'vNewBox');
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'consumed', consumedBy: 'vNewBox' });
      expect(await holdCount()).toBe(0);
    });

    it('AC15 (ix) / AC12: create → the disk is kept again later → an ORDINARY reuse is allowed, a direct call with fromTemplate is 409', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v-new'), from(t), fresh());
      await res.settleCreateVerified(ada.ctx, h._id, 'vNewBox');
      // …later the person deletes vNewBox keeping the disk: it is an ordinary kept disk again
      await expect(res.acquire(ada.ctx, { ...args('v-ordinary'), purpose: 'create' })).resolves.toBeTruthy();
      await res.release(ada.ctx, (await holds.findByDisk(ada.ctx, DISK, 'inst-1'))!._id);
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v-again'), from(t), fresh()))).toMatchObject({ status: 409, code: 'TEMPLATE_REFERENCE_CONSUMED' });
      expect(await holdCount()).toBe(0);
    });

    it('failure PROVEN by identity: reserved → available and the hold released, so a second start passes', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v-fail'), from(t), fresh());
      await res.settleCreateFailedProven(ada.ctx, h._id);
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'available' });
      expect(await holdCount()).toBe(0);
      await expect(res.acquireForTemplateStart(ada.ctx, args('v-second'), from(t), fresh())).resolves.toBeTruthy();
    });

    it('UNRESOLVED outcome: the reference stays reserved and the hold stays — a second start is 409 until the first is proven', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v-unres'), from(t), fresh());
      // timed-out / compensation-unresolved / landed-incomplete: the caller settles NOTHING
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v-second'), from(t), fresh()))).toMatchObject({ status: 409 });
      expect((await ref(t))?.state).toBe('reserved');
      expect(await holdCount()).toBe(1);
      expect((await holds.get(ada.ctx, h._id))?._id).toBe(h._id);
    });

    it('AC15 (x) R11-01: B READ the reference "available" and paused; A starts, attaches and consumes; the disk is kept again; B resumes → the compare-and-set fails: 409, NO hold, NO spend', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      // B's pre-spend check passes against the current state…
      await expect(res.checkTemplateStart(ada.ctx, from(t), fresh())).resolves.toBeTruthy();
      // …B pauses. A runs the whole cycle:
      const a = await res.acquireForTemplateStart(ada.ctx, args('v-A'), from(t), fresh());
      await res.settleCreateVerified(ada.ctx, a._id, 'vA-box');
      expect(await holdCount()).toBe(0); // the disk is free again (kept again later)
      // B resumes and tries to acquire:
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v-B', { targetVm: VM_B }), from(t), fresh()))).toMatchObject({ status: 409, code: 'TEMPLATE_REFERENCE_CONSUMED' });
      expect(await holdCount()).toBe(0);
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'consumed', consumedBy: 'vA-box' });
    });

    it('a start that finds the reference reserved (A unresolved) gets 409 while A\'s failure proven returns it to available', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const a = await res.acquireForTemplateStart(ada.ctx, args('v-A'), from(t), fresh());
      expect(await codeOf(res.acquireForTemplateStart(ada.ctx, args('v-B'), from(t), fresh()))).toMatchObject({ code: 'TEMPLATE_REFERENCE_CONSUMED' });
      await res.settleCreateFailedProven(ada.ctx, a._id);
      await expect(res.acquireForTemplateStart(ada.ctx, args('v-B'), from(t), fresh())).resolves.toBeTruthy();
    });

    it('settling for a hold that no longer exists is a no-op (idempotent), never a corruption', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v1'), from(t), fresh());
      await res.settleCreateVerified(ada.ctx, h._id, 'vbox');
      await res.settleCreateVerified(ada.ctx, h._id, 'vbox');
      await res.settleCreateFailedProven(ada.ctx, h._id);
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'consumed', consumedBy: 'vbox' });
    });

    it('the template being DELETED while a start is in flight does not strand the hold: settling releases it', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v1'), from(t), fresh());
      await templates.remove(ada.ctx, t.id);
      await res.settleCreateVerified(ada.ctx, h._id, 'vbox');
      expect(await holdCount()).toBe(0);
    });
  });

  describe('the sweeper — a hold is released ONLY on a settled, read-back outcome (AC12, AC14 iii)', () => {
    class Probe implements HoldProbe {
      vm: VmReading = { state: 'unreadable' };
      disk: DiskReading = { state: 'unreadable' };
      ops: Record<string, OperationReading> = {};
      reads: string[] = [];
      async readVm() { this.reads.push('vm'); return this.vm; }
      async readDisk() { this.reads.push('disk'); return this.disk; }
      async readOperation(url: string) { this.reads.push(`op:${url}`); return this.ops[url] ?? 'unreadable'; }
    }
    async function submitted(purpose: 'create' | 'attach' | 'delete', opts: { op?: boolean; template?: BoxTemplateDoc } = {}) {
      const h = opts.template
        ? await res.acquireForTemplateStart(ada.ctx, args('v-sweep'), from(opts.template), fresh())
        : await res.acquire(ada.ctx, { ...args('v-sweep'), purpose, targetVm: purpose === 'delete' ? null : VM_A });
      await holds.markSubmitted(ada.ctx, h._id, h.generation, plus(1_000));
      if (opts.op) await holds.appendOperation(ada.ctx, h._id, 'op://1', plus(2_000));
      return h;
    }
    const due = plus(24 * 3600_000);

    it('NOT DUE: nothing is read and nothing changes', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach', { op: true });
      const p = new Probe();
      expect(await res.sweep(ada.ctx, h._id, p, plus(60_000))).toEqual({ action: 'not-due' });
      expect(p.reads).toEqual([]);
      expect(await holdCount()).toBe(1);
    });

    it('a hold that never submitted anything is released at expiry (a durable fact: nothing was sent); a template reference goes back to available', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await res.acquireForTemplateStart(ada.ctx, args('v1'), from(t), fresh());
      expect(await res.sweep(ada.ctx, h._id, new Probe(), due)).toEqual({ action: 'released', reference: 'available' });
      expect(await ref(t)).toEqual({ kind: 'kept', state: 'available' });
      expect(await holdCount()).toBe(0);
    });

    it('an operation still running → KEPT (and nothing else is read first)', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach', { op: true });
      const p = new Probe(); p.ops['op://1'] = 'InProgress'; p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: false };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept' });
      expect(p.reads).toEqual(['op:op://1']);
      expect(await holdCount()).toBe(1);
    });

    it('an unreadable operation / VM → KEPT with "status unknown" — repeated sweeps never release on expiry alone', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach', { op: true });
      const p = new Probe();
      for (let i = 0; i < 3; i++) expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept', reason: expect.stringContaining('status unknown') });
      p.ops['op://1'] = 'Succeeded';
      for (let i = 0; i < 3; i++) expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept', reason: expect.stringContaining('status unknown') });
      expect(await holdCount()).toBe(1);
    });

    it('operations terminal + the disk IS in the VM\'s list → released and the reference CONSUMED (the hold taken over first: generation bumped)', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await submitted('create', { op: true, template: t });
      const p = new Probe(); p.ops['op://1'] = 'Succeeded'; p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: true };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'consumed' });
      expect((await ref(t))?.state).toBe('consumed');
      expect(await holdCount()).toBe(0);
    });

    it('the VM is still Updating → KEPT, but the sweeper already OWNS it (generation moved)', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach', { op: true });
      const p = new Probe(); p.ops['op://1'] = 'Succeeded'; p.vm = { state: 'present', provisioning: 'Updating', hasDisk: false };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept' });
      expect(await holds.currentGeneration(ada.ctx, h._id)).toBe(h.generation + 1);
    });

    it('the VM is settled WITHOUT the disk, every operation terminal → released; the reference returns to available', async () => {
      if (!b.mongoOn) return;
      const t = await seedTemplate();
      const h = await submitted('create', { op: true, template: t });
      const p = new Probe(); p.ops['op://1'] = 'Failed'; p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: false };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'available' });
      expect((await ref(t))?.state).toBe('available');
    });

    it('AC14 (iii): a crash right after acquiring a standalone attach → settled by the VM read, never by expiry alone; submitted-without-operation and the VM unreadable is UNCONFIRMED', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach');
      expect(await res.sweep(ada.ctx, h._id, new Probe(), due)).toEqual({ action: 'unconfirmed' });
      expect(await holdCount()).toBe(1);
      expect(await holds.currentGeneration(ada.ctx, h._id)).toBe(h.generation); // listed, not taken over
    });

    // T6 CHANGE (2026-10-28): T3 pinned "submitted with NO recorded operation → unconfirmed, whatever the VM says". Design §3.2 is
    // looser on purpose: the sweeper settles by reading the TARGET VM, so the disk in its list is positive proof of the outcome
    // (consumed + released) even when the operation URL was never recorded. Only ABSENCE needs a recorded, terminal operation.
    // One test per row of the design paragraph (the third row, a recorded terminal operation, is the test just above this block).
    describe('T6 — the design\'s four rows, with real Mongo', () => {
      it('row 1 — NO recorded operation and the disk IS in the target VM\'s list → consumed + released (generation taken first)', async () => {
        if (!b.mongoOn) return;
        const t = await seedTemplate();
        const h = await submitted('create', { template: t }); // submitted, no operation recorded
        const p = new Probe(); p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: true };
        expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'consumed' });
        expect((await ref(t))?.state).toBe('consumed');
        expect(await holdCount()).toBe(0);
      });
      it('row 1b — a standalone attach, NO recorded operation, the disk is in the VM\'s list → released (no reference to move)', async () => {
        if (!b.mongoOn) return;
        const h = await submitted('attach');
        const p = new Probe(); p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: true };
        expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'none' });
        expect(await holdCount()).toBe(0);
      });
      it('row 2 — NO recorded operation and the VM is Updating / Creating → KEPT; nothing taken over, nothing released', async () => {
        if (!b.mongoOn) return;
        const h = await submitted('attach');
        for (const prov of ['Updating', 'Creating']) {
          const p = new Probe(); p.vm = { state: 'present', provisioning: prov, hasDisk: false };
          expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept', reason: expect.stringContaining(prov) });
        }
        expect(await holdCount()).toBe(1);
        expect(await holds.currentGeneration(ada.ctx, h._id)).toBe(h.generation);
      });
      it('row 3 — a RECORDED operation, terminal, the VM settled without the disk → released (reference back to available)', async () => {
        if (!b.mongoOn) return;
        const t = await seedTemplate();
        const h = await submitted('create', { op: true, template: t });
        const p = new Probe(); p.ops['op://1'] = 'Succeeded'; p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: false };
        expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'available' });
        expect((await ref(t))?.state).toBe('available');
        expect(await holdCount()).toBe(0);
      });
      it('row 4 — NO recorded operation and the VM settled WITHOUT the disk (or absent) → KEPT as unconfirmed, never released on absence alone; the reference stays reserved', async () => {
        if (!b.mongoOn) return;
        const t = await seedTemplate();
        const h = await submitted('create', { template: t });
        for (const vm of [{ state: 'present', provisioning: 'Succeeded', hasDisk: false }, { state: 'absent' }] as VmReading[]) {
          const p = new Probe(); p.vm = vm;
          for (let i = 0; i < 3; i++) expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'unconfirmed' });
        }
        expect(await holdCount()).toBe(1);
        expect((await ref(t))?.state).toBe('reserved');
        expect(await holds.currentGeneration(ada.ctx, h._id)).toBe(h.generation);
      });
    });

    it('DELETE hold: gone → released; Deleting → kept; present Succeeded after the call → released; unreadable → kept', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('delete', { op: true });
      const p = new Probe(); p.ops['op://1'] = 'Succeeded';
      p.disk = { state: 'present', deleting: true, provisioningState: 'Deleting', attachedTo: null };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept', reason: expect.stringContaining('Deleting') });
      p.disk = { state: 'unreadable' };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toMatchObject({ action: 'kept' });
      p.disk = { state: 'present', deleting: false, provisioningState: 'Succeeded', attachedTo: null };
      expect(await res.sweep(ada.ctx, h._id, p, due)).toEqual({ action: 'released', reference: 'none' });
      const h2 = await submitted('delete', { op: true });
      p.disk = { state: 'gone' };
      expect(await res.sweep(ada.ctx, h2._id, p, due)).toEqual({ action: 'released', reference: 'none' });
    });

    it('a sweep that loses the generation race keeps the hold and writes nothing', async () => {
      if (!b.mongoOn) return;
      const h = await submitted('attach', { op: true });
      const p = new Probe(); p.ops['op://1'] = 'Succeeded'; p.vm = { state: 'present', provisioning: 'Succeeded', hasDisk: true };
      const probe: HoldProbe = { ...p, readOperation: async (u) => { await holds.bumpGeneration(ada.ctx, h._id, h.generation); return p.readOperation(u); }, readVm: () => p.readVm(), readDisk: () => p.readDisk() };
      expect(await res.sweep(ada.ctx, h._id, probe, due)).toMatchObject({ action: 'kept', reason: expect.stringContaining('took over') });
      expect(await holdCount()).toBe(1);
    });
  });

  describe('the fenced writer (AC15 i/ii in flow form)', () => {
    it('`submitted` is durable BEFORE the write runs; the operation is recorded after; a takeover makes the next write refuse WITHOUT sending', async () => {
      if (!b.mongoOn) return;
      const h = await res.acquire(ada.ctx, { ...args('v1'), purpose: 'attach' });
      let submittedWhenWriting: Date | null = null;
      await res.runFencedWrite(ada.ctx, h, async ({ recordOperation }) => {
        submittedWhenWriting = (await holds.get(ada.ctx, h._id))!.submittedAt;
        await recordOperation('op://attach-1');
      }, T0);
      expect(submittedWhenWriting).toEqual(T0);
      expect((await holds.get(ada.ctx, h._id))!.operations.map((o) => o.url)).toEqual(['op://attach-1']);
      // a takeover (the sweeper) bumps the generation; the OLD writer is refused before it sends anything
      await holds.bumpGeneration(ada.ctx, h._id, h.generation);
      let sent = false;
      await expect(res.runFencedWrite(ada.ctx, h, async () => { sent = true; })).rejects.toBeInstanceOf(FenceRefused);
      expect(sent).toBe(false);
      expect((await holds.get(ada.ctx, h._id))!.lastRequest).toBe('unsent');
    });

    it('the operation append is ALWAYS permitted — even after the generation moved (a resumed writer cannot hide an in-flight operation)', async () => {
      if (!b.mongoOn) return;
      const h = await res.acquire(ada.ctx, { ...args('v1'), purpose: 'attach' });
      await res.runFencedWrite(ada.ctx, h, async ({ recordOperation }) => {
        await holds.bumpGeneration(ada.ctx, h._id, h.generation); // taken over mid-write
        await recordOperation('op://late');
      });
      expect((await holds.get(ada.ctx, h._id))!.operations.map((o) => o.url)).toEqual(['op://late']);
    });

    it('the fence policy handed to the write refuses a request after a takeover (`unsent`), and records `possibly-sent` for a lost one', async () => {
      if (!b.mongoOn) return;
      const h = await res.acquire(ada.ctx, { ...args('v1'), purpose: 'attach' });
      await res.runFencedWrite(ada.ctx, h, async ({ fence }) => {
        await expect(fence.sendRequest({}, async () => { throw new Error('connection lost'); })).rejects.toThrow('connection lost');
      });
      expect((await holds.get(ada.ctx, h._id))!.lastRequest).toBe('possibly-sent');
      await holds.bumpGeneration(ada.ctx, h._id, h.generation);
      const g2 = (await holds.get(ada.ctx, h._id))!;
      await expect(res.runFencedWrite(ada.ctx, { ...h, generation: g2.generation - 1 }, async () => undefined)).rejects.toBeInstanceOf(FenceRefused);
    });
  });

  describe('the fake ARM: per-resource ETags and single attachment (AC15 iv, iv-b, v, iii)', () => {
    /** Azure as the design describes it: a request is ACCEPTED and applied later; VM ETags are independent; a disk attaches once. */
    class FakeArm {
      vms = new Map<string, { etag: number; disks: Set<string> }>();
      disks = new Map<string, { attachedTo: string | null; instanceId: string; deleted: boolean }>();
      pending: Array<() => void> = [];
      constructor() {
        this.vms.set(VM_A, { etag: 1, disks: new Set() });
        this.vms.set(VM_B, { etag: 1, disks: new Set() });
        this.disks.set(DISK.toLowerCase(), { attachedTo: null, instanceId: 'inst-1', deleted: false });
      }
      etag(vm: string) { return this.vms.get(vm)!.etag; }
      /** Accept an attach: validated and applied NOW, or queued to land late. Returns the operation URL, or throws 412/409 when applied now. */
      attach(vm: string, disk: string, ifMatch: number, mode: 'now' | 'late') {
        const apply = () => {
          const v = this.vms.get(vm)!; const d = this.disks.get(disk.toLowerCase())!;
          if (v.etag !== ifMatch) throw Object.assign(new Error('PRECONDITION_FAILED'), { status: 412 });
          if (d.deleted) throw Object.assign(new Error('NotFound'), { status: 404 });
          if (d.attachedTo && d.attachedTo !== vm) throw Object.assign(new Error('DiskAlreadyAttached'), { status: 409 });
          d.attachedTo = vm; v.disks.add(disk.toLowerCase()); v.etag += 1;
        };
        if (mode === 'now') apply(); else this.pending.push(() => { try { apply(); } catch { /* a late failure lands nowhere */ } });
        return `op://arm/attach/${vm}`;
      }
      detach(disk: string) { const d = this.disks.get(disk.toLowerCase())!; if (d.attachedTo) { this.vms.get(d.attachedTo)!.disks.delete(disk.toLowerCase()); this.vms.get(d.attachedTo)!.etag += 1; } d.attachedTo = null; }
      requestDelete(disk: string, mode: 'now' | 'late') { const apply = () => { this.disks.get(disk.toLowerCase())!.deleted = true; }; if (mode === 'now') apply(); else this.pending.push(apply); return 'op://arm/delete'; }
      flush() { while (this.pending.length) this.pending.shift()!(); }
      read(disk: string): DiskReading {
        const d = this.disks.get(disk.toLowerCase())!;
        return d.deleted ? { state: 'gone' } : { state: 'present', deleting: false, provisioningState: 'Succeeded', attachedTo: d.attachedTo };
      }
    }
    class Crash extends Error {}

    it('(iv) THE REVIEWER\'S SEQUENCE: writer sends an attach to VM A that Azure completes LATE, acceptance never recorded; the operator releases; a competitor attaches D to VM B; D is kept again; the late attach lands → the DOCUMENTED residual: D is attached to VM A, visible on read-back, no data lost', async () => {
      if (!b.mongoOn) return;
      const arm = new FakeArm();
      const holdA = await res.acquire(ada.ctx, { ...args('writer-A'), purpose: 'attach', targetVm: VM_A });
      // writer: read VM A's ETag under the hold, set `submitted`, send — Azure ACCEPTS (queued to land late) — then the writer dies before recording the operation
      const etagA = arm.etag(VM_A);
      await expect(res.runFencedWrite(ada.ctx, holdA, async ({ fence }) => {
        await fence.sendRequest({}, async () => arm.attach(VM_A, DISK, etagA, 'late'));
        throw new Crash('writer died before recording the acceptance');
      }, T0)).rejects.toBeInstanceOf(Crash);
      const stuck = (await holds.get(ada.ctx, holdA._id))!;
      expect(stuck.submittedAt).toEqual(T0);
      expect(stuck.operations).toEqual([]); // unconfirmed
      // the sweeper cannot decide it…
      expect(await res.sweep(ada.ctx, holdA._id, { readVm: async () => ({ state: 'unreadable' }), readDisk: async () => arm.read(DISK), readOperation: async () => 'unreadable' }, plus(24 * 3600_000))).toEqual({ action: 'unconfirmed' });
      // …(iii) and the operator release is NOT offered inside the abort window…
      await expect(res.operatorRelease(ada.ctx, holdA._id, arm.read(DISK), plus(FENCE_ABORT_MS - 1))).rejects.toThrow(/in flight/);
      // …it is offered once the window has passed and a fresh read shows the disk unattached
      await res.operatorRelease(ada.ctx, holdA._id, arm.read(DISK), plus(FENCE_ABORT_MS));
      expect(await holdCount()).toBe(0);
      const audited = await rows(b, ada.orgId, 'audit', { action: 'kept-disk-hold-released-by-operator' });
      expect(audited).toHaveLength(1);
      expect(String(audited[0].detail)).toContain('can still end up attached to the box it was aimed at'); // the consequence is on record
      // a competitor attaches D to VM B under its own hold, completes, releases; D is "kept again" (detached)
      const holdB = await res.acquire(ada.ctx, { ...args('competitor-B'), purpose: 'attach', targetVm: VM_B });
      await res.runFencedWrite(ada.ctx, holdB, async ({ fence, recordOperation }) => {
        const url = await fence.sendRequest({}, async () => arm.attach(VM_B, DISK, arm.etag(VM_B), 'now'));
        await recordOperation(url);
      });
      await res.release(ada.ctx, holdB._id);
      arm.detach(DISK);
      expect(arm.read(DISK)).toMatchObject({ state: 'present', attachedTo: null });
      // the writer's accepted request finally lands, with VM A's (unchanged) ETag
      arm.flush();
      // THE DOCUMENTED RESIDUAL: attached to the writer's ORIGINAL target, visible on read-back
      expect(arm.read(DISK)).toMatchObject({ state: 'present', attachedTo: VM_A });
      expect(arm.vms.get(VM_A)!.disks.has(DISK.toLowerCase())).toBe(true);
      expect(arm.disks.get(DISK.toLowerCase())!.deleted).toBe(false); // nothing destroyed
    });

    it('(iv-b) THE DELETE VARIANT: a delete reached Azure, acceptance unrecorded → the disk is do-not-reuse; EVERY reuse path refuses; no operator release is offered; it clears only when Azure reads it gone', async () => {
      if (!b.mongoOn) return;
      const arm = new FakeArm();
      const del = await res.acquire(ada.ctx, { ...args('deleter'), purpose: 'delete', targetVm: null });
      await expect(res.runFencedWrite(ada.ctx, del, async ({ fence }) => {
        await fence.sendRequest({}, async () => arm.requestDelete(DISK, 'late'));
        throw new Crash('died before recording');
      }, T0)).rejects.toBeInstanceOf(Crash);
      const sweepProbe: HoldProbe = { readVm: async () => ({ state: 'unreadable' }), readDisk: async () => arm.read(DISK), readOperation: async () => 'unreadable' };
      expect(await res.sweep(ada.ctx, del._id, sweepProbe, plus(24 * 3600_000))).toEqual({ action: 'do-not-reuse' });
      expect((await holds.get(ada.ctx, del._id))!.doNotReuse).toBe(true);
      // every reuse path: a plain attach, a create, and a template re-attach all see DISK_HELD with doNotReuse
      const t = await seedTemplate();
      const attempts: Array<() => Promise<unknown>> = [
        () => res.acquire(ada.ctx, { ...args('x1'), purpose: 'attach' }),
        () => res.acquire(ada.ctx, { ...args('x2'), purpose: 'create' }),
        () => res.acquire(ada.ctx, { ...args('x3'), purpose: 'delete', targetVm: null }),
        () => res.acquireForTemplateStart(ada.ctx, args('x4'), from(t), fresh()),
      ];
      for (const attempt of attempts) expect(await codeOf(attempt())).toMatchObject({ status: 409, code: 'DISK_HELD', body: { doNotReuse: true } });
      expect((await ref(t))?.state).toBe('available'); // the refused start left the reference alone
      // no operator release is offered, however long we wait and whatever the disk looks like
      await expect(res.operatorRelease(ada.ctx, del._id, arm.read(DISK), plus(48 * 3600_000))).rejects.toThrow(/never released for reuse/);
      // "I deleted it in Azure" is accepted only when the read shows it gone
      await expect(res.confirmDeleteGone(ada.ctx, del._id, arm.read(DISK))).rejects.toThrow(/not offered for reuse/);
      arm.flush(); // Azure completes the delete late
      expect(arm.read(DISK)).toEqual({ state: 'gone' });
      expect(await res.sweep(ada.ctx, del._id, sweepProbe, plus(48 * 3600_000))).toEqual({ action: 'released', reference: 'none' });
      expect(await holdCount()).toBe(0);
    });

    it('(v) two attaches to the SAME VM: the second carries a stale ETag and gets 412, reported — never both succeed', async () => {
      if (!b.mongoOn) return;
      const arm = new FakeArm();
      const D2 = `${SUB}/disks/data-2`;
      arm.disks.set(D2.toLowerCase(), { attachedTo: null, instanceId: 'inst-2', deleted: false });
      const h1 = await res.acquire(ada.ctx, { ...args('w1'), purpose: 'attach', targetVm: VM_A });
      const h2 = await res.acquire(ada.ctx, { ...args('w2', { diskId: D2, instanceId: 'inst-2' }), purpose: 'attach', targetVm: VM_A });
      const e1 = arm.etag(VM_A); const e2 = arm.etag(VM_A); // both read the same ETag under their own holds
      await res.runFencedWrite(ada.ctx, h1, async ({ fence, recordOperation }) => { await recordOperation(await fence.sendRequest({}, async () => arm.attach(VM_A, DISK, e1, 'now'))); });
      let failure: { status?: number } | null = null;
      await res.runFencedWrite(ada.ctx, h2, async ({ fence }) => {
        try { await fence.sendRequest({}, async () => arm.attach(VM_A, D2, e2, 'now')); } catch (e) { failure = e as { status?: number }; }
      });
      expect(failure).toMatchObject({ status: 412, message: 'PRECONDITION_FAILED' });
      expect(arm.vms.get(VM_A)!.disks.has(DISK.toLowerCase())).toBe(true);
      expect(arm.vms.get(VM_A)!.disks.has(D2.toLowerCase())).toBe(false);
      expect((await holds.get(ada.ctx, h2._id))!.lastRequest).toBe('possibly-sent'); // the 412 proves it was REACHED: still not "unsent"
    });

    it('the single-attachment rule: two different VMs cannot both get the disk (the competitor to B is refused while A holds it)', async () => {
      if (!b.mongoOn) return;
      const arm = new FakeArm();
      arm.attach(VM_A, DISK, arm.etag(VM_A), 'now');
      expect(() => arm.attach(VM_B, DISK, arm.etag(VM_B), 'now')).toThrow(/DiskAlreadyAttached/);
    });

    it('(iii) the operator release is refused while the disk reads attached or the hold is not unconfirmed', async () => {
      if (!b.mongoOn) return;
      const arm = new FakeArm();
      const h = await res.acquire(ada.ctx, { ...args('w'), purpose: 'attach' });
      await expect(res.operatorRelease(ada.ctx, h._id, arm.read(DISK), plus(10 * 60_000))).rejects.toThrow(/not unconfirmed/); // never submitted
      await holds.markSubmitted(ada.ctx, h._id, h.generation, T0);
      arm.attach(VM_A, DISK, arm.etag(VM_A), 'now');
      await expect(res.operatorRelease(ada.ctx, h._id, arm.read(DISK), plus(10 * 60_000))).rejects.toThrow(/attached/);
      await expect(res.operatorRelease(ada.ctx, 'hnone', arm.read(DISK))).rejects.toThrow(/no such hold/);
    });
  });

  // the context used by helper calls above that need no role
  function ctxOf() { return ada.ctx; }
  it('keeps the BoxTemplateV1 contract shape at the repository boundary', async () => {
    if (!b.mongoOn) return;
    const t = await seedTemplate();
    const stored = (await templates.get(ada.ctx, t.id)) as unknown as BoxTemplateV1;
    expect(stored.reference).toEqual({ kind: 'kept', state: 'available' });
    expect(stored.settings.dataDisk).toMatchObject({ kind: 'known', value: { kind: 'kept' } });
  });
});
