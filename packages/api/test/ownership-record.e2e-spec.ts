import { localTestMongoPort } from './mongo-guard';
/**
 * Ownership protocol, build step 1 (design/MULTI-TENANT-DESIGN.md §13): the registry record, the transactional fence and
 * the repository, against a REAL Mongo replica set. Covers AC2's "operation lost" and renewal rows, AC3's "no terminal
 * with an unresolved entry", AC9's legacy normalisation and the registry indexes of AC13.
 */
import { MongoService, VM_CLAIMS_INDEX_NAMES } from '../src/mongo/mongo.service';
import { OwnershipRepo, type StartInput } from '../src/org/ownership/ownership.repo';
import { OperationLostError, UnresolvedWriteError, type FenceKey } from '../src/org/ownership/ownership-fence';
import { OP_MAX_AGE_MS, LEASE_STALE_MS, azureRefFromId, normalizeClaim, type ClaimView, type LedgerWrite } from '../src/org/ownership/ownership-record';

function safeDatabase(): boolean {
  try {
    const u = new URL(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || u.protocol !== 'mongodb:' || u.username || u.password ||
        !['localhost', '127.0.0.1'].includes(u.hostname)) return false;
    return (u.port === localTestMongoPort() && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(process.env.MONGO_DB ?? '')) ||
      (process.env.CI === 'true' && u.port === '27017' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? ''));
  } catch { return false; }
}

const ORG = 'oOwnA';
const OTHER = 'oOwnB';
let seq = 0;
const newId = () => `/subscriptions/11111111-2222-3333-4444-555555555555/resourcegroups/rg-own/providers/microsoft.compute/virtualmachines/box-${++seq}-${Date.now()}`;
const mins = (n: number) => n * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe('ownership registry record, fence and repository (real Mongo)', () => {
  let mongo: MongoService;
  let repo: OwnershipRepo;
  const claims = () => mongo.tenantDbForOrgStore().collection('vm_claims');
  const probe = () => mongo.tenantDbForOrgStore().collection('ownership_fence_probe');
  const raw = (id: string) => claims().findOne({ _id: id as never });

  const startInput = (id: string, over: Partial<StartInput> = {}): StartInput => ({
    orgId: ORG, accountId: 'acc-1', azure: azureRefFromId(id)!, request: 'adopt',
    opId: `op-${Math.random().toString(36).slice(2)}`, attempt: `att-${Math.random().toString(36).slice(2)}`, actor: 'user-1', ...over,
  });
  const begin = async (id: string, over: Partial<StartInput> = {}) => {
    const r = await repo.begin(startInput(id, over));
    if (r.action !== 'started') throw new Error(`expected started, got ${r.action}`);
    return r.doc;
  };
  const keyOf = (d: ClaimView): FenceKey => ({ id: d._id, orgId: d.orgId, opId: d.op!.id, attempt: d.op!.attempt, step: d.op!.step });
  const unknownWrite = (issueBy: Date, state: LedgerWrite['state'] = 'unknown'): LedgerWrite =>
    ({ seq: 0, kind: 'vm-tags-merge', resourceId: 'r', intent: { managedBy: 'x' }, state, issueBy });
  const addWrite = (d: ClaimView, w: LedgerWrite) => repo.fencedStep(keyOf(d), { kind: 'step', update: { $push: { 'op.writes': w } } });

  beforeAll(async () => {
    if (!safeDatabase()) throw new Error('ownership e2e requires the isolated local test or explicit CI worker database');
    mongo = new MongoService();
    await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('ownership e2e requires a real Mongo replica set');
    repo = new OwnershipRepo(mongo);
    await claims().deleteMany({});
    await probe().deleteMany({});
  }, 60_000);
  beforeEach(async () => { await claims().deleteMany({}); await probe().deleteMany({}); });
  afterAll(async () => {
    if (mongo?.isConnected()) { await claims().deleteMany({}); await probe().deleteMany({}); }
    await mongo?.onApplicationShutdown();
  });

  describe('registry indexes (AC13)', () => {
    it('reconcileRegistryIndexes created both ownership indexes, orgId first', async () => {
      const idx = await claims().indexes();
      const byName = new Map(idx.map((i) => [i.name, i.key]));
      expect(byName.get(VM_CLAIMS_INDEX_NAMES.opTargetMirror)).toEqual({ orgId: 1, 'op.target.mirrorId': 1 });
      expect(byName.get(VM_CLAIMS_INDEX_NAMES.receiptsMirror)).toEqual({ orgId: 1, 'receipts.mirrorId': 1 });
    });
    it('a second reconcile is a no-op (idempotent)', async () => {
      await mongo.reconcileRegistryIndexes();
      expect((await claims().indexes()).filter((i) => i.name === VM_CLAIMS_INDEX_NAMES.opTargetMirror)).toHaveLength(1);
    });
  });

  describe('acceptance and acquisition', () => {
    it('absent → started: an op document at gen 1, step 0, server-time lease of 30 minutes, legacy fields defined', async () => {
      const id = newId();
      const before = Date.now();
      const doc = await begin(id, { target: { mirrorId: 'm-1' }, admissionId: 'adm-1' });
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ _id: id, orgId: ORG, accountId: 'acc-1', gen: 1, state: 'op', receipts: [] });
      expect(stored.nonce).toBe(doc.op!.attempt);
      expect(stored.claimedAt).toBeInstanceOf(Date);
      expect(stored.op).toMatchObject({ request: 'adopt', step: 0, phase: 'accepted', writes: [], actor: 'user-1', target: { mirrorId: 'm-1' }, admissionId: 'adm-1', prior: { state: 'absent' } });
      expect(stored.op!.maxAgeAt.getTime() - stored.op!.startedAt.getTime()).toBe(OP_MAX_AGE_MS);
      expect(Math.abs(stored.op!.startedAt.getTime() - before)).toBeLessThan(10_000);
      expect(stored.op!.renewedAt).toEqual(stored.op!.startedAt);
      expect('releasedAt' in stored).toBe(false);
    });
    it('a second request of the same organization gets "in progress" with the operation id (AC2)', async () => {
      const id = newId();
      const first = await begin(id);
      const second = await repo.begin(startInput(id, { request: 'release' }));
      expect(second).toEqual({ action: 'in-progress', operationId: first.op!.id, request: 'adopt' });
    });
    it('another organization is refused and the document is untouched', async () => {
      const id = newId();
      const first = await begin(id);
      const before = await raw(id);
      expect(await repo.begin(startInput(id, { orgId: OTHER }))).toEqual({ action: 'refused-other-org' });
      expect(await raw(id)).toEqual(before);
      expect(first.orgId).toBe(ORG);
    });
    it('two organizations racing for an absent VM: exactly one starts, the other is refused (AC2)', async () => {
      for (let n = 0; n < 8; n++) {
        const id = newId();
        const [a, b] = await Promise.all([repo.begin(startInput(id)), repo.begin(startInput(id, { orgId: OTHER, accountId: 'acc-9' }))]);
        expect([a.action, b.action].sort()).toEqual(['refused-other-org', 'started']);
        const stored = (await raw(id))!;
        expect(stored.gen).toBe(1);
      }
    });
    it('two same-organization requests racing from CONFIRMED: one starts, the other sees in-progress with the winner\'s operation id', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.terminal(keyOf(d), 'confirmed', 'adopted');
      for (let n = 0; n < 4; n++) {
        const [a, b] = await Promise.all([repo.begin(startInput(id)), repo.begin(startInput(id, { request: 'release' }))]);
        const actions = [a.action, b.action].sort();
        expect(actions).toEqual(['in-progress', 'started']);
        const winner = (a.action === 'started' ? a : b) as { doc: ClaimView };
        const loser = (a.action === 'in-progress' ? a : b) as { operationId: string };
        expect(loser.operationId).toBe(winner.doc.op!.id);
        await repo.terminal(keyOf(winner.doc), 'confirmed', 'x');
      }
    });
    it('a $-prefixed caller value is stored literally, never evaluated as a pipeline expression', async () => {
      const id = newId();
      await begin(id, { actor: '$op.id', opId: 'op-lit', target: { mirrorId: '$gen' }, admissionId: '$$NOW' });
      const stored = (await raw(id))!;
      expect(stored.op).toMatchObject({ actor: '$op.id', id: 'op-lit', target: { mirrorId: '$gen' }, admissionId: '$$NOW' });
    });
    it.each([
      ['released by ANOTHER organization', { state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: new Date('2026-01-01') }],
      ['unclaimed (an observation fence)', { state: 'unclaimed', orgId: OTHER, lastObservedAt: new Date('2026-02-02') }],
    ])('acquirable exactly as absent: %s — prior recorded, tombstone fields removed, foreign receipts not inherited', async (_n, fields) => {
      const id = newId();
      await claims().insertOne({ _id: id as never, gen: 4, nonce: 'none', claimedAt: new Date('2026-01-01'), azure: azureRefFromId(id)!, receipts: [{ opId: 'old', request: 'release', outcome: 'released', finishedAt: new Date('2026-01-01') }], ...fields } as never);
      const doc = await begin(id);
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ orgId: ORG, accountId: 'acc-1', state: 'op', gen: 5 });
      expect('releasedAt' in stored).toBe(false);
      expect('lastObservedAt' in stored).toBe(false);
      expect(stored.receipts).toEqual([]);
      expect(doc.op!.prior).toMatchObject({ state: fields.state, orgId: OTHER });
    });
    it('legacy CONFIRMED (no gen) of the same organization starts an operation and gains a generation', async () => {
      const id = newId();
      await claims().insertOne({ _id: id as never, orgId: ORG, accountId: 'acc-1', state: 'confirmed', nonce: '1700-legacy', claimedAt: new Date('2026-01-01'), updatedAt: new Date() } as never);
      const doc = await begin(id);
      expect(doc.gen).toBe(1);
      expect(doc.op!.prior).toMatchObject({ state: 'confirmed', nonce: '1700-legacy' });
    });
  });

  describe('legacy documents normalise (AC9)', () => {
    const legacy = (id: string, state: string, claimedAt: Date, org = ORG) =>
      claims().insertOne({ _id: id as never, orgId: org, accountId: 'acc-1', state, nonce: 'n-leg', claimedAt } as never);

    it('pending / adopting read as an unfinished adopt with an unknown write; a fresh one is a live lease', async () => {
      const id = newId();
      await legacy(id, 'pending', ago(10_000));
      const v = (await repo.get(id))!;
      expect(v).toMatchObject({ legacy: true, state: 'op' });
      expect(v.op!.writes[0].state).toBe('unknown');
      expect(await repo.accept({ azureId: id, request: 'adopt', orgId: ORG })).toMatchObject({ action: 'in-progress' });
    });
    it('an old pending claim answers "tags not yet confirmed" with the end of the quiet window — to every request kind', async () => {
      const id = newId();
      const at = ago(mins(20));
      await legacy(id, 'adopting', at);
      for (const request of ['adopt', 'release', 'readopt'] as const) {
        const a = await repo.accept({ azureId: id, request, orgId: ORG });
        expect(a).toMatchObject({ action: 'unresolved-write' });
        expect((a as { resolvableAt: Date }).resolvableAt.getTime()).toBe(at.getTime() + mins(30));
      }
      expect(await raw(id)).toMatchObject({ state: 'adopting' }); // normalised as a VIEW only, nothing written back
    });
    it('another organization is refused on a legacy document', async () => {
      const id = newId();
      await legacy(id, 'pending', ago(mins(60)));
      expect(await repo.accept({ azureId: id, request: 'adopt', orgId: OTHER })).toEqual({ action: 'refused-other-org' });
    });
    it('a malformed stored document fails closed instead of being guessed at', async () => {
      const id = newId();
      await claims().insertOne({ _id: id as never, orgId: ORG, state: 'frozen', nonce: 'n', claimedAt: new Date() } as never);
      await expect(repo.get(id)).rejects.toThrow(/malformed/);
      await expect(repo.begin(startInput(id))).rejects.toThrow(/malformed/);
    });
    it('a confirmed document written by the new code carries every legacy field, so a rolled-back binary reads it (AC9)', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.terminal(keyOf(d), 'confirmed', 'adopted');
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ orgId: ORG, accountId: 'acc-1', state: 'confirmed', nonce: 'none' });
      expect(stored.claimedAt).toBeInstanceOf(Date);
      expect('op' in stored).toBe(false);
      expect(normalizeClaim(stored)).toMatchObject({ state: 'confirmed', legacy: false });
    });
  });

  describe('fenced steps (AC2 "operation lost")', () => {
    it('a step bumps op.step and commits the protected write in the same transaction', async () => {
      const id = newId();
      const d = await begin(id);
      const out = await repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } }, async (session) => {
        await probe().insertOne({ _id: 'p1' as never, at: id }, { session });
        return 'done';
      });
      expect(out).toEqual({ result: 'done', step: 1 });
      expect((await raw(id))!.op).toMatchObject({ phase: 'resolving', step: 1 });
      expect(await probe().countDocuments({ _id: 'p1' as never })).toBe(1);
    });
    it('two concurrent steps at one step number: exactly one commits, the other reports OperationLostError and leaves NO protected write', async () => {
      for (let n = 0; n < 10; n++) {
        const id = newId();
        const d = await begin(id);
        const mk = (tag: string) => repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'resolving', 'op.writerTag': tag } } }, async (session) => {
          await probe().insertOne({ _id: `${id}:${tag}` as never, tag }, { session });
        });
        const settled = await Promise.allSettled([mk('a'), mk('b')]);
        const ok = settled.filter((s) => s.status === 'fulfilled');
        const bad = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
        expect(ok).toHaveLength(1);
        expect(bad).toHaveLength(1);
        expect(bad[0].reason).toBeInstanceOf(OperationLostError);
        const winner = (await raw(id))!.op!.writerTag as string;
        expect(await probe().find({ _id: { $regex: `^${id.replace(/[/.]/g, '\\$&')}:` } as never }).toArray().then((r) => r.map((x) => x.tag))).toEqual([winner]);
        expect((await raw(id))!.op!.step).toBe(1);
      }
    });
    it('an attempt that was taken over can no longer step (the old attempt id no longer matches)', async () => {
      const id = newId();
      const d = await begin(id);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.attempt': 'someone-else' } });
      await expect(repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } })).rejects.toBeInstanceOf(OperationLostError);
    });
    it('a protected write that throws rolls the registry write back too', async () => {
      const id = newId();
      const d = await begin(id);
      await expect(repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } }, async () => { throw new Error('audit append failed'); })).rejects.toThrow('audit append failed');
      expect((await raw(id))!.op).toMatchObject({ phase: 'accepted', step: 0 });
    });
    it('a step cannot be replayed with the counter it already used', async () => {
      const id = newId();
      const d = await begin(id);
      const key = keyOf(d);
      await repo.fencedStep(key, { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } });
      await expect(repo.fencedStep(key, { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } })).rejects.toBeInstanceOf(OperationLostError);
    });
    it('a pipeline step records server time ($$NOW) inside the same fenced write', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.fencedStep(keyOf(d), { kind: 'step', update: [{ $set: { 'op.phase': 'resolving', 'op.seenAt': '$$NOW' } }] });
      expect((await raw(id))!.op!.seenAt).toBeInstanceOf(Date);
    });
  });

  describe('lease renewal (AC2 renewal row, AC3 maxAgeAt)', () => {
    it('a renewal tick BETWEEN two steps does not lose the step', async () => {
      const id = newId();
      const d = await begin(id);
      const k0 = keyOf(d);
      const s1 = await repo.fencedStep(k0, { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } });
      await claims().updateOne({ _id: id as never }, { $set: { 'op.renewedAt': ago(mins(2)) } });
      expect(await repo.renew({ id, orgId: ORG, opId: k0.opId, attempt: k0.attempt })).toBe(true);
      const s2 = await repo.fencedStep({ ...k0, step: s1.step }, { kind: 'step', update: { $set: { 'op.phase': 'admitted' } } });
      expect(s2.step).toBe(2);
      const op = (await raw(id))!.op!;
      expect(op).toMatchObject({ step: 2, phase: 'admitted' });
      expect(Date.now() - op.renewedAt.getTime()).toBeLessThan(10_000);
    });
    it('a renewal tick DURING a held step neither fails nor changes the step counter', async () => {
      const id = newId();
      const d = await begin(id);
      const k0 = keyOf(d);
      let release!: () => void; const held = new Promise<void>((r) => { release = r; });
      let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
      const step = repo.fencedStep(k0, { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } }, async () => { entered(); await held; });
      await inside;
      const renewal = repo.renew({ id, orgId: ORG, opId: k0.opId, attempt: k0.attempt });
      await new Promise((r) => setTimeout(r, 300)); // the renewal write queues behind the open transaction on this document
      release();
      const [stepOut, renewed] = await Promise.all([step, renewal]);
      expect(stepOut.step).toBe(1);
      expect(renewed).toBe(true);
      expect((await raw(id))!.op).toMatchObject({ step: 1, phase: 'resolving' });
    });
    it('renewal matches nothing after maxAgeAt, for a foreign attempt, and for another organization', async () => {
      const id = newId();
      const d = await begin(id);
      const lease = { id, orgId: ORG, opId: d.op!.id, attempt: d.op!.attempt };
      expect(await repo.renew({ ...lease, attempt: 'other' })).toBe(false);
      expect(await repo.renew({ ...lease, orgId: OTHER })).toBe(false);
      expect(await repo.renew({ ...lease, opId: 'other-op' })).toBe(false);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.maxAgeAt': ago(1_000), 'op.renewedAt': ago(mins(1)) } });
      const before = (await raw(id))!.op!.renewedAt;
      expect(await repo.renew(lease)).toBe(false);
      expect((await raw(id))!.op!.renewedAt).toEqual(before);
    });
    it('renewal never writes op.step', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'resolving' } } });
      await repo.renew({ id, orgId: ORG, opId: d.op!.id, attempt: d.op!.attempt });
      expect((await raw(id))!.op!.step).toBe(1);
    });
  });

  describe('takeover (§13.6.6)', () => {
    it('a stale lease is taken over: new attempt, same operation, gen + 1, fresh 30-minute clock, step kept', async () => {
      const id = newId();
      const d = await begin(id, { request: 'adopt' });
      await repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'verified' } } });
      await claims().updateOne({ _id: id as never }, { $set: { 'op.renewedAt': ago(LEASE_STALE_MS + 5_000) } });
      const r = await repo.begin(startInput(id, { request: 'adopt', attempt: 'att-new' }));
      expect(r.action).toBe('taken-over');
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ gen: 2, nonce: 'att-new' });
      expect(stored.op).toMatchObject({ id: d.op!.id, attempt: 'att-new', step: 1, phase: 'verified', request: 'adopt' });
      expect(stored.op!.maxAgeAt.getTime() - stored.op!.startedAt.getTime()).toBe(OP_MAX_AGE_MS);
      expect(Date.now() - stored.op!.renewedAt.getTime()).toBeLessThan(10_000);
    });
    it('an ENDED attempt (attempt "none") needs no staleness wait', async () => {
      const id = newId();
      const d = await begin(id);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.attempt': 'none' } });
      expect((await repo.begin(startInput(id, { attempt: 'att-2' }))).action).toBe('taken-over');
      expect(d.op!.attempt).not.toBe('att-2');
    });
    it('past maxAgeAt the operation is takeover-able even though its lease was renewed a moment ago', async () => {
      const id = newId();
      await begin(id);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.maxAgeAt': ago(1_000) } });
      expect((await repo.begin(startInput(id, { attempt: 'att-2' }))).action).toBe('taken-over');
    });
    it('a live lease is "in progress", and a takeover of it is refused BY THE SERVER even when the prediction says otherwise', async () => {
      const id = newId();
      const d = await begin(id);
      expect((await repo.begin(startInput(id))).action).toBe('in-progress');
      const forged = { action: 'takeover' as const, observed: (await repo.get(id)) as ClaimView & { op: NonNullable<ClaimView['op']> } };
      expect(await repo.takeover({ orgId: ORG, accountId: 'acc-1', attempt: 'att-evil' }, forged)).toBeNull();
      expect((await raw(id))!.op!.attempt).toBe(d.op!.attempt);
    });
    it('a takeover decided from a snapshot loses when the old attempt renewed in between (renewedAt is part of the compare-and-set)', async () => {
      const id = newId();
      await begin(id);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.renewedAt': ago(LEASE_STALE_MS + 5_000) } });
      const snap = await repo.get(id);
      const accepted = { action: 'takeover' as const, observed: snap as ClaimView & { op: NonNullable<ClaimView['op']> } };
      const stillThere = (await raw(id))!.op!;
      await repo.renew({ id, orgId: ORG, opId: stillThere.id, attempt: stillThere.attempt }); // the old attempt wakes up
      expect(await repo.takeover({ orgId: ORG, accountId: 'acc-1', attempt: 'att-new' }, accepted)).toBeNull();
    });
    it('an unresolved write blocks takeover until resolved, and the server filter agrees even when the prediction was forged', async () => {
      const id = newId();
      const d = await begin(id);
      await addWrite(d, unknownWrite(ago(mins(2))));
      await claims().updateOne({ _id: id as never }, { $set: { 'op.attempt': 'none' } });
      const a = await repo.begin(startInput(id));
      expect(a).toMatchObject({ action: 'unresolved-write' });
      const snap = (await repo.get(id))!;
      const forged = { action: 'takeover' as const, observed: { ...snap, op: { ...snap.op!, writes: [] } } };
      expect(await repo.takeover({ orgId: ORG, accountId: 'acc-1', attempt: 'att-evil' }, forged)).toBeNull();
      await claims().updateOne({ _id: id as never }, { $set: { 'op.writes.0.state': 'verified' } });
      expect((await repo.begin(startInput(id, { attempt: 'att-ok' }))).action).toBe('taken-over');
    });
    it('another organization cannot take over, and a different request kind is told to finish the unfinished one first', async () => {
      const id = newId();
      const d = await begin(id, { request: 'adopt' });
      await claims().updateOne({ _id: id as never }, { $set: { 'op.attempt': 'none' } });
      expect(await repo.begin(startInput(id, { orgId: OTHER, attempt: 'att-b' }))).toEqual({ action: 'refused-other-org' });
      expect(await repo.begin(startInput(id, { request: 'release' }))).toEqual({ action: 'other-kind', operationId: d.op!.id, heldRequest: 'adopt' });
    });
  });

  describe('terminal (AC3 "no terminal with an unresolved entry")', () => {
    it.each(['issuing', 'accepted', 'unknown'] as const)('refused while a ledger entry is %s — nothing changes; accepted once it is resolved', async (state) => {
      const id = newId();
      const d = await begin(id);
      const s = await addWrite(d, unknownWrite(ago(mins(1)), state));
      const key = { ...keyOf(d), step: s.step };
      await expect(repo.terminal(key, 'confirmed', 'adopted', async (session) => { await probe().insertOne({ _id: 'must-not-exist' as never }, { session }); })).rejects.toBeInstanceOf(UnresolvedWriteError);
      expect(await raw(id)).toMatchObject({ state: 'op', gen: 1 });
      expect(await probe().countDocuments({})).toBe(0);
      await claims().updateOne({ _id: id as never }, { $set: { 'op.writes.0.state': 'verified' } });
      await repo.terminal(key, 'confirmed', 'adopted');
      expect(await raw(id)).toMatchObject({ state: 'confirmed', gen: 2 });
    });
    it('a ledger of only resolved entries (landed, rejected, unsent, verified, abandoned) does not block', async () => {
      const id = newId();
      const d = await begin(id);
      let step = 0;
      for (const [i, s] of (['landed', 'rejected', 'unsent', 'verified', 'unknown-abandoned'] as const).entries()) {
        step = (await addWrite({ ...d, op: { ...d.op!, step } } as ClaimView, { ...unknownWrite(ago(mins(1)), s), seq: i })).step;
      }
      await repo.terminal({ ...keyOf(d), step }, 'confirmed', 'adopted');
      expect(await raw(id)).toMatchObject({ state: 'confirmed' });
    });
    it('confirmed: gen + 1, op removed, nonce "none", a receipt describing the operation; kind and mirrorId only when the operation had them', async () => {
      const id = newId();
      const d = await begin(id, { target: { mirrorId: 'm-9' } });
      const s = await repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.kind': 'repair' } } });
      await repo.terminal({ ...keyOf(d), step: s.step }, 'confirmed', 'repaired');
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ state: 'confirmed', gen: 2, nonce: 'none' });
      expect('op' in stored).toBe(false);
      expect(stored.receipts).toHaveLength(1);
      expect(stored.receipts[0]).toMatchObject({ opId: d.op!.id, request: 'adopt', kind: 'repair', outcome: 'repaired', mirrorId: 'm-9' });
      expect(stored.receipts[0].finishedAt).toBeInstanceOf(Date);
    });
    it('a receipt of an operation with no kind and no mirror id carries neither key (not null)', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.terminal(keyOf(d), 'confirmed', 'adopted');
      const receipt = (await raw(id))!.receipts[0];
      expect('kind' in receipt).toBe(false);
      expect('mirrorId' in receipt).toBe(false);
    });
    it('released: a tombstone with releasedAt, same owner, gen + 1, and the protected write committed with it', async () => {
      const id = newId();
      const d = await begin(id, { request: 'release' });
      await repo.terminal(keyOf(d), 'released', 'released', async (session) => { await probe().insertOne({ _id: 'audit-1' as never }, { session }); });
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ state: 'released', orgId: ORG, accountId: 'acc-1', gen: 2, nonce: 'none' });
      expect(stored.releasedAt).toBeInstanceOf(Date);
      expect('op' in stored).toBe(false);
      expect(await probe().countDocuments({ _id: 'audit-1' as never })).toBe(1);
      // a tombstone is acquirable by anyone, exactly as an absent document
      expect((await repo.begin(startInput(id, { orgId: OTHER, accountId: 'acc-9' }))).action).toBe('started');
    });
    it('the receipt list keeps the last five across successive operations', async () => {
      const id = newId();
      for (let n = 1; n <= 7; n++) {
        const d = await begin(id, { opId: `op-${n}` });
        await repo.terminal(keyOf(d), 'confirmed', 'adopted');
      }
      expect((await raw(id))!.receipts.map((r: { opId: string }) => r.opId)).toEqual(['op-3', 'op-4', 'op-5', 'op-6', 'op-7']);
    });
    it('pushReceipt appends to the organization\'s own document and keeps five; another organization cannot push', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.terminal(keyOf(d), 'confirmed', 'adopted');
      for (let n = 0; n < 6; n++) expect(await repo.pushReceipt(id, ORG, { opId: `x-${n}`, request: 'release', outcome: 'released', mirrorId: 'mm' })).toBe(true);
      const r = (await raw(id))!.receipts as Array<{ opId: string; mirrorId?: string }>;
      expect(r).toHaveLength(5);
      expect(r[4]).toMatchObject({ opId: 'x-5', mirrorId: 'mm' });
      expect(await repo.pushReceipt(id, OTHER, { opId: 'evil', request: 'release', outcome: 'released' })).toBe(false);
    });
    it('a terminal step with a stale step counter is a lost operation, not a silent success', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.fencedStep(keyOf(d), { kind: 'step', update: { $set: { 'op.phase': 'recorded' } } });
      await expect(repo.terminal(keyOf(d), 'confirmed', 'adopted')).rejects.toBeInstanceOf(OperationLostError);
    });
  });

  describe('fail — restores op.prior (§13.6.1)', () => {
    it('prior absent → the document is removed', async () => {
      const id = newId();
      const d = await begin(id);
      await repo.fail(keyOf(d), 'admit threw', async (session) => { await probe().insertOne({ _id: 'failure-audit' as never }, { session }); });
      expect(await raw(id)).toBeNull();
      expect(await probe().countDocuments({ _id: 'failure-audit' as never })).toBe(1);
    });
    it('prior confirmed (new shape) → confirmed again with the old nonce and claimedAt, a failed receipt with the reason, gen + 1', async () => {
      const id = newId();
      const first = await begin(id);
      await repo.terminal(keyOf(first), 'confirmed', 'adopted');
      const before = (await raw(id))!;
      const d = await begin(id, { request: 'release', opId: 'op-fail' });
      await repo.fail(keyOf(d), 'claim refused before the write');
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ state: 'confirmed', orgId: ORG, accountId: 'acc-1', nonce: before.nonce, gen: before.gen + 2 });
      expect(stored.claimedAt).toEqual(before.claimedAt);
      expect('op' in stored).toBe(false);
      expect(stored.receipts.at(-1)).toMatchObject({ opId: 'op-fail', request: 'release', outcome: 'failed', reason: 'claim refused before the write' });
    });
    it('prior LEGACY confirmed → restored with its legacy nonce', async () => {
      const id = newId();
      await claims().insertOne({ _id: id as never, orgId: ORG, accountId: 'acc-1', state: 'confirmed', nonce: '1700-legacy', claimedAt: new Date('2026-01-01') } as never);
      const d = await begin(id);
      await repo.fail(keyOf(d), 'boom');
      expect(await raw(id)).toMatchObject({ state: 'confirmed', nonce: '1700-legacy', claimedAt: new Date('2026-01-01') });
    });
    it('prior released by another organization → that organization and tombstone time come back', async () => {
      const id = newId();
      const at = new Date('2026-01-01');
      await claims().insertOne({ _id: id as never, orgId: OTHER, accountId: 'acc-x', gen: 3, state: 'released', releasedAt: at, nonce: 'none', claimedAt: at, azure: azureRefFromId(id)!, receipts: [] } as never);
      const d = await begin(id);
      expect((await raw(id))!.orgId).toBe(ORG);
      await repo.fail(keyOf(d), 'boom');
      expect(await raw(id)).toMatchObject({ state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: at, gen: 5 });
    });
    it('prior unclaimed → unclaimed again, with lastObservedAt', async () => {
      const id = newId();
      const at = new Date('2026-02-02');
      await claims().insertOne({ _id: id as never, orgId: OTHER, gen: 1, state: 'unclaimed', lastObservedAt: at, nonce: 'none', claimedAt: at, azure: azureRefFromId(id)!, receipts: [] } as never);
      const d = await begin(id);
      await repo.fail(keyOf(d), 'boom');
      const stored = (await raw(id))!;
      expect(stored).toMatchObject({ state: 'unclaimed', orgId: OTHER, lastObservedAt: at });
      expect('accountId' in stored).toBe(false);
    });
    it('is refused while a ledger entry is unresolved — a failed operation must prove no write landed', async () => {
      const id = newId();
      const d = await begin(id);
      const s = await addWrite(d, unknownWrite(ago(mins(1)), 'issuing'));
      await expect(repo.fail({ ...keyOf(d), step: s.step }, 'boom')).rejects.toBeInstanceOf(UnresolvedWriteError);
      expect(await raw(id)).toMatchObject({ state: 'op' });
    });
    it('is a lost operation for a foreign attempt or a missing document', async () => {
      const id = newId();
      const d = await begin(id);
      await expect(repo.fail({ ...keyOf(d), attempt: 'not-mine' }, 'boom')).rejects.toBeInstanceOf(OperationLostError);
      await expect(repo.fail({ ...keyOf(d), id: newId() }, 'boom')).rejects.toBeInstanceOf(OperationLostError);
    });
    it('a caller-supplied reason beginning with $ is stored literally', async () => {
      const id = newId();
      const first = await begin(id);
      await repo.terminal(keyOf(first), 'confirmed', 'adopted');
      const d = await begin(id, { request: 'release' });
      await repo.fail(keyOf(d), '$op.id');
      expect((await raw(id))!.receipts.at(-1).reason).toBe('$op.id');
    });
  });
});
