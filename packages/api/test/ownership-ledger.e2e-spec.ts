import { localTestMongoPort } from './mongo-guard';
/**
 * Ownership protocol, build step 2 (design/MULTI-TENANT-DESIGN.md §13.4): the write ledger's pipelines against a REAL
 * Mongo replica set. `src/org/ownership/ownership-ledger.spec.ts` proves the ledger's logic against an in-memory fake
 * that INTERPRETS its pipelines; this proves the pipelines themselves mean the same thing on a server — server-time
 * `issueBy`, the sequence number from the array length, `$literal` protection, the entry-by-seq update, the attempt
 * ending on `unknown`, the terminal guard and the server-side quiet window of D1 = SETTLE (AC3).
 */
import { MongoService } from '../src/mongo/mongo.service';
import { OwnershipRepo, type StartInput } from '../src/org/ownership/ownership.repo';
import { UnresolvedWriteError, type FenceKey } from '../src/org/ownership/ownership-fence';
import { QUIET_WINDOW_MS, azureRefFromId, type ClaimView } from '../src/org/ownership/ownership-record';
import {
  AttemptEndedError, ISSUE_WINDOW_MS, QuietWindowNotElapsedError, ledgerToken, recordAccepted, recordAnswer, recordIntent, recordUnsent,
  recordVerified, resolveUnknownAfterQuietWindow, sessionOf, tagIntent, type LedgerSession,
} from '../src/org/ownership/ownership-ledger';

function safeDatabase(): boolean {
  try {
    const u = new URL(process.env.MONGO_URI ?? '');
    if (process.env.NODE_ENV !== 'test' || u.protocol !== 'mongodb:' || u.username || u.password ||
        !['localhost', '127.0.0.1'].includes(u.hostname)) return false;
    return (u.port === localTestMongoPort() && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(process.env.MONGO_DB ?? '')) ||
      (process.env.CI === 'true' && u.port === '27017' && /^idlezero_test_w\d+$/.test(process.env.MONGO_DB ?? ''));
  } catch { return false; }
}

const ORG = 'oLedA';
let seq = 0;
const newId = () => `/subscriptions/11111111-2222-3333-4444-555555555555/resourcegroups/rg-led/providers/microsoft.compute/virtualmachines/box-${++seq}-${Date.now()}`;
const INTENT = (resourceId: string) => ({ kind: 'vm-tags-merge' as const, resourceId, intent: tagIntent('Merge', { managedBy: 'spot-gatekeeper' }) });

describe('ownership write ledger (real Mongo)', () => {
  let mongo: MongoService;
  let repo: OwnershipRepo;
  const claims = () => mongo.tenantDbForOrgStore().collection('vm_claims');
  const raw = (id: string) => claims().findOne({ _id: id as never });

  const startInput = (id: string, over: Partial<StartInput> = {}): StartInput => ({
    orgId: ORG, accountId: 'acc-1', azure: azureRefFromId(id)!, request: 'adopt',
    opId: `op-${Math.random().toString(36).slice(2)}`, attempt: `att-${Math.random().toString(36).slice(2)}`, actor: 'user-1', ...over,
  });
  /** An accepted operation and the session its attempt holds. */
  const open = async (id: string = newId()): Promise<{ id: string; doc: ClaimView; session: LedgerSession }> => {
    const r = await repo.begin(startInput(id));
    if (r.action !== 'started') throw new Error(`expected started, got ${r.action}`);
    return { id, doc: r.doc, session: sessionOf(r.doc) };
  };
  const keyOf = (s: LedgerSession): FenceKey => ({ id: s.id, orgId: s.orgId, opId: s.opId, attempt: s.attempt, step: s.step });

  beforeAll(async () => {
    if (!safeDatabase()) throw new Error('ownership ledger e2e requires the isolated local test or explicit CI worker database');
    mongo = new MongoService();
    await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('ownership ledger e2e requires a real Mongo replica set');
    repo = new OwnershipRepo(mongo);
    await claims().deleteMany({});
  }, 60_000);
  beforeEach(async () => { await claims().deleteMany({}); });
  afterAll(async () => {
    if (mongo?.isConnected()) await claims().deleteMany({});
    await mongo?.onApplicationShutdown();
  });

  describe('the intent', () => {
    it('appends an issuing entry whose issueBy is SERVER time + 10 s, read back into the ticket; seq follows the array', async () => {
      const { id, session } = await open();
      const before = Date.now();
      const t = await recordIntent(repo, session, INTENT('res-1'));
      const after = Date.now();
      expect(t.seq).toBe(0);
      // the server's $$NOW + 10 s: bracketed by this process's clock within a generous skew allowance (same host)
      expect(t.issueBy.getTime()).toBeGreaterThanOrEqual(before - 2_000 + ISSUE_WINDOW_MS);
      expect(t.issueBy.getTime()).toBeLessThanOrEqual(after + 2_000 + ISSUE_WINDOW_MS);
      const stored = (await raw(id))!.op!.writes;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ seq: 0, kind: 'vm-tags-merge', resourceId: 'res-1', state: 'issuing' });
      expect(stored[0].issueBy).toEqual(t.issueBy);
      expect((await raw(id))!.op!.step).toBe(1);
      const t2 = await recordIntent(repo, session, { ...INTENT('res-2'), kind: 'disk-tags' });
      expect(t2.seq).toBe(1);
      expect((await raw(id))!.op!.writes.map((w: { seq: number }) => w.seq)).toEqual([0, 1]);
    });
    it('tag names with a dot or a leading $, and values like "$op.id", are stored as DATA — never as a field name or an expression', async () => {
      const { id, session } = await open();
      await recordIntent(repo, session, { kind: 'vm-tags-merge', resourceId: 'res-h', intent: tagIntent('Merge', { 'a.b': '$op.id', $c: '$$ROOT', plain: 'x' }) });
      const w = (await raw(id))!.op!.writes[0];
      expect(w.intent).toEqual({ operation: 'Merge', tags: [{ key: 'a.b', value: '$op.id' }, { key: '$c', value: '$$ROOT' }, { key: 'plain', value: 'x' }] });
      expect((await raw(id))!.op!.id).not.toBe('$op.id'); // nothing was evaluated
    });
    it('an optional bodyHash round-trips; an absent one is absent, not null', async () => {
      const { id, session } = await open();
      await recordIntent(repo, session, { ...INTENT('r-a'), bodyHash: 'sha256:abc' });
      await recordIntent(repo, session, INTENT('r-b'));
      const [a, b] = (await raw(id))!.op!.writes;
      expect(a.bodyHash).toBe('sha256:abc');
      expect('bodyHash' in b).toBe(false);
    });
    it('the written document normalises (the ledger fields validate on read-back)', async () => {
      const { id, session } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      await t.recordAccepted('{"state":{"status":"running"}}');
      await t.recordAnswer({ state: 'landed', status: 200 });
      await recordVerified(repo, session, t, { rule: 'x', tagNames: ['managedBy'] });
      const view = (await repo.get(id))!;
      expect(view.op!.writes[0]).toMatchObject({ state: 'verified', poller: '{"state":{"status":"running"}}', evidence: { rule: 'x' }, answer: { status: 200 } });
      expect(view.op!.writes[0].resolvedAt).toBeInstanceOf(Date);
    });
  });

  describe('the steps', () => {
    it('unsent: issuing → unsent; the attempt is untouched', async () => {
      const { id, session, doc } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      await recordUnsent(repo, session, t);
      expect((await raw(id))!.op!.writes[0]).toMatchObject({ state: 'unsent' });
      expect((await raw(id))!.op!.attempt).toBe(doc.op!.attempt);
    });
    it('issuedAt is set to SERVER time while the entry stays issuing', async () => {
      const { id, session } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      t.handOff();
      await t.issuedAtRecorded();
      const w = (await raw(id))!.op!.writes[0];
      expect(w.state).toBe('issuing');
      expect(w.issuedAt).toBeInstanceOf(Date);
    });
    it('rejected 429 carries throttled; only the named entry changes', async () => {
      const { id, session } = await open();
      const a = await recordIntent(repo, session, INTENT('r-a'));
      await recordIntent(repo, session, INTENT('r-b'));
      await recordAnswer(repo, session, a, { state: 'rejected', status: 429, throttled: true });
      const [e0, e1] = (await raw(id))!.op!.writes;
      expect(e0).toMatchObject({ state: 'rejected', throttled: true, answer: { status: 429 } });
      expect(e1).toMatchObject({ state: 'issuing' });
    });
    it('an UNKNOWN answer ends the attempt in the same step; the ended session writes nothing further; a takeover is refused until the write is resolved (AC3)', async () => {
      const { id, session, doc } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      await recordAnswer(repo, session, t, { state: 'unknown', reason: 'timeout' });
      const stored = (await raw(id))!;
      expect(stored.op!.attempt).toBe('none');
      expect(stored.op!.writes[0]).toMatchObject({ state: 'unknown', answer: { reason: 'timeout' } });
      await expect(recordIntent(repo, session, INTENT('r2'))).rejects.toBeInstanceOf(AttemptEndedError);
      expect(await repo.begin(startInput(id, { orgId: ORG, opId: doc.op!.id }))).toMatchObject({ action: 'unresolved-write', operationId: doc.op!.id });
    });
    it('no terminal transition while an entry is issuing / accepted / unknown (AC3)', async () => {
      const { session } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      await expect(repo.terminal(keyOf(session), 'confirmed', 'adopted')).rejects.toBeInstanceOf(UnresolvedWriteError);
      await recordAccepted(repo, session, t, 'P');
      await expect(repo.terminal(keyOf(session), 'confirmed', 'adopted')).rejects.toBeInstanceOf(UnresolvedWriteError);
      await recordAnswer(repo, session, t, { state: 'landed' });
      await recordVerified(repo, session, t, { ok: true });
      await repo.terminal(keyOf(session), 'confirmed', 'adopted'); // resolved: allowed
    });
    it('through a minted token the whole path works end to end (the seam the Azure services use)', async () => {
      const { id, session } = await open();
      const token = ledgerToken(repo, session);
      const t = await token.recordIntent(INTENT('r'));
      expect(t.mayIssue()).toBe(true);
      t.handOff();
      await t.recordAnswer({ state: 'landed', status: 200 });
      await t.issuedAtRecorded();
      await t.recordVerified({ rule: 'claimedByOrg' });
      expect((await raw(id))!.op!.writes[0].state).toBe('verified');
    });
    it('a second attempt\'s step cannot slip in under the first one\'s fence (the stale session loses)', async () => {
      const { id, session } = await open();
      await recordIntent(repo, session, INTENT('r'));
      const stale = { ...session, step: session.step - 1 };
      await expect(recordIntent(repo, stale, INTENT('r2'))).rejects.toThrow(/operation lost/);
      expect((await raw(id))!.op!.writes).toHaveLength(1);
    });
  });

  describe('D1 = SETTLE: resolution only after issueBy + 30 minutes by the SERVER clock', () => {
    const FRESH = { observed: 'ours' as const, tagNames: ['managedBy', 'spotOrg'], readAt: new Date() };
    /** An ended attempt holding one unknown write whose issueBy is `ageMs` ago (test setup writes the past; the guard reads server time). */
    async function unknownWriteAged(ageMs: number, state: 'unknown' | 'issuing' = 'unknown') {
      const { id, session, doc } = await open();
      const t = await recordIntent(repo, session, INTENT('r'));
      if (state === 'unknown') await recordAnswer(repo, session, t, { state: 'unknown', reason: 'network' });
      else await claims().updateOne({ _id: id as never }, { $set: { 'op.attempt': 'none' } }); // a crashed attempt: its lease is gone
      await claims().updateOne({ _id: id as never }, { $set: { 'op.writes.0.issueBy': new Date(Date.now() - ageMs) } });
      return { id, doc, resolver: sessionOf((await repo.get(id))!) };
    }
    it('inside the window it is refused; the entry stays unknown; a takeover stays refused', async () => {
      const { id, resolver } = await unknownWriteAged(QUIET_WINDOW_MS - 60_000);
      await expect(resolveUnknownAfterQuietWindow(repo, resolver, { seq: 0, freshRead: FRESH })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
      expect((await raw(id))!.op!.writes[0].state).toBe('unknown');
      expect((await repo.begin(startInput(id))).action).toBe('unresolved-write');
    });
    it('after the window it settles to what Azure shows (resolved-settled + evidence) and the takeover then proceeds', async () => {
      const { id, resolver } = await unknownWriteAged(QUIET_WINDOW_MS + 60_000);
      await resolveUnknownAfterQuietWindow(repo, resolver, { seq: 0, freshRead: FRESH });
      expect((await raw(id))!.op!.writes[0]).toMatchObject({ state: 'resolved-settled', evidence: { observed: 'ours', tagNames: ['managedBy', 'spotOrg'] } });
      expect((await raw(id))!.op!.writes[0].resolvedAt).toBeInstanceOf(Date);
      expect((await repo.begin(startInput(id, { attempt: 'att-next' }))).action).toBe('taken-over');
    });
    it('a crashed attempt\'s entry (issuing, lease gone) settles the same way', async () => {
      const { id, resolver } = await unknownWriteAged(QUIET_WINDOW_MS + 60_000, 'issuing');
      await resolveUnknownAfterQuietWindow(repo, resolver, { seq: 0, freshRead: FRESH });
      expect((await raw(id))!.op!.writes[0].state).toBe('resolved-settled');
    });
    it('the resolver acts on the document\'s CURRENT fence values, so a session remembered from before another step still resolves', async () => {
      const { id, resolver } = await unknownWriteAged(QUIET_WINDOW_MS + 60_000);
      const stepBefore = (await raw(id))!.op!.step;
      await repo.fencedStep(keyOf(resolver), { kind: 'step', update: { $set: { 'op.phase': 'verified' } } }); // someone moved the step on
      expect((await raw(id))!.op!.step).toBeGreaterThan(stepBefore);
      await resolveUnknownAfterQuietWindow(repo, { ...resolver }, { seq: 0, freshRead: FRESH }); // the stale session is refreshed from the document
      expect((await raw(id))!.op!.writes[0].state).toBe('resolved-settled');
    });
  });
});
