/**
 * TEST SUPPORT (not production code): an in-memory registry that stands in for `OwnershipRepo` where the ledger's
 * fenced steps are exercised without a database.
 *
 * It does what the real fence does — the five-key match against the stored operation (`attempt`, `step`), a bump of
 * `op.step`, `OperationLostError` when the key matches nothing — and it INTERPRETS the ledger's own pipeline stages
 * (`appendIntentStage`, `updateEntryStage`, the `op.attempt` literal) just far enough to apply their effect. It is an
 * interpreter of exactly those shapes, not of Mongo: a stage it does not recognise throws, so a changed pipeline fails
 * loudly here instead of silently passing. That the pipelines mean the same thing on a real server is what
 * `test/ownership-ledger.e2e-spec.ts` proves.
 */
import { OperationLostError, type FenceKey, type RegistryWrite } from '../ownership-fence';
import { normalizeClaim, QUIET_WINDOW_MS, type ClaimView, type LedgerWrite } from '../ownership-record';
import { ISSUE_WINDOW_MS, type LedgerRepo, type LedgerSession } from '../ownership-ledger';

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A deep copy that keeps Dates as THIS realm's Dates (Node's `structuredClone` builds them in another realm under jest, so `instanceof Date` fails). */
function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map(clone) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Obj).map(([k, x]) => [k, clone(x)])) as T;
  return v;
}

export interface FakeRegistry {
  repo: LedgerRepo;
  session: LedgerSession;
  /** The server clock the fake uses for `$$NOW`; tests move it. */
  now: { value: Date };
  steps: Array<{ key: FenceKey; write: RegistryWrite }>;
  /** The stored ledger entries, as the document holds them. */
  entries(): LedgerWrite[];
  doc: Obj;
  /** Make the next fenced step fail with this error (after the fence check), once. */
  failNextStep(err: Error): void;
}

const ID = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.compute/virtualmachines/box';

export function fakeLedgerRegistry(init: { attempt?: string; step?: number; writes?: Obj[]; serverNow?: Date; renewedAt?: Date } = {}): FakeRegistry {
  const now = { value: init.serverNow ?? new Date('2026-10-27T10:00:00.000Z') };
  const t0 = new Date(now.value.getTime() - 60_000);
  const doc: Obj = {
    _id: ID, orgId: 'orgA', accountId: 'acc-1', state: 'op', gen: 1, nonce: init.attempt ?? 'att-1', claimedAt: t0,
    azure: { resourceId: ID, subscriptionId: 's1', resourceGroup: 'rg', name: 'box' }, receipts: [],
    op: {
      id: 'op-1', request: 'adopt', attempt: init.attempt ?? 'att-1', step: init.step ?? 0, phase: 'claim-issued',
      startedAt: t0, renewedAt: init.renewedAt ?? t0, maxAgeAt: new Date(t0.getTime() + 30 * 60_000), actor: 'user-1', target: {},
      prior: { state: 'absent' }, writes: init.writes ?? [],
    },
  };
  const steps: FakeRegistry['steps'] = [];
  let failure: Error | null = null;

  const evalValue = (v: any): any => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (v === '$$NOW') return new Date(now.value);
    if (v && typeof v === 'object' && '$literal' in v) return clone(v.$literal);
    return v;
  };

  function applyStage(stage: Obj): void {
    if ('$set' in stage && Object.keys(stage.$set).length === 1 && 'op.step' in stage.$set) return; // the fence's own bump
    if ('$set' in stage && 'op.attempt' in stage.$set) { doc.op.attempt = evalValue(stage.$set['op.attempt']); return; }
    const writes = stage.$set?.['op.writes'];
    if (writes?.$concatArrays) { // appendIntentStage
      const fixed = clone(writes.$concatArrays[1][0].$mergeObjects[0].$literal);
      doc.op.writes.push({ ...fixed, seq: doc.op.writes.length, issueBy: new Date(now.value.getTime() + ISSUE_WINDOW_MS) });
      return;
    }
    if (writes?.$map) { // updateEntryStage
      const [cond, merged] = writes.$map.in.$cond;
      const guarded = '$and' in cond;
      const seq = (guarded ? cond.$and[0] : cond).$eq[1];
      const fields = merged.$mergeObjects[1] as Obj;
      const w = doc.op.writes.find((x: Obj) => x.seq === seq);
      if (!w) return;
      if (guarded && !((w.state === 'unknown' || w.state === 'issuing') && now.value.getTime() > w.issueBy.getTime() + QUIET_WINDOW_MS)) return; // the server-side quiet window
      for (const [k, v] of Object.entries(fields)) w[k] = evalValue(v);
      return;
    }
    throw new Error(`fake registry cannot interpret this pipeline stage: ${JSON.stringify(stage)}`);
  }

  const repo: LedgerRepo = {
    async fencedStep(key: FenceKey, write: RegistryWrite) {
      steps.push({ key, write });
      const o = doc.op;
      if (key.id !== doc._id || key.orgId !== doc.orgId || key.opId !== o.id || key.attempt !== o.attempt || key.step !== o.step) throw new OperationLostError(key);
      if (failure) { const f = failure; failure = null; throw f; }
      if (write.kind !== 'step' || !Array.isArray(write.update)) throw new Error('fake registry: only pipeline steps are interpreted');
      for (const stage of write.update) applyStage(stage as Obj);
      o.step += 1;
      return { result: undefined as never, step: o.step };
    },
    async get(): Promise<ClaimView | null> { return normalizeClaim(clone(doc)); },
  };
  const session: LedgerSession = { id: doc._id, orgId: doc.orgId, opId: doc.op.id, attempt: doc.op.attempt, step: doc.op.step };
  return { repo, session, now, steps, entries: () => clone(doc.op.writes), doc, failNextStep: (e) => { failure = e; } };
}
