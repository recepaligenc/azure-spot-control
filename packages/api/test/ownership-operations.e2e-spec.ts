/**
 * Ownership operations (design/MULTI-TENANT-DESIGN.md §13.6-§13.9, build step 4) against a REAL Mongo replica set and the
 * real app, with FAKE Azure that speaks the ledger protocol (`ownership-ops-harness.ts`). Deterministic interleavings:
 * every race is a gate the test holds and releases; a "crash" is an error no ledger step knows about, thrown after the
 * n-th fenced phase step with the failure policy switched off (a dead process runs no error path).
 *
 * Acceptance criteria covered here: AC2 (interleavings) · AC3 (ledger through the operations) · AC4 (release) · AC5
 * (re-adopt) · AC7 (billing) · AC8 (ambiguity) · AC9 (legacy) · AC10 (the four `openFindings`, named in the test titles).
 */
import { ConflictException } from '@nestjs/common';
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { OwnershipOperationsService } from '../src/org/ownership/ownership-operations.service';
import { OwnershipAdminService } from '../src/org/ownership/ownership-admin.service';
import { QuietWindowNotElapsedError, resolveUnknownAfterQuietWindow, sessionOf } from '../src/org/ownership/ownership-ledger';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BillingService } from '../src/billing/billing.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { OrgService } from '../src/org/org.service';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import {
  Booted, Actor, CrashError, adminOfNewOrg, armId, auditRows, boot, claimDoc, seedBox, seedUsers, shutdown, SUB, RG,
} from './ownership-ops-harness';
import { NAMES } from './connection-names';

const MIN = 60_000;
let seq = 0;
const fresh = (p: string) => `${p}${++seq}x${Date.now().toString(36)}`;

describe('ownership operations — adopt · repair · release · re-adopt (real Mongo, fake Azure)', () => {
  let b: Booted;
  let A: Actor;
  let B: Actor;
  const gov = () => b.app.get(MtGovernanceService);
  const vmops = () => b.app.get(MtVmOpsService);
  const repo = () => b.app.get(OwnershipRepo);
  const ops = () => b.app.get(OwnershipOperationsService);
  const claims = () => b.mongo.registryCollection('vm_claims');
  const adopt = (name: string, actor: Actor = A) => gov().adopt(actor.ctx, actor.accountId, armId(name), `user:${actor.username}`);
  const ownedTags = (actor: Actor = A) => ({ managedBy: NAMES.managedValue, [NAMES.owner]: actor.nonce });
  const expire = (id: string) => claims().updateOne({ _id: id.toLowerCase() } as never, { $set: { 'op.renewedAt': new Date(Date.now() - 10 * MIN) } });
  const pendingAdmissions = async (actor: Actor = A) => {
    const rootId = await b.app.get(BillingService).billingRootId(actor.orgId);
    const root = await b.mongo.registryCollection('billing_admission_roots').findOne({ _id: rootId } as never) as { pending?: unknown[]; everManaged?: boolean } | null;
    return { pending: root?.pending?.length ?? 0, everManaged: root?.everManaged ?? false };
  };
  const successRows = async (action: string, id: string, actor: Actor = A) => (await auditRows(b, actor.orgId, { action, vmAzureId: id })).filter((r) => /:recorded$/.test(r.providerEventId ?? ''));
  const waitFor = async (cond: () => Promise<boolean>, what: string) => {
    for (let i = 0; i < 200; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error(`timed out waiting for ${what}`);
  };
  /** A gate the test holds: the awaited promise resolves when `open()` is called. */
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  /** Run `fn` as a process that DIES after the n-th fenced phase step: no error path runs, the lease stays as it was. */
  async function crashAfter(n: number, fn: () => Promise<unknown>): Promise<void> {
    let count = 0;
    const real = ops().advance.bind(ops());
    const adv = jest.spyOn(ops(), 'advance').mockImplementation(async (...a: Parameters<typeof real>) => { const r = await real(...a); if (++count === n) throw new CrashError(); return r; });
    const settle = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
    try { await expect(fn()).rejects.toBeInstanceOf(CrashError); } finally { adv.mockRestore(); settle.mockRestore(); }
  }
  const quarantine = (id: string, actor: Actor = A, version = 1) => b.store.for(actor.orgId).collection('vms').updateOne({ _id: id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: version } } as never);
  const row = (id: string, actor: Actor = A) => b.store.for(actor.orgId).collection('vms').findOne({ _id: id } as never) as Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    b = await boot();
    await seedUsers(b.app, ['ownops-a', 'ownops-b']);
    A = await adminOfNewOrg(b.app, 'ownops-a', 'Ownership Org A');
    B = await adminOfNewOrg(b.app, 'ownops-b', 'Ownership Org B');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });
  beforeEach(() => {
    b.azure.queue = { claim: [], remove: [], disk: [], ip: [] };
    b.azure.sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
    b.azure.diskIds = []; b.azure.diskTagged.clear();
    b.azure.afterIntent = null; b.azure.beforeClaim = null; b.azure.beforeDisk = null; b.azure.beforeIntent = null; b.azure.revokedStatus = null;
    b.azure.resumeAnswer = { state: 'landed' }; b.azure.resumed = [];
    ops().clocks = { wallNow: () => Date.now(), monoNow: () => performance.now() };
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC2 — deterministic interleavings', () => {
    it('two same-organization requests of any kinds: the second gets 409 with the FIRST operation\'s id (adopt · adopt, adopt · release, adopt · re-adopt)', async () => {
      const name = fresh('i1-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id);
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const first = adopt(name);
      await waitFor(async () => (await claimDoc(b, box.azureId))?.op?.phase === 'admitted', 'the first adopt to reach its claim');
      const opId = (await claimDoc(b, box.azureId))!.op.id as string;
      for (const second of [() => adopt(name), () => vmops().release(A.ctx, box._id), () => gov().readoptQuarantined(A.ctx, box._id, 'user:x')]) {
        const err = await second().then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
        expect(err.status).toBe(409);
        expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', operationId: opId, request: 'adopt' });
      }
      hold.open();
      await first;
      expect(b.azure.sends.claim).toBe(1);
      expect(await claimDoc(b, box.azureId)).toMatchObject({ state: 'confirmed', orgId: A.orgId });
    });

    it('two organizations\' adoptions: one is refused at the registry document, before Azure is touched; the winner finishes', async () => {
      const name = fresh('i2-'); b.azure.addVm(name);
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const first = adopt(name, A);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'admitted', 'org A to reach its claim');
      await expect(adopt(name, B)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another organization/) });
      hold.open();
      await first;
      expect(b.azure.sends.claim).toBe(1);
      await expect(adopt(name, B)).rejects.toMatchObject({ status: 409 }); // still refused once A is confirmed
      expect(await claimDoc(b, armId(name))).toMatchObject({ orgId: A.orgId, state: 'confirmed' });
    });

    it('AC10 repair-unleased-child-writes — a release during a repair\'s CHILD writes is refused (409): the children run under the operation, with a real token and a recorded intent', async () => {
      const name = fresh('i3-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      b.azure.diskIds = [`/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`];
      const hold = gate();
      let seenWrites: Array<{ kind: string; state: string }> = [];
      b.azure.afterIntent = async () => { // between the child's recorded intent and its send
        const d = (await claimDoc(b, box.azureId))!;
        seenWrites = d.op.writes.map((w: { kind: string; state: string }) => ({ kind: w.kind, state: w.state }));
        await hold.p;
      };
      const repair = adopt(name);
      await waitFor(async () => ((await claimDoc(b, box.azureId))?.op?.writes ?? []).some((w: { kind: string }) => w.kind === 'disk-tags'), 'the disk write intent');
      const err = await vmops().release(A.ctx, box._id).then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
      expect(err.status).toBe(409);
      expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', request: 'adopt' });
      expect(seenWrites).toEqual([{ kind: 'disk-tags', state: 'issuing' }]); // the child write was LEDGERED before it was sent
      hold.open();
      await repair;
      expect(await claimDoc(b, box.azureId)).toMatchObject({ state: 'confirmed' });
      expect(b.azure.vm(name).tags.managedBy).toBe(NAMES.managedValue); // the release never ran
    });

    it('a stalled attempt PAST its issue deadline never sends: the write is recorded `unsent`, the operation stops at that phase, and a retry finishes the SAME operation', async () => {
      const name = fresh('i4-'); b.azure.addVm(name);
      let skew = 0;
      ops().clocks = { wallNow: () => Date.now() + skew, monoNow: () => performance.now() + skew };
      b.azure.afterIntent = async () => { skew += 20_000; }; // the attempt stalls 20 s between the intent and the send (deadline: 10 s)
      const err = await adopt(name).then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
      expect(err.status).toBe(409);
      expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', message: expect.stringMatching(/not sent in time/) });
      expect(b.azure.sends.claim).toBe(0); // NOTHING was sent
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op.writes[0]).toMatchObject({ kind: 'vm-tags-merge', state: 'unsent' });
      expect(d).toMatchObject({ state: 'op', op: { phase: 'admitted', attempt: 'none' } });
      b.azure.afterIntent = null; skew = 0;
      await adopt(name);
      const done = (await claimDoc(b, armId(name)))!;
      expect(done.receipts[0].opId).toBe(d.op.id); // the SAME operation was finished
      expect(b.azure.sends.claim).toBe(1);
      expect(await successRows('adopt', armId(name))).toHaveLength(1);
    });

    it('a stale takeover while the first attempt is still ALIVE: the first attempt\'s next write is refused by its lost fence (no send), the successor finishes with exactly one success row', async () => {
      const name = fresh('i5-'); b.azure.addVm(name);
      const entered = gate();
      const hold = gate();
      b.azure.beforeIntent = () => { entered.open(); return hold.p; }; // hold attempt 1 before its intent, after the fresh read
      const first = adopt(name).then(() => null, (e: unknown) => e);
      try {
        await entered.p; // neither the phase nor a zero send count proves entry to the held write
        expect(b.azure.sends.claim).toBe(0);
        await expire(armId(name)); // its lease goes stale (renewals stopped, 5 minutes)
        b.azure.beforeIntent = null;
        await adopt(name); // attempt 2 takes over and finishes
        expect(b.azure.sends.claim).toBe(1);
      } finally {
        hold.open(); // release and settle the first attempt even when the successor fails
        await first;
      }
      const err = await first as { status: number; response: Record<string, unknown> };
      expect(err.status).toBe(409);
      expect(b.azure.sends.claim).toBe(1); // attempt 1 never sent
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect(await successRows('adopt', armId(name))).toHaveLength(1);
    });

    it('a renewal tick during a held step does not lose the step (the lease renewal never touches op.step)', async () => {
      const name = fresh('i6-'); b.azure.addVm(name);
      ops().renewEveryMs = 20;
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const run = adopt(name);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'admitted', 'the claim');
      const before = (await claimDoc(b, armId(name)))!.op;
      await new Promise((r) => setTimeout(r, 120)); // several renewal ticks
      const mid = (await claimDoc(b, armId(name)))!.op;
      expect(mid.renewedAt.getTime()).toBeGreaterThan(before.renewedAt.getTime());
      expect(mid.step).toBe(before.step);
      hold.open();
      await run;
      ops().renewEveryMs = 60_000;
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    // a crash after each phase, then a retry: finishes with exactly ONE success row and ONE claim send
    it.each([1, 2, 3, 4, 5, 6])('adopt: crash after phase step %i, then a retry → finished, one success row, one claim send, the SAME operation id', async (n) => {
      const name = fresh(`c${n}-`); b.azure.addVm(name);
      b.azure.diskIds = [`/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`];
      await crashAfter(n, () => adopt(name));
      const crashed = (await claimDoc(b, armId(name)))!;
      expect(crashed.state).toBe('op');
      await expire(armId(name));
      await adopt(name);
      const done = (await claimDoc(b, armId(name)))!;
      expect(done).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect(done.receipts).toHaveLength(1);
      expect(done.receipts[0].opId).toBe(crashed.op.id);
      expect(await successRows('adopt', armId(name))).toHaveLength(1);
      expect(b.azure.sends.claim).toBe(1);
      expect(b.azure.sends.disk).toBe(1);
      expect((await pendingAdmissions()).pending).toBe(0);
    });

    it('adopt: a claim that LANDED and whose attempt then died before verification is verified by the successor from the LEDGER — never sent again', async () => {
      const name = fresh('c7-'); b.azure.addVm(name);
      b.azure.queue.claim = ['landed-crash'];
      const settle = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
      await expect(adopt(name)).rejects.toBeInstanceOf(CrashError);
      settle.mockRestore();
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op.writes[0].state).toBe('landed'); // answered, not yet verified
      await expire(armId(name));
      await adopt(name);
      expect(b.azure.sends.claim).toBe(1);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('adopt (re-adopt kind): crash after each phase of a re-adopt, then a retry → finished, exactly one `re-adopt` success row', async () => {
      for (const n of [1, 2, 3, 4, 5, 6]) {
        const name = fresh(`r${n}-`); b.azure.addVm(name);
        const box = await seedBox(b, A, name);
        await quarantine(box._id);
        await crashAfter(n, () => gov().readoptQuarantined(A.ctx, box._id, 'user:x'));
        await expire(armId(name));
        await gov().readoptQuarantined(A.ctx, box._id, 'user:x');
        expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
        expect((await row(box._id))!.quarantinedAt).toBeNull();
        expect(await successRows('re-adopt', armId(name))).toHaveLength(1);
        expect(b.azure.sends.claim).toBe(n < 1 ? 0 : 1);
        b.azure.sends.claim = 0;
      }
    });

    it.each([
      ['absent', async (_n: string) => undefined, null],
      ['a CONFIRMED document of this organization', async (n: string) => { await claims().insertOne({ _id: armId(n).toLowerCase(), orgId: A.orgId, accountId: A.accountId, state: 'confirmed', gen: 2, nonce: 'none', claimedAt: new Date(), azure: { resourceId: armId(n).toLowerCase(), subscriptionId: SUB, resourceGroup: RG, name: n }, receipts: [] } as never); }, 'confirmed'],
      ['an UNCLAIMED observation fence of another organization', async (n: string) => { await claims().insertOne({ _id: armId(n).toLowerCase(), orgId: 'someone-else', accountId: 'x', state: 'unclaimed', gen: 0, nonce: 'none', claimedAt: new Date(), lastObservedAt: new Date(), azure: { resourceId: armId(n).toLowerCase(), subscriptionId: SUB, resourceGroup: RG, name: n }, receipts: [] } as never); }, 'unclaimed'],
      ['a RELEASED tombstone of another organization', async (n: string) => { await claims().insertOne({ _id: armId(n).toLowerCase(), orgId: 'someone-else', accountId: 'x', state: 'released', gen: 5, nonce: 'none', claimedAt: new Date(), releasedAt: new Date(), azure: { resourceId: armId(n).toLowerCase(), subscriptionId: SUB, resourceGroup: RG, name: n }, receipts: [] } as never); }, 'released'],
    ])('a REFUSED claim (403) from %s → `failed`: the prior shape is restored, the admission settled not-created, the ORIGINAL error returned, one failure fact', async (_label, seed, restoredState) => {
      const name = fresh('f1-'); b.azure.addVm(name);
      await seed(name);
      const genBefore = (await claimDoc(b, armId(name)))?.gen;
      b.azure.queue.claim = ['rejected'];
      await expect(adopt(name)).rejects.toMatchObject({ name: 'OwnershipWriteAnswerError', answer: { state: 'rejected', status: 403 } });
      const d = await claimDoc(b, armId(name));
      if (restoredState === null) expect(d).toBeNull();
      else {
        expect(d).toMatchObject({ state: restoredState });
        expect(d!.op).toBeUndefined();
        expect(d!.gen).toBeGreaterThan(genBefore as number);
        if (restoredState === 'confirmed') expect(d!.receipts.at(-1)).toMatchObject({ outcome: 'failed' });
        else {
          expect(d!.receipts).toEqual([]); // executing tenant's receipt must not be assigned to the restored owner
          const archive = await b.mongo.registryCollection('vm_claim_receipts').findOne({ orgId: A.orgId, azureId: armId(name).toLowerCase() } as never);
          expect(archive?.receipts.at(-1)).toMatchObject({ outcome: 'failed', accountId: A.accountId });
        }
        if (restoredState !== 'confirmed') expect(d!.orgId).toBe('someone-else'); // the previous holder is back, not us
      }
      expect((await pendingAdmissions()).pending).toBe(0);
      expect(await auditRows(b, A.orgId, { action: 'adopt-refused', vmAzureId: armId(name) })).toHaveLength(1);
      expect(await successRows('adopt', armId(name))).toEqual([]);
    });

    it('a thrown `admit` → `failed`: prior shape restored, the original error, no claim sent', async () => {
      const name = fresh('f2-'); b.azure.addVm(name);
      const spy = jest.spyOn(b.app.get(BillingAdmissionService), 'admitOrReuse').mockRejectedValueOnce(new ConflictException({ code: 'BILLING_ADMISSION_HOLD', reason: 'cancellation-in-flight' }));
      await expect(adopt(name)).rejects.toMatchObject({ status: 409, response: { code: 'BILLING_ADMISSION_HOLD' } });
      spy.mockRestore();
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect(b.azure.sends.claim).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC3 — the write ledger through the operations (D1 = SETTLE)', () => {
    it('a claim with NO ANSWER blocks every request until D1 resolves it: 409 "not yet confirmed" with the operation id; before the quiet window nothing resolves it; the admission stays pending', async () => {
      const name = fresh('s1-'); b.azure.addVm(name);
      b.azure.queue.claim = ['unknown'];
      const err = await adopt(name).then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
      expect(err.response).toMatchObject({ code: 'ownership-write-unconfirmed', operationId: expect.any(String) });
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'op', op: { attempt: 'none', phase: 'admitted' } });
      expect(d.op.writes[0].state).toBe('unknown');
      expect((await pendingAdmissions()).pending).toBe(1); // an unknown claim write leaves the admission pending (AC7)
      // a retry, a release and a re-adopt are all told the same, with the same operation id
      await expect(adopt(name)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed', operationId: d.op.id } });
      // …and the ledger itself refuses an early resolution (server clock)
      const fresh0 = (await repo().get(armId(name)))!;
      await expect(resolveUnknownAfterQuietWindow(repo(), sessionOf(fresh0), { seq: 0, freshRead: { observed: 'unmanaged', tagNames: [], readAt: new Date() } })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
      expect(b.azure.sends.claim).toBe(1);
      expect(await auditRows(b, A.orgId, { action: 'ownership-write-unconfirmed', vmAzureId: armId(name) })).toHaveLength(1); // the notification
    });

    it('after the quiet window the app SETTLES from a fresh read: the write did NOT land → the claim is issued again, once; a settle notification row is written', async () => {
      const name = fresh('s2-'); b.azure.addVm(name);
      const pendingBefore = (await pendingAdmissions()).pending;
      b.azure.queue.claim = ['unknown'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409 });
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      await adopt(name);
      expect(b.azure.sends.claim).toBe(2);
      const done = (await claimDoc(b, armId(name)))!;
      expect(done).toMatchObject({ state: 'confirmed' });
      expect(await auditRows(b, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
      expect((await pendingAdmissions()).pending).toBe(pendingBefore);
    });

    it('after the quiet window, a write that DID land (silent-landed) is settled to "ours": nothing is sent again', async () => {
      const name = fresh('s3-'); b.azure.addVm(name);
      b.azure.queue.claim = ['silent-landed'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409 });
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      await adopt(name);
      expect(b.azure.sends.claim).toBe(1);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('a VM that cannot be READ after the window stays blocked — a failed read resolves nothing', async () => {
      const name = fresh('s4-'); b.azure.addVm(name);
      b.azure.queue.claim = ['unknown'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409 });
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      b.azure.revokedStatus = 403;
      await expect(adopt(name)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
      expect((await claimDoc(b, armId(name)))!.op.writes[0].state).toBe('unknown');
    });

    it('rule (a) — an `accepted` disk poller does NOT block a takeover: the successor resumes it FIRST (resumeDiskTagPoller + ticketFromEntry), then finishes', async () => {
      const name = fresh('s5-'); b.azure.addVm(name);
      const diskId = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`;
      b.azure.diskIds = [diskId];
      b.azure.queue.disk = ['pending-poller'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op).toMatchObject({ phase: 'children', attempt: 'none' });
      expect(d.op.writes.find((w: { kind: string }) => w.kind === 'disk-tags')).toMatchObject({ state: 'accepted', poller: expect.stringMatching(/^poller:/) });
      await adopt(name);
      expect(b.azure.resumed).toHaveLength(1);
      expect(b.azure.resumed[0]).toMatchObject({ rg: RG, name: `${name}-os` });
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('rule (a) — a poller still running keeps the operation unconfirmed; nothing else is written', async () => {
      const name = fresh('s6-'); b.azure.addVm(name);
      b.azure.diskIds = [`/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`];
      b.azure.queue.disk = ['pending-poller'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409 });
      b.azure.resumeAnswer = 'pending';
      await expect(adopt(name)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'op', op: { phase: 'children' } });
    });

    it('rule (c) — a THROTTLED claim (429) is retried with a NEW intent, three tries in all; after the third the adopt FAILS with no write landed', async () => {
      const ok = fresh('t1-'); b.azure.addVm(ok);
      b.azure.queue.claim = ['throttled', 'throttled'];
      await adopt(ok);
      expect(b.azure.sends.claim).toBe(3);
      expect(await claimDoc(b, armId(ok))).toMatchObject({ state: 'confirmed' });
      b.azure.sends.claim = 0;
      const bad = fresh('t2-'); b.azure.addVm(bad);
      b.azure.queue.claim = ['throttled', 'throttled', 'throttled'];
      await expect(adopt(bad)).rejects.toMatchObject({ name: 'OwnershipWriteAnswerError', answer: { throttled: true } });
      expect(b.azure.sends.claim).toBe(3);
      expect(await claimDoc(b, armId(bad))).toBeNull(); // failed, prior shape (absent) restored
    });

    it('a child with no answer keeps the adopt at `children`; no terminal transition while a ledger entry is unresolved (AC3)', async () => {
      const name = fresh('s7-'); b.azure.addVm(name);
      b.azure.diskIds = [`/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`];
      b.azure.queue.disk = ['unknown'];
      await expect(adopt(name)).rejects.toMatchObject({ status: 409 });
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'op', op: { phase: 'children', attempt: 'none' } });
      expect(await successRows('adopt', armId(name))).toEqual([]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC4 — release', () => {
    const released = async (name: string) => (await claimDoc(b, armId(name)))!;

    it('a fresh release: attempt fact → ledgered removal → verify → mirror removed + success fact in ONE step → `released` tombstone with a receipt; the response carries the operation id', async () => {
      const name = fresh('l1-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      const res = await vmops().release(A.ctx, box._id);
      expect(res).toMatchObject({ outcome: 'released', operationId: expect.any(String) });
      expect(b.azure.vm(name).tags.managedBy).toBeUndefined();
      expect(b.azure.vm(name).tags[NAMES.owner]).toBe(A.nonce); // release removes only managedBy
      expect(await row(box._id)).toBeNull();
      const d = await released(name);
      expect(d).toMatchObject({ state: 'released', gen: expect.any(Number) });
      expect(d.releasedAt).toBeInstanceOf(Date);
      expect(d.receipts[0]).toMatchObject({ opId: res.operationId, request: 'release', mirrorId: box._id, outcome: 'released' });
      const facts = await auditRows(b, A.orgId, { action: 'release', vmAzureId: armId(name) });
      expect(facts.map((f) => f.providerEventId.replace(/^op:[^:]+:/, '')).sort()).toEqual(['recorded', 'requested']);
      expect(facts.find((f) => /requested$/.test(f.providerEventId))!.detail).not.toMatch(/tag removed/); // the old wording claimed it before the write
    });

    it.each([1, 2, 3, 4])('AC10 release-claim-before-tag-window — crash after phase step %i, then a retry BY MIRROR ID (the mirror row is already gone after step 4) → finished: one success fact, ONE removal sent', async (n) => {
      const name = fresh(`l2-${n}-`); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      await crashAfter(n, () => vmops().release(A.ctx, box._id));
      const crashed = await released(name);
      expect(crashed.state).toBe('op');
      if (n === 4) expect(await row(box._id)).toBeNull(); // the mirror row is gone: only the registry knows the release
      await expire(armId(name));
      const res = await vmops().release(A.ctx, box._id);
      expect(res.operationId).toBe(crashed.op.id);
      expect(res.outcome).toBe(n >= 2 ? 'released' : 'released');
      expect(await released(name)).toMatchObject({ state: 'released' });
      expect(b.azure.sends.remove).toBe(1);
      expect(await successRows('release', armId(name))).toHaveLength(1);
      expect(await row(box._id)).toBeNull();
    });

    it('resume BY OPERATION ID: a retry that names a FINISHED operation gets its receipt and starts nothing', async () => {
      const name = fresh('l3-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      const first = await vmops().release(A.ctx, box._id);
      const sends = b.azure.sends.remove;
      expect(await vmops().release(A.ctx, box._id, { operationId: first.operationId })).toEqual({ operationId: first.operationId, outcome: 'released' });
      expect(await vmops().release(A.ctx, box._id)).toEqual({ operationId: first.operationId, outcome: 'released' }); // by mirror id, row gone
      expect(b.azure.sends.remove).toBe(sends);
      expect((await released(name)).receipts).toHaveLength(1);
    });

    it('outcome VM GONE: the request was recorded, then the VM vanished → released locally, nothing to untag', async () => {
      const name = fresh('l4-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      await crashAfter(1, () => vmops().release(A.ctx, box._id));
      b.azure.vm(name).exists = false;
      await expire(armId(name));
      const res = await vmops().release(A.ctx, box._id);
      expect(res.outcome).toBe('vm-gone');
      expect(b.azure.sends.remove).toBe(0);
      expect(await released(name)).toMatchObject({ state: 'released' });
      expect(await row(box._id)).toBeNull();
    });

    it('outcome VM REPLACED (another instance id at that address): released locally, the NEW machine\'s tags are NOT touched', async () => {
      const name = fresh('l5-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      await crashAfter(1, () => vmops().release(A.ctx, box._id));
      b.azure.vm(name).instanceId = 'a-different-machine';
      await expire(armId(name));
      const res = await vmops().release(A.ctx, box._id);
      expect(res.outcome).toBe('vm-replaced');
      expect(b.azure.sends.remove).toBe(0);
      expect(b.azure.vm(name).tags).toEqual(ownedTags()); // untouched
      expect(await released(name)).toMatchObject({ state: 'released' });
    });

    it('outcome ACCOUNT REVOKED: the operation stays unfinished ("account unavailable"); only abandon ends it — released locally, Azure NOT changed, an audit row names the actor', async () => {
      const name = fresh('l6-'); b.azure.addVm(name, { tags: ownedTags() });
      const box = await seedBox(b, A, name);
      await crashAfter(1, () => vmops().release(A.ctx, box._id));
      b.azure.revokedStatus = 403;
      await expire(armId(name));
      await expect(vmops().release(A.ctx, box._id)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-account-unavailable' } });
      expect(await released(name)).toMatchObject({ state: 'op', op: { attempt: 'none' } });
      expect(await row(box._id)).not.toBeNull();
      const result = await b.app.get(OwnershipAdminService).abandon(A.ctx, armId(name), `user:${A.username}`);
      expect(result.settledTo).toBe('released-azure-not-changed');
      expect(await released(name)).toMatchObject({ state: 'released' });
      expect(await row(box._id)).toBeNull();
      expect(b.azure.vm(name).tags.managedBy).toBe(NAMES.managedValue); // "tags may remain" — said so in the audit row
      const fact = (await auditRows(b, A.orgId, { action: 'ownership-abandon', vmAzureId: armId(name) }))[0];
      expect(fact).toMatchObject({ actorUserId: `user:${A.username}` });
      expect(fact.detail).toMatch(/Azure was not changed/);
    });

    it('a release of ANOTHER organization\'s box id is a 404 with no registry write, and a release of an adopted-by-other VM leaves their document alone (§2 core 1)', async () => {
      const name = fresh('l7-'); b.azure.addVm(name);
      await adopt(name, B);
      const before = await claimDoc(b, armId(name));
      await expect(vmops().release(A.ctx, 'v-not-mine')).rejects.toMatchObject({ status: 404 });
      expect(await claimDoc(b, armId(name))).toEqual(before);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC5 — re-adopt: the clear and the success row are one write', () => {
    const readopt = (id: string) => gov().readoptQuarantined(A.ctx, id, 'user:x');

    it('AC10 readopt-success-record-can-be-lost — a failure of the audit row inside the finalization ABORTS the clear (the quarantine stays); the retry clears and writes the row exactly once', async () => {
      const name = fresh('q1-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id);
      // several modules provide their own MongoAuditRepo instance, so the spy goes on the class, not on one instance
      const real = MongoAuditRepo.prototype.append;
      const spy = jest.spyOn(MongoAuditRepo.prototype, 'append').mockImplementation(async function (this: MongoAuditRepo, ctx, entry, session) {
        if (session && entry.action === 're-adopt' && /:recorded$/.test(entry.providerEventId ?? '')) throw new Error('audit store down');
        return real.call(this, ctx, entry, session);
      });
      await expect(readopt(box._id)).rejects.toThrow('audit store down');
      spy.mockRestore();
      expect((await row(box._id))!.quarantinedAt).not.toBeNull(); // the clear ROLLED BACK with the failed row
      expect(await successRows('re-adopt', armId(name))).toEqual([]);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'op', op: { phase: 'children', attempt: 'none' } });
      await readopt(box._id);
      expect((await row(box._id))!.quarantinedAt).toBeNull();
      expect(await successRows('re-adopt', armId(name))).toHaveLength(1);
    });

    it('outcome CLEARED: the quarantine is cleared on the episode recorded at acceptance, one `re-adopt` row says so', async () => {
      const name = fresh('q2-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id, A, 4);
      await readopt(box._id);
      const r = (await row(box._id))!;
      expect(r.quarantinedAt).toBeNull();
      expect(r.quarantineVersion).toBe(5);
      expect((await successRows('re-adopt', armId(name)))[0].detail).toMatch(/back into management \(it had left/);
    });

    it('the episode SURVIVES a takeover — outcome NEWER QUARANTINE KEPT: the box left management again meanwhile; the clear (bound to the old episode) matches nothing; the new quarantine is kept', async () => {
      const name = fresh('q3-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id, A, 1);
      await crashAfter(5, () => readopt(box._id)); // everything but the finalization is done
      expect((await claimDoc(b, armId(name)))!.op.target).toEqual({ mirrorId: box._id, quarantineEpisode: 1 });
      // the worker saw the box return (v2: cleared), then new drift quarantined it again (v3)
      await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 3 } } as never);
      await expire(armId(name));
      await readopt(box._id);
      const r = (await row(box._id))!;
      expect(r.quarantinedAt).not.toBeNull();
      expect(r.quarantineVersion).toBe(3);
      expect((await successRows('re-adopt', armId(name)))[0].detail).toMatch(/left management again/);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('outcome ALREADY CLEAR: the worker saw the box return first', async () => {
      const name = fresh('q4-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id, A, 1);
      await crashAfter(5, () => readopt(box._id));
      await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: null, quarantineReason: null, quarantineVersion: 2 } } as never);
      await expire(armId(name));
      await readopt(box._id); // resumes though the marker is already gone: the OPERATION is the reason
      expect((await successRows('re-adopt', armId(name)))[0].detail).toMatch(/worker had already seen it return/);
    });

    it('outcome ROW MISSING: the box record was released or deleted meanwhile — the operation still ends, nothing else changes', async () => {
      const name = fresh('q5-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      await quarantine(box._id, A, 1);
      await crashAfter(5, () => readopt(box._id));
      await b.store.for(A.orgId).collection('vms').deleteOne({ _id: box._id } as never);
      await expire(armId(name));
      await readopt(box._id);
      // the mirror's own spelling of the id went with the row, so the fact carries the registry's (lowercase) spelling
      expect((await successRows('re-adopt', armId(name).toLowerCase()))[0].detail).toMatch(/box record is gone/);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC8 — the ambiguity check (re-adopt, every kind)', () => {
    const GENERIC = 'the app cannot decide who owns this machine — contact support';
    async function twoOrgsRecord(name: string, over: { aRow?: Record<string, unknown>; bRow?: Record<string, unknown>; bActor?: Actor } = {}) {
      b.azure.addVm(name);
      const a = await seedBox(b, A, name, over.aRow);
      await quarantine(a._id, A);
      const bActor = over.bActor ?? B;
      const bb = await seedBox(b, bActor, name, over.bRow);
      return { a, bb };
    }
    const attempt = async (id: string, actor: Actor) => gov().readoptQuarantined(actor.ctx, id, 'user:x').then(() => null, (e: unknown) => e) as Promise<{ status: number; response: Record<string, unknown> } | null>;

    it('AC10 readopt-ambiguous-first-wins — two organizations record one machine: re-adopt is refused for BOTH, with the one generic answer, and nothing is written to Azure or the registry', async () => {
      const name = fresh('a1-');
      const { a, bb } = await twoOrgsRecord(name);
      await quarantine(bb._id, B);
      for (const [id, actor] of [[a._id, A], [bb._id, B]] as const) {
        const err = await attempt(id, actor);
        expect(err!.status).toBe(409);
        expect(err!.response).toMatchObject({ code: 'ownership-ambiguous', message: GENERIC });
        expect(JSON.stringify(err!.response)).not.toContain(actor === A ? B.orgId : A.orgId); // nothing about the other organization
      }
      expect(b.azure.sends.claim).toBe(0);
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect((await row(a._id))!.quarantinedAt).not.toBeNull(); // quarantine kept
      expect((await auditRows(b, A.orgId, { action: 're-adopt-refused', vmAzureId: armId(name) }))[0].detail).not.toContain(B.orgId);
    });

    it('a SUSPENDED organization that records the machine still makes it ambiguous', async () => {
      const name = fresh('a2-');
      const C = await adminOfNewOrg(b.app, 'ownops-b', 'Ownership Org C-suspended');
      const { a } = await twoOrgsRecord(name, { bActor: C });
      await b.mongo.registryCollection('orgs').updateOne({ _id: C.orgId } as never, { $set: { suspendedAt: new Date() } });
      const err = await attempt(a._id, A);
      expect(err!.response).toMatchObject({ code: 'ownership-ambiguous' });
      expect(b.azure.sends.claim).toBe(0);
    });

    it('the other organization\'s row spelled in MIXED CASE is still found (ARM ids are case-insensitive)', async () => {
      const name = fresh('a3-');
      const { a } = await twoOrgsRecord(name, { bRow: { azureId: armId(name).toUpperCase().replace('/SUBSCRIPTIONS/', '/subscriptions/') } });
      expect((await attempt(a._id, A))!.response).toMatchObject({ code: 'ownership-ambiguous' });
    });

    it('UNKNOWN instance id on the row: matches on the resource id only; the same machine under ANOTHER resource id is found by its instance id', async () => {
      const name = fresh('a4-');
      const { a } = await twoOrgsRecord(name, { aRow: { vmId: null }, bRow: { vmId: 'other-instance' } });
      expect((await attempt(a._id, A))!.response).toMatchObject({ code: 'ownership-ambiguous' }); // resource id alone is enough
      const second = fresh('a4b-');
      b.azure.addVm(second);
      const a2 = await seedBox(b, A, second, { vmId: `shared-${second}` });
      await quarantine(a2._id, A);
      await seedBox(b, B, fresh('elsewhere-'), { vmId: `shared-${second}` }); // different address, SAME instance id
      expect((await attempt(a2._id, A))!.response).toMatchObject({ code: 'ownership-ambiguous' });
    });

    it('a FAILED page of the scan fails closed: refused with the same generic answer', async () => {
      const name = fresh('a5-');
      b.azure.addVm(name);
      const a = await seedBox(b, A, name);
      await quarantine(a._id, A);
      const spy = jest.spyOn(b.app.get(OrgService), 'listOrgIdsPage').mockRejectedValue(new Error('registry unavailable'));
      const err = await attempt(a._id, A);
      spy.mockRestore();
      expect(err!.response).toMatchObject({ code: 'ownership-ambiguous', message: GENERIC });
      expect(b.azure.sends.claim).toBe(0);
    });

    it('with NO other record of the machine, the re-adopt proceeds (the check is not a blanket refusal)', async () => {
      const name = fresh('a6-');
      b.azure.addVm(name);
      const a = await seedBox(b, A, name);
      await quarantine(a._id, A);
      expect(await attempt(a._id, A)).toBeNull();
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('the check runs on the REPAIR kind of a re-adopt too (the VM is still ours in Azure)', async () => {
      const name = fresh('a7-');
      b.azure.addVm(name, { tags: ownedTags() });
      const a = await seedBox(b, A, name);
      await quarantine(a._id, A);
      await seedBox(b, B, name);
      expect((await attempt(a._id, A))!.response).toMatchObject({ code: 'ownership-ambiguous' });
      expect(b.azure.sends.disk + b.azure.sends.claim).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC7 — billing admission', () => {
    it('a takeover REUSES the admission (no admission-in-flight): one pending admission from `admitted` until the claim is verified', async () => {
      const name = fresh('b1-'); b.azure.addVm(name);
      const before = (await pendingAdmissions()).pending;
      await crashAfter(2, () => adopt(name)); // admitted
      expect((await pendingAdmissions()).pending).toBe(before + 1);
      await expire(armId(name));
      await adopt(name);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect((await pendingAdmissions()).pending).toBe(before);
      expect((await pendingAdmissions()).everManaged).toBe(true);
    });

    it('a legacy PENDING admission (left by today\'s code after a non-proven failure) is reused by its deterministic id, never re-admitted', async () => {
      const name = fresh('b2-'); b.azure.addVm(name);
      await b.app.get(BillingAdmissionService).admit(A.orgId, 'adopt', armId(name)); // today's code left it pending, no registry document
      await adopt(name);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('abandon settles the admission: a crashed adopt that never claimed is restored to its prior shape and the admission is settled not-created', async () => {
      const name = fresh('b3-'); b.azure.addVm(name);
      const before = (await pendingAdmissions()).pending;
      await crashAfter(2, () => adopt(name));
      await expire(armId(name));
      const res = await b.app.get(OwnershipAdminService).abandon(A.ctx, armId(name), `user:${A.username}`);
      expect(res.settledTo).toBe('prior-shape');
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect((await pendingAdmissions()).pending).toBe(before);
    });

    it('`finish(definitely-not-created)` after the worker removed the admission (discovered) does not throw (replay-safe, OP-27a)', async () => {
      const svc = b.app.get(BillingAdmissionService);
      const id = armId(fresh('b4-'));
      const ref = await svc.admit(A.orgId, 'adopt', id);
      await svc.discovered(A.orgId, id);
      await expect(svc.finish(ref, 'definitely-not-created')).resolves.toBeUndefined();
      await expect(svc.finish(ref, 'definitely-not-created')).resolves.toBeUndefined(); // and again
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC9 — legacy documents of today\'s code', () => {
    const legacy = (name: string, over: Record<string, unknown> = {}) => claims().insertOne({
      _id: armId(name).toLowerCase(), orgId: A.orgId, accountId: A.accountId, state: 'pending', nonce: `legacy-${name}`, claimedAt: new Date(Date.now() - 2 * 60 * MIN), ...over,
    } as never);

    it('a stale legacy `pending` document with the VM still UNMANAGED: converted on first contact (resume before the claim), its synthetic write resolved under the quiet window, the adopt finishes', async () => {
      const name = fresh('g1-'); b.azure.addVm(name);
      await legacy(name);
      await adopt(name);
      expect(b.azure.sends.claim).toBe(1);
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'confirmed', gen: expect.any(Number) });
      expect(d.receipts[0]).toMatchObject({ request: 'adopt', outcome: 'adopted' });
      expect(d.receipts[0].opId).not.toMatch(/^legacy:/); // a stable ULID, not the synthetic id
      expect(await auditRows(b, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
    });

    it('a stale legacy `pending` document with the tags already OURS: converted at `verified` — no claim is sent', async () => {
      const name = fresh('g2-'); b.azure.addVm(name, { tags: ownedTags() });
      await legacy(name);
      await adopt(name);
      expect(b.azure.sends.claim).toBe(0);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('a legacy `pending` document within its 5-minute lease is a live attempt: 409 carrying the synthetic operation id; a legacy document of ANOTHER organization is refused', async () => {
      const live = fresh('g3-'); b.azure.addVm(live);
      await legacy(live, { claimedAt: new Date() });
      await expect(adopt(live)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-op-in-progress', operationId: `legacy:legacy-${live}` } });
      const other = fresh('g3b-'); b.azure.addVm(other);
      await legacy(other, { orgId: B.orgId, accountId: B.accountId });
      await expect(adopt(other)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another organization/) });
    });

    it('a legacy `confirmed` document (no gen) starts an operation normally and ends `confirmed` with every legacy field defined, so a rolled-back binary can read it', async () => {
      const name = fresh('g4-'); b.azure.addVm(name, { tags: ownedTags() });
      await claims().insertOne({ _id: armId(name).toLowerCase(), orgId: A.orgId, accountId: A.accountId, state: 'confirmed', nonce: 'old', claimedAt: new Date() } as never);
      await adopt(name);
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'confirmed', orgId: A.orgId, accountId: A.accountId, nonce: expect.any(String) });
      expect(d.claimedAt).toBeInstanceOf(Date); // the old takeClaim's `cur.claimedAt.getTime()` never throws
      expect(d.op).toBeUndefined();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('§13.6.7 — abandon and the platform override (service level; the HTTP negatives are in ownership-admin-adversarial)', () => {
    const admin = () => b.app.get(OwnershipAdminService);
    const abandon = (name: string, actor: Actor = A) => admin().abandon(actor.ctx, armId(name), `user:${actor.username}`);

    it('adopt · Azure shows OURS → confirmed; the audit row names the actor; children not stamped are listed', async () => {
      const name = fresh('x1-'); b.azure.addVm(name);
      await crashAfter(4, () => adopt(name)); // verified: the tags are ours
      await expire(armId(name));
      expect((await abandon(name)).settledTo).toBe('confirmed');
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect((await auditRows(b, A.orgId, { action: 'ownership-abandon', vmAzureId: armId(name) }))[0]).toMatchObject({ actorUserId: `user:${A.username}` });
    });

    it('adopt · Azure shows UNMANAGED and no claim landed → the document\'s prior shape; a landed claim that Azure no longer shows is NOT guessed at (409)', async () => {
      const name = fresh('x2-'); b.azure.addVm(name);
      await crashAfter(2, () => adopt(name));
      await expire(armId(name));
      expect((await abandon(name)).settledTo).toBe('prior-shape');
      expect(await claimDoc(b, armId(name))).toBeNull();
      const odd = fresh('x2b-'); b.azure.addVm(odd);
      b.azure.queue.claim = ['landed-crash'];
      const settle = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
      await expect(adopt(odd)).rejects.toBeInstanceOf(CrashError);
      settle.mockRestore();
      await expire(armId(odd));
      b.azure.vm(odd).tags = {}; // someone stripped the tags after our claim landed
      await expect(abandon(odd)).rejects.toMatchObject({ status: 409 });
      expect((await claimDoc(b, armId(odd)))!.state).toBe('op'); // left unfinished, takeover-able
    });

    it('release · managedBy gone → finishes as a release; still managed → back to confirmed and the mirror row is kept', async () => {
      const gone = fresh('x3-'); b.azure.addVm(gone, { tags: ownedTags() });
      const g = await seedBox(b, A, gone);
      await crashAfter(1, () => vmops().release(A.ctx, g._id));
      delete b.azure.vm(gone).tags.managedBy;
      await expire(armId(gone));
      expect((await abandon(gone)).settledTo).toBe('released');
      expect(await row(g._id)).toBeNull();
      const kept = fresh('x3b-'); b.azure.addVm(kept, { tags: ownedTags() });
      const k = await seedBox(b, A, kept);
      await crashAfter(1, () => vmops().release(A.ctx, k._id));
      await expire(armId(kept));
      expect((await abandon(kept)).settledTo).toBe('confirmed');
      expect(await row(k._id)).not.toBeNull();
      expect(await claimDoc(b, armId(kept))).toMatchObject({ state: 'confirmed' });
    });

    it('abandon is refused while an attempt runs (live lease), while a write is unresolved, for another organization, and when nothing is unfinished', async () => {
      const name = fresh('x4-'); b.azure.addVm(name);
      const hold = gate(); b.azure.beforeClaim = () => hold.p;
      const run = adopt(name);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'admitted', 'the claim');
      await expect(abandon(name)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-op-in-progress' } });
      await expect(abandon(name, B)).rejects.toMatchObject({ status: 404 }); // another organization: indistinguishable from absent
      hold.open(); await run;
      await expect(abandon(name)).rejects.toMatchObject({ status: 404 }); // confirmed: nothing unfinished
      const u = fresh('x4b-'); b.azure.addVm(u);
      b.azure.queue.claim = ['unknown'];
      await expect(adopt(u)).rejects.toMatchObject({ status: 409 });
      await expect(abandon(u)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
    });

    it('platform OVERRIDE: resolves an unresolvable write (the account is DELETED) to `unknown-abandoned` with the account state as evidence and an audit row naming the operator; then abandon works', async () => {
      const D = await adminOfNewOrg(b.app, 'ownops-b', 'Ownership Org D-override');
      const name = fresh('x5-'); b.azure.addVm(name);
      b.azure.queue.claim = ['unknown'];
      await expect(adopt(name, D)).rejects.toMatchObject({ status: 409 });
      await expect(admin().override('platform-op', armId(name))).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/available/) }); // account healthy: refused
      await b.store.for(D.orgId).collection('accounts').deleteOne({ _id: D.accountId } as never);
      const res = await admin().override('platform-op', armId(name));
      expect(res.abandonedWrites).toBe(1);
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op.writes[0]).toMatchObject({ state: 'unknown-abandoned', evidence: { account: 'deleted' } });
      const fact = (await auditRows(b, D.orgId, { action: 'ownership-override' }))[0];
      expect(fact.actorUserId).toBe('platform:platform-op');
      expect(fact.detail).toMatch(/account is deleted/);
      await expire(armId(name));
      // the account is gone, so Azure cannot be read: an ADOPT stays unfinished (only a release may finish locally, §13.6.7)
      await expect(abandon(name, D)).rejects.toMatchObject({ status: 409 });
      expect((await claimDoc(b, armId(name)))!.state).toBe('op');
    });
  });

  describe('AC12 — the box page\'s operation view (API projection; the web part is a separate brief)', () => {
    it('an unconfirmed claim shows as `change-unconfirmed` with the settle time on the box\'s detail; another organization sees nothing; once finished the view is gone', async () => {
      const name = fresh('v1-'); b.azure.addVm(name);
      const box = await seedBox(b, A, name);
      b.azure.queue.claim = ['unknown'];
      const err = await adopt(name).then(() => null, (e: unknown) => e) as { response: { operationId: string; code: string } };
      const detail = await A.agent.get(`/api/mt/vms/${box._id}`).expect(200);
      expect(detail.body.ownershipOperation).toMatchObject({ v: 1, operationId: err.response.operationId, request: 'adopt', state: 'change-unconfirmed', phase: 'admitted', resolvableAt: expect.stringMatching(/^\d{4}-/) });
      expect(JSON.stringify(detail.body.ownershipOperation)).not.toMatch(/spotOrg|idlezeroOrg|managedBy|nonce|accountId/);
      await B.agent.get(`/api/mt/vms/${box._id}`).expect(404);
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      await adopt(name);
      const after = await A.agent.get(`/api/mt/vms/${box._id}`).expect(200);
      expect(after.body.ownershipOperation).toBeUndefined();
    });
  });

  it('the registry repository keeps every vm_claims filter org-literal (the box row id alone never selects another organization\'s document)', async () => {
    const name = fresh('z1-'); b.azure.addVm(name);
    await adopt(name, B);
    expect(await repo().findByMirror(A.orgId, 'v-anything')).toBeNull();
    expect((await b.app.get(MongoVmsRepo).getByAzureIdAnyCase(A.ctx, armId(name)))).toBeNull();
  });
});
