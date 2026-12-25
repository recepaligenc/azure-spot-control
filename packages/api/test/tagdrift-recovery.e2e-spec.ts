/**
 * TAG-DRIFT RECOVERY (design/MULTI-TENANT-DESIGN.md §14): the two refused shapes of a re-adopt — `recover-a` (only
 * `spotOrg` was stripped) and `recover-b` (a drifted ON-DEMAND box) — run as phases of the SAME re-adopt operation,
 * against a REAL Mongo replica set and the real app, with FAKE Azure that speaks the ledger protocol
 * (`ownership-ops-harness.ts`). The fake's recovery write runs the REAL pure second check (`recheckBeforeWrite`), so it can
 * never be more lenient than production.
 *
 * Acceptance criteria (§14.6) covered here, by describe block: AC1 case A · AC2 case B (CASE-B=NOW) · AC3 every refusal
 * writes nothing but its refusal row · AC4 two organizations record the machine (the R1 scenario), on all four kinds ·
 * AC5 no admission, `discovered()` before any child write · AC6 unknown outcomes and the three retries · AC6b the one-step
 * finalization, the four outcomes, the episode across a takeover · AC7 interleavings · AC10 wording. AC8 (cross-org 404)
 * lives in `mt-routes-adversarial.e2e-spec.ts`; AC9 (the live tag write stays gated) in
 * `src/azure/recover-ownership-tags.spec.ts`, because the harness replaces the compute service this gate sits inside.
 *
 * A "crash" is an error no ledger step knows about, thrown after the n-th fenced phase step with the failure policy
 * switched off (a dead process runs no error path). The phases of a recovery are: 1 resolving · 2 claim-issued · 3 verified
 * · 4 children · 5 recorded (the one-step finalization) — so `crashAfter(4)` is "everything but the finalization".
 */
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { OwnershipRepo } from '../src/org/ownership/ownership.repo';
import { OwnershipOperationsService } from '../src/org/ownership/ownership-operations.service';
import { azureRefFromId } from '../src/org/ownership/ownership-record';
import { REFUSAL_WORDS } from '../src/org/ownership/recovery-proof';
import { OwnershipAdminService } from '../src/org/ownership/ownership-admin.service';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { BillingService } from '../src/billing/billing.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import { OrgService } from '../src/org/org.service';
import {
  Booted, Actor, CrashError, adminOfNewOrg, armId, auditRows, boot, claimDoc, seedBox, seedUsers, shutdown, SUB, RG,
} from './ownership-ops-harness';
import { NAMES } from './connection-names';

const MIN = 60_000;
const OURS = NAMES.managedValue;
let seq = 0;
const fresh = (p: string) => `${p}${++seq}x${Date.now().toString(36)}`;

describe('tag-drift recovery — re-adopt kinds recover-a and recover-b (real Mongo, fake Azure)', () => {
  let b: Booted;
  let A: Actor;
  let B: Actor;
  const gov = () => b.app.get(MtGovernanceService);
  const vmops = () => b.app.get(MtVmOpsService);
  const repo = () => b.app.get(OwnershipRepo);
  const ops = () => b.app.get(OwnershipOperationsService);
  const claims = () => b.mongo.registryCollection('vm_claims');
  const readopt = (id: string, actor: Actor = A) => gov().readoptQuarantined(actor.ctx, id, `user:${actor.username}`);
  const attempt = (id: string, actor: Actor = A) => readopt(id, actor).then(() => null, (e: unknown) => e) as Promise<{ status: number; response: Record<string, any> } | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const expire = (id: string) => claims().updateOne({ _id: id.toLowerCase() } as never, { $set: { 'op.renewedAt': new Date(Date.now() - 10 * MIN) } });
  const quarantine = (id: string, actor: Actor = A, version = 1) => b.store.for(actor.orgId).collection('vms').updateOne({ _id: id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: version } } as never);
  const row = (id: string, actor: Actor = A) => b.store.for(actor.orgId).collection('vms').findOne({ _id: id } as never) as Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const pendingAdmissions = async (actor: Actor = A) => {
    const rootId = await b.app.get(BillingService).billingRootId(actor.orgId);
    const root = await b.mongo.registryCollection('billing_admission_roots').findOne({ _id: rootId } as never) as { pending?: unknown[]; everManaged?: boolean } | null;
    return { pending: root?.pending?.length ?? 0, everManaged: root?.everManaged ?? false };
  };
  const successRows = async (id: string, actor: Actor = A) => (await auditRows(b, actor.orgId, { action: 're-adopt', vmAzureId: id })).filter((r) => /:recorded$/.test(r.providerEventId ?? ''));
  const waitFor = async (cond: () => Promise<boolean>, what: string) => {
    for (let i = 0; i < 200; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error(`timed out waiting for ${what}`);
  };
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  const diskIdOf = (name: string) => `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}-os`;
  /** Run `fn` as a process that DIES after the n-th fenced phase step: no error path runs, the lease stays as it was. */
  async function crashAfter(n: number, fn: () => Promise<unknown>): Promise<void> {
    let count = 0;
    const real = ops().advance.bind(ops());
    const adv = jest.spyOn(ops(), 'advance').mockImplementation(async (...a: Parameters<typeof real>) => { const r = await real(...a); if (++count === n) throw new CrashError(); return r; });
    const settle = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
    try { await expect(fn()).rejects.toBeInstanceOf(CrashError); } finally { adv.mockRestore(); settle.mockRestore(); }
  }

  /** Case A: managedBy still ours, spotOrg stripped; the box row is quarantined and recorded the machine's instance id. */
  async function driftA(name: string, rowOver: Record<string, unknown> = {}, vmOver: Record<string, unknown> = {}, actor: Actor = A) {
    b.azure.addVm(name, { tags: { managedBy: OURS }, ...vmOver });
    const box = await seedBox(b, actor, name, rowOver);
    await quarantine(box._id, actor);
    return box;
  }
  /** Case B: a Regular (on-demand) box that lost both tags; its row records it as on-demand. */
  async function driftB(name: string, rowOver: Record<string, unknown> = {}, vmOver: Record<string, unknown> = {}, actor: Actor = A) {
    b.azure.addVm(name, { priority: 'regular', tags: {}, ...vmOver });
    const box = await seedBox(b, actor, name, { priority: 'ondemand', ...rowOver });
    await quarantine(box._id, actor);
    return box;
  }
  const tagsOf = (name: string) => ({ ...b.azure.vm(name).tags });

  beforeAll(async () => {
    b = await boot();
    await seedUsers(b.app, ['tagdrift-a', 'tagdrift-b', 'tagdrift-c']);
    A = await adminOfNewOrg(b.app, 'tagdrift-a', 'Tagdrift Org A');
    B = await adminOfNewOrg(b.app, 'tagdrift-b', 'Tagdrift Org B');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });
  beforeEach(() => {
    b.azure.queue = { claim: [], remove: [], disk: [], ip: [] };
    b.azure.sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
    b.azure.diskIds = []; b.azure.diskTagged.clear();
    b.azure.afterIntent = null; b.azure.beforeClaim = null; b.azure.beforeDisk = null; b.azure.beforeIntent = null; b.azure.revokedStatus = null;
    b.azure.resumeAnswer = { state: 'landed' }; b.azure.resumed = [];
    ops().clocks = { wallNow: () => Date.now(), monoNow: () => performance.now() };
    ops().renewEveryMs = 60_000;
    delete process.env.MANAGED_NAME_PREFIX;
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC1 — case A recovers: only spotOrg was stripped', () => {
    it('canonical spotOrg ours afterwards, registry `confirmed`, quarantine cleared, ONE `re-adopt` row with outcome "cleared", ONE receipt; the children are re-stamped', async () => {
      const name = fresh('a1-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await driftA(name, {}, {});
      const version = (await row(box._id))!.quarantineVersion;
      await readopt(box._id);
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      expect(b.azure.sends.claim).toBe(1); // ONE tag write: spotOrg merged, managedBy untouched
      expect(b.azure.sends.disk).toBe(1); //   and the children after it
      const doc = (await claimDoc(b, armId(name)))!;
      expect(doc).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect(doc.receipts).toHaveLength(1);
      expect(doc.receipts[0]).toMatchObject({ request: 'readopt', kind: 'recover-a', outcome: 're-adopted', mirrorId: box._id });
      expect(doc.op).toBeUndefined();
      const r = (await row(box._id))!;
      expect(r.quarantinedAt).toBeNull();
      expect(r.quarantineVersion).toBe(version + 1);
      const done = await successRows(armId(name));
      expect(done).toHaveLength(1);
      expect(done[0].detail).toMatch(/back into management/);
      expect(done[0].detail).toMatch(new RegExp(`the missing ${NAMES.owner} tag was written back`));
      expect(done[0].detail).toMatch(/\(it had left:/);
      expect(await auditRows(b, A.orgId, { action: 're-adopt-refused', vmAzureId: armId(name) })).toEqual([]);
    });

    it('the ledger entry of the recovery write: one `vm-tags-merge`, intent = spotOrg ALONE, verified by the shared read rule (read from a crashed copy of the same flow)', async () => {
      const name = fresh('a1b-');
      const box = await driftA(name);
      await crashAfter(3, () => readopt(box._id)); // resolving · claim-issued · verified: the write is done, the children are not
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op).toMatchObject({ kind: 'recover-a', phase: 'verified', request: 'readopt' });
      expect(d.op.writes).toHaveLength(1);
      expect(d.op.writes[0]).toMatchObject({
        kind: 'vm-tags-merge', state: 'verified', intent: { operation: 'Merge', tags: [{ key: NAMES.owner, value: A.nonce }] },
        evidence: { rule: 'claimedByOrg', claimedByUs: true, tagNames: [NAMES.owner] },
      });
    });

    it('a repeated request after success is a no-op (the box is no longer quarantined): nothing is written again', async () => {
      const name = fresh('a1c-');
      const box = await driftA(name);
      await readopt(box._id);
      const before = { ...b.azure.sends };
      await readopt(box._id);
      expect(b.azure.sends).toEqual(before);
      expect(await successRows(armId(name))).toHaveLength(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC2 — case B recovers (owner decision CASE-B=NOW): a drifted ON-DEMAND box', () => {
    it('managedBy AND spotOrg written back, the box is still on-demand, registry confirmed, quarantine cleared, one success row, one receipt', async () => {
      const name = fresh('b1-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await driftB(name);
      await readopt(box._id);
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      expect(b.azure.vm(name).priority).toBe('regular'); // never substituted: the machine is exactly what it was
      expect(b.azure.sends.claim).toBe(1);
      expect(b.azure.sends.disk).toBe(1);
      const doc = (await claimDoc(b, armId(name)))!;
      expect(doc).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect(doc.receipts[0]).toMatchObject({ request: 'readopt', kind: 'recover-b', outcome: 're-adopted' });
      expect((await row(box._id))!.quarantinedAt).toBeNull();
      const done = await successRows(armId(name));
      expect(done).toHaveLength(1);
      expect(done[0].detail).toMatch(new RegExp(`the missing managedBy and ${NAMES.owner} tags were written back`));
    });

    it('the recovery write merges BOTH keys (read from a crashed copy of the same flow)', async () => {
      const name = fresh('b1b-');
      const box = await driftB(name);
      await crashAfter(3, () => readopt(box._id));
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op).toMatchObject({ kind: 'recover-b', phase: 'verified' });
      expect(d.op.writes[0].intent).toEqual({ operation: 'Merge', tags: expect.arrayContaining([{ key: 'managedBy', value: OURS }, { key: NAMES.owner, value: A.nonce }]) });
      expect(d.op.writes[0].intent.tags).toHaveLength(2);
    });

    it('a case-B box that still carries OUR spotOrg recovers too (spotOrg "absent or ours")', async () => {
      const name = fresh('b1c-');
      const box = await driftB(name, {}, { tags: { [NAMES.owner]: A.nonce } });
      await readopt(box._id);
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      expect((await claimDoc(b, armId(name)))!.receipts[0]).toMatchObject({ kind: 'recover-b' });
    });

    it('§14.7 plain adoption keeps its spot-only rule: the SAME on-demand box, never quarantined, is refused by the adopt route (400) and nothing is written', async () => {
      const name = fresh('b1d-');
      b.azure.addVm(name, { priority: 'regular', tags: {} });
      await expect(gov().adopt(A.ctx, A.accountId, armId(name), 'user:x')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/spot-only/) });
      expect(b.azure.sends.claim).toBe(0);
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect(tagsOf(name)).toEqual({});
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC3 + AC10 — every refusal says why in the words of §14.5 and writes NOTHING but its refusal row', () => {
    interface Setup { box: { _id: string; azureId: string }; name: string; before: Awaited<ReturnType<typeof snapshot>> }
    async function snapshot(name: string, id: string, actor: Actor = A) {
      return {
        tags: tagsOf(name), sends: { ...b.azure.sends }, doc: await claimDoc(b, armId(name)), row: await row(id, actor),
        billing: await pendingAdmissions(actor), audit: (await auditRows(b, actor.orgId, { vmAzureId: armId(name) })).map((r) => r.action),
      };
    }
    /** Nothing changed except ONE `re-adopt-refused` row — asserted on Azure tag writes, the registry, the mirror and billing. */
    async function expectOnlyTheRefusal(s: Setup, actor: Actor = A) {
      const after = await snapshot(s.name, s.box._id, actor);
      expect(after.tags).toEqual(s.before.tags); //                                                   Azure: no tag changed…
      expect(after.sends).toEqual({ claim: 0, remove: 0, disk: 0, ip: 0 }); //                          …and nothing was sent
      expect(after.doc).toBeNull(); //                                                                   registry: the prior (absent) shape is back
      expect(after.row).toEqual(s.before.row); //                                                       mirror: byte-identical, still quarantined
      expect(after.row!.quarantinedAt).not.toBeNull();
      expect(after.billing).toEqual(s.before.billing); //                                               billing: no admission opened, no usage seen
      expect(after.audit).toEqual([...s.before.audit, 're-adopt-refused']); //                          timeline: exactly one new fact, the refusal
    }

    const table: Array<{ title: string; setup: () => Promise<{ box: { _id: string; azureId: string }; name: string }>; reason: string; condition: number; words?: string }> = [
      {
        title: '2 — the row never recorded which machine it is',
        setup: async () => { const name = fresh('r2a-'); return { name, box: await driftA(name, { vmId: null }) }; },
        reason: 'no-instance-id', condition: 2, words: 'this box left management before the app recorded which machine it is — restore its tags in Azure',
      },
      {
        title: '2 — a different machine now lives at the address',
        setup: async () => { const name = fresh('r2b-'); return { name, box: await driftA(name, {}, { instanceId: 'a-different-machine' }) }; },
        reason: 'machine-replaced', condition: 2, words: 'a different machine now lives at this address — the record follows the new one',
      },
      {
        title: '4 — another organization\'s spotOrg is on the machine (case A shape)',
        setup: async () => { const name = fresh('r4a-'); return { name, box: await driftA(name, {}, { tags: { managedBy: OURS, [NAMES.owner]: B.nonce } }) }; },
        reason: 'other-owner', condition: 4, words: 'another organization or tool owns this machine now',
      },
      {
        title: '4 — another organization\'s spotOrg under a LOWER-CASE spelling (case A shape)',
        setup: async () => { const name = fresh('r4b-'); return { name, box: await driftA(name, {}, { tags: { managedBy: OURS, [NAMES.owner.toLowerCase()]: B.nonce } }) }; },
        reason: 'other-owner', condition: 4, words: 'another organization or tool owns this machine now',
      },
      {
        title: '4 — another tool\'s managedBy on an on-demand box (case B shape)',
        setup: async () => { const name = fresh('r4c-'); return { name, box: await driftB(name, {}, { tags: { managedBy: 'terraform' } }) }; },
        reason: 'other-owner', condition: 4, words: 'another organization or tool owns this machine now',
      },
      {
        title: '4 — another organization\'s spotOrg on an on-demand box (case B shape)',
        setup: async () => { const name = fresh('r4d-'); return { name, box: await driftB(name, {}, { tags: { [NAMES.owner]: B.nonce } }) }; },
        reason: 'other-owner', condition: 4, words: 'another organization or tool owns this machine now',
      },
      {
        title: '6 — the record says on-demand and the machine is spot',
        setup: async () => { const name = fresh('r6a-'); return { name, box: await driftA(name, { priority: 'ondemand' }) }; },
        reason: 'kind-mismatch', condition: 6, words: "the machine's kind no longer matches the record",
      },
      {
        title: '6 — the record says spot and the machine is on-demand',
        setup: async () => { const name = fresh('r6b-'); return { name, box: await driftB(name, { priority: 'spot' }) }; },
        reason: 'kind-mismatch', condition: 6, words: "the machine's kind no longer matches the record",
      },
      {
        title: '7 — an ownership tag spelled in another letter case would capture the Merge',
        setup: async () => { const name = fresh('r7a-'); return { name, box: await driftA(name, {}, { tags: { managedBy: OURS, SpotOrg: '' } }) }; },
        reason: 'stray-spelling', condition: 7,
      },
      {
        title: '7 — managedBy ours only under another spelling is not "canonical ours"',
        setup: async () => { const name = fresh('r7b-'); return { name, box: await driftB(name, {}, { tags: { ManagedBy: OURS } }) }; },
        // not unmanaged (a managedBy key exists) and not ours (the shared read rule needs the canonical spelling): it
        // reaches the proof, which sees our value under a spelling the Merge would not overwrite
        reason: 'stray-spelling', condition: 7,
      },
    ];

    it.each(table)('$title → 409 `readopt-refused` ($reason)', async ({ setup, reason, condition, words }) => {
      const s = await setup();
      const full: Setup = { ...s, before: await snapshot(s.name, s.box._id) };
      const err = await attempt(s.box._id);
      expect(err!.status).toBe(409);
      expect(err!.response).toMatchObject({ statusCode: 409, code: 'readopt-refused', reason, message: REFUSAL_WORDS[reason as keyof typeof REFUSAL_WORDS] });
      if (words) expect(err!.response.message).toBe(words); // the sentence of §14.5, asserted literally and not through the constant
      // the answer names no organization, no nonce, no count (AC10)
      expect(JSON.stringify(err!.response)).not.toContain(A.orgId);
      expect(JSON.stringify(err!.response)).not.toContain(B.orgId);
      expect(JSON.stringify(err!.response)).not.toContain(B.nonce);
      await expectOnlyTheRefusal(full);
      const refusal = await auditRows(b, A.orgId, { action: 're-adopt-refused', vmAzureId: armId(s.name) });
      expect(refusal).toHaveLength(1);
      expect(refusal[0].detail).toContain(`condition ${condition}: ${reason}`);
      expect(refusal[0].detail).toContain('nothing was changed in Azure');
      expect(refusal[0].detail).not.toContain(B.nonce);
      // …and the refusal is not a stuck state: no operation is left holding the machine
      expect(await claims().countDocuments({ _id: armId(s.name).toLowerCase() } as never)).toBe(0);
    });

    it('1 — the configured MANAGED_NAME_PREFIX no longer matches the machine → refused (name-prefix), nothing written', async () => {
      const name = fresh('r1a-');
      const box = await driftA(name);
      const s: Setup = { box, name, before: await snapshot(name, box._id) };
      process.env.MANAGED_NAME_PREFIX = 'zzz-not-this-';
      try {
        const err = await attempt(box._id);
        expect(err!.response).toMatchObject({ code: 'readopt-refused', reason: 'name-prefix' });
      } finally { delete process.env.MANAGED_NAME_PREFIX; }
      await expectOnlyTheRefusal(s);
    });

    it('5 — the account\'s declared resource-group scope is enforced BEFORE the operation is accepted: nothing is recorded at all, not even a refusal row', async () => {
      const name = fresh('r5a-');
      const box = await driftA(name);
      const before = await snapshot(name, box._id);
      const accounts = b.store.for(A.orgId).collection('accounts');
      await accounts.updateOne({ _id: A.accountId } as never, { $set: { scopeRg: 'some-other-rg' } } as never);
      try {
        const err = await attempt(box._id);
        expect(err!.status).toBe(404);
        expect(String(err!.response?.message ?? '')).toMatch(/declared resource-group scope/);
      } finally { await accounts.updateOne({ _id: A.accountId } as never, { $unset: { scopeRg: '' } } as never); }
      const after = await snapshot(name, box._id);
      expect(after).toEqual(before); // no registry document, no audit fact, no write
    });

    it('a VM that cannot be read back (gone) keeps the old "not found" answer, nothing is written, and the quarantine stays', async () => {
      const name = fresh('r0a-');
      const box = await driftA(name);
      b.azure.vm(name).exists = false;
      const err = await attempt(box._id);
      expect(err!.status).toBe(404);
      expect(b.azure.sends).toEqual({ claim: 0, remove: 0, disk: 0, ip: 0 });
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect((await row(box._id))!.quarantinedAt).not.toBeNull();
    });

    describe('the SECOND check, under the per-VM lock, immediately before the send', () => {
      it('another organization writes spotOrg AFTER the first check and before the send → refused (condition 4), NOTHING sent, no ledger entry, the other organization\'s tag untouched', async () => {
        const name = fresh('s2a-');
        const box = await driftA(name);
        b.azure.beforeClaim = async () => { b.azure.vm(name).tags[NAMES.owner] = B.nonce; }; // the window between the two checks
        const err = await attempt(box._id);
        expect(err!.response).toMatchObject({ code: 'readopt-refused', reason: 'other-owner' });
        expect(b.azure.sends.claim).toBe(0);
        expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: B.nonce }); // not overwritten
        expect(await claimDoc(b, armId(name))).toBeNull(); // the `failed` edge: prior shape restored, and no entry was ever recorded
        expect((await row(box._id))!.quarantinedAt).not.toBeNull();
        const refusal = await auditRows(b, A.orgId, { action: 're-adopt-refused', vmAzureId: armId(name) });
        expect(refusal).toHaveLength(1);
        expect(refusal[0].detail).toContain('condition 4: other-owner');
        expect((await pendingAdmissions()).pending).toBe(0);
      });

      it('the machine is replaced between the two checks → refused (condition 2); the kind changes between them → refused (condition 6)', async () => {
        const n1 = fresh('s2b-');
        const b1 = await driftA(n1);
        b.azure.beforeClaim = async () => { b.azure.vm(n1).instanceId = 'replaced-meanwhile'; };
        expect((await attempt(b1._id))!.response).toMatchObject({ code: 'readopt-refused', reason: 'machine-replaced' });
        const n2 = fresh('s2c-');
        const b2 = await driftA(n2);
        b.azure.beforeClaim = async () => { b.azure.vm(n2).priority = 'regular'; };
        expect((await attempt(b2._id))!.response).toMatchObject({ code: 'readopt-refused', reason: 'kind-mismatch' });
        expect(b.azure.sends.claim).toBe(0);
        expect(tagsOf(n1)).toEqual({ managedBy: OURS });
        expect(tagsOf(n2)).toEqual({ managedBy: OURS });
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC4 — two organizations record the machine: BOTH are refused (the R1 scenario), on all four kinds', () => {
    const GENERIC = 'the app cannot decide who owns this machine — contact support';
    const shapes: Array<[string, (name: string) => void]> = [
      ['adopt (an unmanaged SPOT machine)', (n) => { b.azure.addVm(n); }],
      ['repair (still ours in Azure)', (n) => { b.azure.addVm(n, { tags: { managedBy: OURS, [NAMES.owner]: A.nonce } }); }],
      ['recover-a (spotOrg stripped)', (n) => { b.azure.addVm(n, { tags: { managedBy: OURS } }); }],
      ['recover-b (a drifted on-demand box)', (n) => { b.azure.addVm(n, { priority: 'regular', tags: {} }); }],
    ];
    it.each(shapes)('%s: refused for BOTH organizations with the one generic answer; nothing is written to Azure or the registry; both stay quarantined', async (_kind, make) => {
      const name = fresh('x1-');
      make(name);
      const onDemand = _kind.startsWith('recover-b');
      const a = await seedBox(b, A, name, onDemand ? { priority: 'ondemand' } : {});
      await quarantine(a._id, A);
      const bb = await seedBox(b, B, name, onDemand ? { priority: 'ondemand' } : {});
      await quarantine(bb._id, B);
      const tagsBefore = tagsOf(name);
      for (const [id, actor] of [[a._id, A], [bb._id, B]] as const) {
        const err = await attempt(id, actor);
        expect(err!.status).toBe(409);
        expect(err!.response).toMatchObject({ code: 'ownership-ambiguous', message: GENERIC });
        expect(JSON.stringify(err!.response)).not.toContain(actor === A ? B.orgId : A.orgId);
        expect(await row(id, actor)).toMatchObject({ quarantineReason: 'tag-drift' });
        expect((await row(id, actor))!.quarantinedAt).not.toBeNull();
        const refusal = await auditRows(b, actor.orgId, { action: 're-adopt-refused', vmAzureId: armId(name) });
        expect(refusal).toHaveLength(1);
        expect(refusal[0].detail).toContain('condition 3: ambiguous');
        expect(refusal[0].detail).not.toContain(actor === A ? B.orgId : A.orgId);
      }
      expect(b.azure.sends).toEqual({ claim: 0, remove: 0, disk: 0, ip: 0 });
      expect(tagsOf(name)).toEqual(tagsBefore);
      expect(await claimDoc(b, armId(name))).toBeNull();
    });

    it('a recovery is refused when the SCAN cannot finish (fail closed), exactly like a yes', async () => {
      const name = fresh('x2-');
      const box = await driftA(name);
      const spy = jest.spyOn(b.app.get(OrgService), 'listOrgIdsPage').mockRejectedValue(new Error('registry unavailable'));
      const err = await attempt(box._id);
      spy.mockRestore();
      expect(err!.response).toMatchObject({ code: 'ownership-ambiguous', message: GENERIC });
      expect(b.azure.sends.claim).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC5 — recovery never admits; it records use before any child write', () => {
    it.each([['recover-a', driftA], ['recover-b', driftB]] as const)('%s: no admission is opened at any moment; billing has seen the box (`discovered`) BEFORE the first child write', async (_k, drift) => {
      const C = await adminOfNewOrg(b.app, 'tagdrift-c', `Tagdrift Org C-${_k}`); // a fresh billing root: "everManaged" starts false
      const name = fresh('p1-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await drift(name, {}, {}, C);
      expect(await pendingAdmissions(C)).toEqual({ pending: 0, everManaged: false });
      const admit = jest.spyOn(b.app.get(BillingAdmissionService), 'admitOrReuse');
      const admitPlain = jest.spyOn(b.app.get(BillingAdmissionService), 'admit');
      let atFirstChildWrite: { pending: number; everManaged: boolean } | null = null;
      b.azure.beforeDisk = async () => { atFirstChildWrite = await pendingAdmissions(C); };
      await readopt(box._id, C);
      expect(atFirstChildWrite).toEqual({ pending: 0, everManaged: true }); // seen as managed use, and still nothing pending
      expect(admit).not.toHaveBeenCalled();
      expect(admitPlain).not.toHaveBeenCalled();
      expect(await pendingAdmissions(C)).toEqual({ pending: 0, everManaged: true });
      admit.mockRestore(); admitPlain.mockRestore();
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed', orgId: C.orgId });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC6 — an UNKNOWN outcome stops the attempt; the three retries each reach their stated state (D1 = SETTLE)', () => {
    const KINDS = [['recover-a', driftA], ['recover-b', driftB]] as const;

    it.each(KINDS)('%s: a tag write with no answer → 409 "not yet confirmed" with the operation id; no success row; the quarantine is NOT cleared; the attempt ends; the children never run', async (kind, drift) => {
      const name = fresh('u1-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await drift(name);
      b.azure.queue.claim = ['unknown'];
      const err = await attempt(box._id);
      expect(err!.status).toBe(409);
      expect(err!.response).toMatchObject({ code: 'ownership-write-unconfirmed', operationId: expect.any(String), request: 'readopt' });
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'op', op: { kind, phase: 'resolving', attempt: 'none' } });
      expect(d.op.writes[0]).toMatchObject({ kind: 'vm-tags-merge', state: 'unknown' });
      expect(await successRows(armId(name))).toEqual([]);
      expect((await row(box._id))!.quarantinedAt).not.toBeNull();
      expect(b.azure.sends).toEqual({ claim: 1, remove: 0, disk: 0, ip: 0 });
      expect(await auditRows(b, A.orgId, { action: 'ownership-write-unconfirmed', vmAzureId: armId(name) })).toHaveLength(1);
      // before the quiet window nothing resolves it: a retry is told the same, with the same operation id, and sends nothing
      await expect(readopt(box._id)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed', operationId: d.op.id } });
      expect(b.azure.sends.claim).toBe(1);
    });

    it.each(KINDS)('%s — retry after "NOT LANDED": the app settles from a fresh read, writes ONCE more, and finishes the SAME operation', async (kind, drift) => {
      const name = fresh('u2-');
      const box = await drift(name);
      const tagsBefore = tagsOf(name);
      b.azure.queue.claim = ['unknown']; // the request never reached Azure: nothing is applied
      await expect(readopt(box._id)).rejects.toMatchObject({ status: 409 });
      expect(tagsOf(name)).toEqual(tagsBefore);
      const opId = (await claimDoc(b, armId(name)))!.op.id;
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      await readopt(box._id);
      expect(b.azure.sends.claim).toBe(2); // the first (unknown) and exactly one more
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'confirmed' });
      expect(d.receipts[0]).toMatchObject({ opId, kind });
      expect(await auditRows(b, A.orgId, { action: 'ownership-write-settled', vmAzureId: armId(name) })).toHaveLength(1);
      expect(await successRows(armId(name))).toHaveLength(1);
      expect((await row(box._id))!.quarantinedAt).toBeNull();
    });

    it.each(KINDS)('%s — retry after "LANDED": the settle reads the box as ours, NOTHING is sent again, the SAME operation finishes', async (kind, drift) => {
      const name = fresh('u3-');
      const box = await drift(name);
      b.azure.queue.claim = ['silent-landed']; // applied at Azure, but the answer never came back
      await expect(readopt(box._id)).rejects.toMatchObject({ status: 409 });
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      const opId = (await claimDoc(b, armId(name)))!.op.id;
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      await readopt(box._id);
      expect(b.azure.sends.claim).toBe(1);
      const d = (await claimDoc(b, armId(name)))!;
      expect(d).toMatchObject({ state: 'confirmed' });
      expect(d.receipts[0]).toMatchObject({ opId, kind });
      expect(await successRows(armId(name))).toHaveLength(1);
    });

    it.each(KINDS)('%s — retry after "UNREADABLE": a box that cannot be read after the window stays blocked (a failed read resolves nothing), and resolves once it can be read', async (_kind, drift) => {
      const name = fresh('u4-');
      const box = await drift(name);
      b.azure.queue.claim = ['unknown'];
      await expect(readopt(box._id)).rejects.toMatchObject({ status: 409 });
      await claims().updateOne({ _id: armId(name).toLowerCase() } as never, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - 31 * MIN) } });
      b.azure.revokedStatus = 403;
      await expect(readopt(box._id)).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
      expect((await claimDoc(b, armId(name)))!.op.writes[0].state).toBe('unknown');
      expect(await successRows(armId(name))).toEqual([]);
      expect((await row(box._id))!.quarantinedAt).not.toBeNull();
      b.azure.revokedStatus = null;
      await readopt(box._id);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect(await successRows(armId(name))).toHaveLength(1);
    });

    it('an ANSWERED refusal (403) is not an unknown one: the failed edge restores the prior shape, the answer comes back, and a corrected retry works', async () => {
      const name = fresh('u5-');
      const box = await driftA(name);
      b.azure.queue.claim = ['rejected'];
      await expect(readopt(box._id)).rejects.toMatchObject({ name: 'OwnershipWriteAnswerError', answer: { state: 'rejected', status: 403 } });
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect(await auditRows(b, A.orgId, { action: 're-adopt-refused', vmAzureId: armId(name) })).toHaveLength(1);
      expect((await row(box._id))!.quarantinedAt).not.toBeNull();
      await readopt(box._id);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('a THROTTLED answer (429) is retried with a NEW intent, three tries in all, and a later success completes the recovery', async () => {
      const name = fresh('u6-');
      const box = await driftB(name);
      b.azure.queue.claim = ['throttled', 'throttled'];
      await readopt(box._id);
      expect(b.azure.sends.claim).toBe(3);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC6b — the finalization is ONE write; the four quarantine outcomes; the episode survives a takeover', () => {
    const KINDS = [['recover-a', driftA], ['recover-b', driftB]] as const;

    it.each(KINDS)('%s: a failure of the audit row inside the finalization ABORTS the clear (the quarantine stays); the retry clears and writes the row exactly once', async (_k, drift) => {
      const name = fresh('f1-');
      const box = await drift(name);
      const real = MongoAuditRepo.prototype.append;
      const spy = jest.spyOn(MongoAuditRepo.prototype, 'append').mockImplementation(async function (this: MongoAuditRepo, ctx, entry, session) {
        if (session && entry.action === 're-adopt' && /:recorded$/.test(entry.providerEventId ?? '')) throw new Error('audit store down');
        return real.call(this, ctx, entry, session);
      });
      await expect(readopt(box._id)).rejects.toThrow('audit store down');
      spy.mockRestore();
      expect((await row(box._id))!.quarantinedAt).not.toBeNull(); // the clear ROLLED BACK with the failed row
      expect(await successRows(armId(name))).toEqual([]);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'op', op: { phase: 'children', attempt: 'none' } });
      await readopt(box._id);
      expect((await row(box._id))!.quarantinedAt).toBeNull();
      expect(await successRows(armId(name))).toHaveLength(1);
      expect(b.azure.sends.claim).toBe(1); // the tag write was not repeated by the retry
    });

    it('a crash after EACH phase (1..4), then a retry → finished, exactly one success row, exactly one tag write, the SAME operation id', async () => {
      for (const n of [1, 2, 3, 4]) {
        const name = fresh(`f2-${n}-`);
        b.azure.diskIds = [diskIdOf(name)]; b.azure.diskTagged.clear();
        const box = await (n % 2 ? driftA : driftB)(name);
        b.azure.sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
        await crashAfter(n, () => readopt(box._id));
        const crashed = (await claimDoc(b, armId(name)))!;
        expect(crashed.state).toBe('op');
        await expire(armId(name));
        await readopt(box._id);
        const done = (await claimDoc(b, armId(name)))!;
        expect(done).toMatchObject({ state: 'confirmed' });
        expect(done.receipts[0].opId).toBe(crashed.op.id);
        expect((await row(box._id))!.quarantinedAt).toBeNull();
        expect(await successRows(armId(name))).toHaveLength(1);
        expect(b.azure.sends.claim).toBe(1);
        expect(b.azure.sends.disk).toBe(1);
      }
    });

    it('outcome CLEARED on the episode recorded at acceptance (version 4 → 5)', async () => {
      const name = fresh('f3-');
      const box = await driftA(name);
      await quarantine(box._id, A, 4);
      await readopt(box._id);
      const r = (await row(box._id))!;
      expect(r.quarantinedAt).toBeNull();
      expect(r.quarantineVersion).toBe(5);
      expect((await successRows(armId(name)))[0].detail).toMatch(new RegExp(`back into management — the missing ${NAMES.owner} tag was written back \\(it had left`));
    });

    it('outcome NEWER QUARANTINE KEPT — the episode survives a takeover: the box left management again meanwhile; the clear (bound to the old episode) matches nothing', async () => {
      const name = fresh('f4-');
      const box = await driftA(name);
      await crashAfter(4, () => readopt(box._id)); // everything but the finalization is done
      expect((await claimDoc(b, armId(name)))!.op.target).toEqual({ mirrorId: box._id, quarantineEpisode: 1 });
      await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 3 } } as never);
      await expire(armId(name));
      await readopt(box._id);
      const r = (await row(box._id))!;
      expect(r.quarantinedAt).not.toBeNull();
      expect(r.quarantineVersion).toBe(3);
      expect((await successRows(armId(name)))[0].detail).toMatch(/left management again/);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('outcome ALREADY CLEAR — the worker saw the box return first; the OPERATION (not the marker) is why the request resumes', async () => {
      const name = fresh('f5-');
      const box = await driftB(name);
      await crashAfter(4, () => readopt(box._id));
      await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: null, quarantineReason: null, quarantineVersion: 2 } } as never);
      await expire(armId(name));
      await readopt(box._id);
      expect((await successRows(armId(name)))[0].detail).toMatch(/worker had already seen it return/);
    });

    it('outcome ROW MISSING — the box record was deleted meanwhile; the operation still ends, nothing else changes', async () => {
      const name = fresh('f6-');
      const box = await driftA(name);
      await crashAfter(4, () => readopt(box._id));
      await b.store.for(A.orgId).collection('vms').deleteOne({ _id: box._id } as never);
      await expire(armId(name));
      await readopt(box._id);
      expect((await successRows(armId(name).toLowerCase()))[0].detail).toMatch(/box record is gone/);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('row missing on an ON-DEMAND recovery: the successor still compares the kind PINNED at acceptance (target.mirroredPriority), not a default', async () => {
      const name = fresh('f7-');
      const box = await driftB(name);
      await crashAfter(1, () => readopt(box._id)); // accepted + resolved as recover-b; the tag write has NOT happened
      expect((await claimDoc(b, armId(name)))!.op.target).toMatchObject({ mirrorId: box._id, mirroredPriority: 'ondemand' });
      await b.store.for(A.orgId).collection('vms').deleteOne({ _id: box._id } as never);
      await expire(armId(name));
      await readopt(box._id);
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
    });

    it('a successor does not follow a replacement the worker mirrored meanwhile: the instance id comes from the registry document, so the second check refuses it', async () => {
      const name = fresh('f8-');
      const box = await driftA(name);
      await crashAfter(1, () => readopt(box._id)); // pinned at acceptance: inst-<name>
      b.azure.vm(name).instanceId = 'a-new-machine'; //          the machine was replaced at the address…
      await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { vmId: 'a-new-machine' } } as never); // …and the worker mirrored the new one
      await expire(armId(name));
      const err = await attempt(box._id);
      expect(err!.response).toMatchObject({ code: 'readopt-refused', reason: 'machine-replaced' });
      expect(b.azure.sends.claim).toBe(0);
      expect(tagsOf(name)).toEqual({ managedBy: OURS });
    });

    it('a child refused by another owner is "NOT on ‹child›" in the success row and does not fail the recovery', async () => {
      const name = fresh('f9-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await driftA(name);
      b.azure.queue.disk = ['rejected'];
      await readopt(box._id);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect((await successRows(armId(name)))[0].detail).toMatch(/NOT on disks/);
      expect((await row(box._id))!.quarantinedAt).toBeNull();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('AC7 — interleavings (deterministic: every race is a gate the test holds and releases)', () => {
    it('two same-organization re-adopts: the second gets 409 with the FIRST operation\'s id; so do an adopt, a release and a repair request while it runs', async () => {
      const name = fresh('i1-');
      const box = await driftA(name);
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const first = readopt(box._id);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'resolving', 'the first re-adopt to reach its tag write');
      const doc = (await claimDoc(b, armId(name)))!;
      expect(doc.op).toMatchObject({ kind: 'recover-a', request: 'readopt' });
      for (const second of [
        () => readopt(box._id),
        () => gov().adopt(A.ctx, A.accountId, armId(name), 'user:x'), //  an adopt request (the repair route)
        () => vmops().release(A.ctx, box._id),
      ]) {
        const err = await second().then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
        expect(err.status).toBe(409);
        expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', operationId: doc.op.id, request: 'readopt' });
      }
      hold.open();
      await first;
      expect(b.azure.sends.claim).toBe(1);
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect(await successRows(armId(name))).toHaveLength(1);
    });

    it('a repair / release / adopt request during the CHILD writes of a recovery is refused too (409): the children run under the operation', async () => {
      const name = fresh('i2-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await driftB(name);
      const hold = gate();
      b.azure.beforeDisk = () => hold.p;
      const first = readopt(box._id);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'children', 'the recovery to reach its children');
      const opId = (await claimDoc(b, armId(name)))!.op.id;
      for (const second of [() => gov().adopt(A.ctx, A.accountId, armId(name), 'user:x'), () => vmops().release(A.ctx, box._id), () => readopt(box._id)]) {
        const err = await second().then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
        expect(err.status).toBe(409);
        expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', operationId: opId });
      }
      hold.open();
      await first;
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce }); // the release never ran
    });

    it('a competing organization\'s adoption loses at the registry document, before Azure is touched; the recovery finishes', async () => {
      const name = fresh('i3-');
      const box = await driftB(name);
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const first = readopt(box._id);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'resolving', 'the recovery to reach its tag write');
      await expect(gov().adopt(B.ctx, B.accountId, armId(name), 'user:x')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another organization/) });
      await expect(readopt(box._id, B)).rejects.toMatchObject({ status: 404 }); // B has no such box row at all
      hold.open();
      await first;
      expect(b.azure.sends.claim).toBe(1);
      expect(await claimDoc(b, armId(name))).toMatchObject({ orgId: A.orgId, state: 'confirmed' });
    });

    it('a stale takeover while the first attempt is still ALIVE: the first attempt\'s write is refused by its lost fence (nothing sent), the successor finishes with exactly one success row', async () => {
      const name = fresh('i4-');
      const box = await driftA(name);
      const entered = gate();
      const hold = gate();
      b.azure.beforeIntent = () => { entered.open(); return hold.p; }; // hold attempt 1 before its intent, after the fresh read
      const first = attempt(box._id);
      try {
        await entered.p; // a phase observation alone does not prove that the write reached this gate
        expect(b.azure.sends.claim).toBe(0);
        await expire(armId(name)); // its lease goes stale
        b.azure.beforeIntent = null;
        await readopt(box._id); // attempt 2 takes over and finishes
        expect(b.azure.sends.claim).toBe(1);
      } finally {
        hold.open(); // attempt 1 wakes and tries to record its intent, including when an assertion fails
        await first;
      }
      const err = await first;
      expect(err!.status).toBe(409);
      expect(b.azure.sends.claim).toBe(1); // attempt 1 never sent
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect(await successRows(armId(name))).toHaveLength(1);
    });

    it('a stalled attempt PAST its issue deadline never sends: the write is recorded `unsent`, and a retry finishes the SAME operation', async () => {
      const name = fresh('i5-');
      const box = await driftB(name);
      let skew = 0;
      ops().clocks = { wallNow: () => Date.now() + skew, monoNow: () => performance.now() + skew };
      b.azure.afterIntent = async () => { skew += 20_000; }; // 20 s between the intent and the send (deadline: 10 s)
      const err = await attempt(box._id);
      expect(err!.status).toBe(409);
      expect(err!.response).toMatchObject({ code: 'ownership-op-in-progress', message: expect.stringMatching(/not sent in time/) });
      expect(b.azure.sends.claim).toBe(0);
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op.writes[0]).toMatchObject({ kind: 'vm-tags-merge', state: 'unsent' });
      expect(d).toMatchObject({ state: 'op', op: { kind: 'recover-b', phase: 'resolving', attempt: 'none' } });
      expect(tagsOf(name)).toEqual({}); // nothing reached Azure
      b.azure.afterIntent = null; skew = 0;
      await readopt(box._id);
      const done = (await claimDoc(b, armId(name)))!;
      expect(done.receipts[0].opId).toBe(d.op.id);
      expect(b.azure.sends.claim).toBe(1);
      expect(await successRows(armId(name))).toHaveLength(1);
    });

    it('a worker observation DURING the operation changes nothing: another organization\'s worker cannot create a mirror row for the machine, this organization\'s worker is refused, and the clear stays version-bound', async () => {
      const name = fresh('i6-');
      const box = await driftA(name);
      const hold = gate();
      b.azure.beforeClaim = () => hold.p;
      const running = readopt(box._id);
      await waitFor(async () => (await claimDoc(b, armId(name)))?.op?.phase === 'resolving', 'the recovery to be running');
      const id = armId(name);
      const writes: string[] = [];
      const azure = azureRefFromId(id)!;
      // another organization's worker finds the machine in the shared subscription and tries to mirror it
      const otherView = await repo().get(id);
      const other = await repo().fenceObservation({ orgId: B.orgId, accountId: B.accountId, azure, observed: otherView, readAt: new Date() }, async () => { writes.push('B-mirror'); });
      expect(other).not.toBe('written');
      // this organization's own worker: the document is `op`, so its observation is refused as well
      const own = await repo().fenceObservation({ orgId: A.orgId, accountId: A.accountId, azure, observed: otherView, readAt: new Date() }, async () => { writes.push('A-mirror'); });
      expect(own).toBe('refused');
      expect(writes).toEqual([]); // the protected write never ran
      expect(await b.store.for(B.orgId).collection('vms').countDocuments({ azureId: id } as never)).toBe(0);
      expect((await row(box._id))!.quarantinedAt).not.toBeNull(); // the worker did not clear it
      hold.open();
      await running;
      expect(await claimDoc(b, id)).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect((await row(box._id))!.quarantinedAt).toBeNull();
    });

    it('a write that LANDED, whose attempt died before confirming, resumes at `verified` from the ledger — never sent again, one success row', async () => {
      const name = fresh('i7-');
      const box = await driftA(name);
      b.azure.queue.claim = ['landed-crash'];
      const settle = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
      await expect(readopt(box._id)).rejects.toBeInstanceOf(CrashError);
      settle.mockRestore();
      const d = (await claimDoc(b, armId(name)))!;
      expect(d.op.writes[0].state).toBe('landed'); // answered, not yet verified
      expect(d.op.phase).toBe('resolving');
      await expire(armId(name));
      await readopt(box._id);
      expect(b.azure.sends.claim).toBe(1);
      expect((await claimDoc(b, armId(name)))!.op).toBeUndefined();
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed' });
      expect((await claimDoc(b, armId(name)))!.receipts[0].opId).toBe(d.op.id);
      expect(await successRows(armId(name))).toHaveLength(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('abandon (§13.6.7) settles a recovery to what Azure shows — the sibling consumer of `op.kind`', () => {
    it.each([['recover-a', driftA], ['recover-b', driftB]] as const)('%s: abandoned BEFORE the tag write → the prior shape is back, Azure and the quarantine untouched', async (_k, drift) => {
      const name = fresh('d1-');
      const box = await drift(name);
      const tagsBefore = tagsOf(name);
      await crashAfter(1, () => readopt(box._id)); // accepted and resolved; the tag write has not happened
      await expire(armId(name));
      const res = await b.app.get(OwnershipAdminService).abandon(A.ctx, armId(name), `user:${A.username}`);
      expect(res.settledTo).toBe('prior-shape');
      expect(await claimDoc(b, armId(name))).toBeNull();
      expect(tagsOf(name)).toEqual(tagsBefore);
      expect((await row(box._id))!.quarantinedAt).not.toBeNull();
      expect(b.azure.sends.claim).toBe(0);
    });

    it.each([['recover-a', driftA], ['recover-b', driftB]] as const)('%s: abandoned AFTER the tag write landed → Azure shows the box as ours, so the document is `confirmed` (the children are named, not guessed)', async (_k, drift) => {
      const name = fresh('d2-');
      b.azure.diskIds = [diskIdOf(name)];
      const box = await drift(name);
      await crashAfter(3, () => readopt(box._id)); // the write is verified; the children are not done
      await expire(armId(name));
      const res = await b.app.get(OwnershipAdminService).abandon(A.ctx, armId(name), `user:${A.username}`);
      expect(res.settledTo).toBe('confirmed');
      expect(await claimDoc(b, armId(name))).toMatchObject({ state: 'confirmed', orgId: A.orgId });
      expect(tagsOf(name)).toEqual({ managedBy: OURS, [NAMES.owner]: A.nonce });
    });
  });
});
