/**
 * TEST SUPPORT (not production code): an in-memory stand-in for `OwnershipRepo` for the UNIT specs of the three
 * operation entry points (`MtGovernanceService`, `MtVmOpsService`) — it lets the REAL `OwnershipOperationsService` (the
 * phase runner, the failure policy, the ledger inspection) run over a document held in memory, so those specs assert the
 * entry points' own branches without a database.
 *
 * It does what the real repository does where an entry point can see it — the fence match (`attempt`, `step`) with
 * `OperationLostError`, the step bump, the terminal / `failed` transitions with the protected write, the unresolved-write
 * guard on both — and it interprets only the plain `$set` operator documents the runner writes (`op.phase`, `op.kind`,
 * `op.admissionId`, `op.outcome`, `op.attempt`, `azure.instanceId`). It is NOT a Mongo interpreter; the pipelines, the
 * server clock and the compare-and-set run against a real server in `test/ownership-operations.e2e-spec.ts`.
 */
import { OperationLostError, UnresolvedWriteError, type FenceKey, type RegistryWrite } from '../ownership-fence';
import {
  buildOp, compensationFor, dispatchAcceptance, hasUnresolvedWrite, normalizeClaim,
  type Acceptance, type ClaimView, type LedgerWrite, type OpRequest,
} from '../ownership-record';
import type { StartInput } from '../ownership.repo';

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface OpsFakeRepo {
  repo: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** The stored document, or null when absent / removed. */
  doc(): Obj | null;
  /** Replace the stored document (a raw stored shape; `normalizeClaim` reads it). */
  put(doc: Obj | null): void;
  /** Every fenced step / terminal / fail, in order, with the phase it set. */
  log: string[];
  /** Append a ledger entry as if an earlier attempt had written it. */
  addWrite(w: Partial<LedgerWrite> & Pick<LedgerWrite, 'kind' | 'state'>): void;
  /** Make the next fenced step throw (after the fence check). */
  failNext(err: Error): void;
}

const clone = <T>(v: T): T => {
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map(clone) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Obj).map(([k, x]) => [k, clone(x)])) as T;
  return v;
};

export function opsFakeRepo(initial: Obj | null = null): OpsFakeRepo {
  let doc: Obj | null = initial ? clone(initial) : null;
  const log: string[] = [];
  let failure: Error | null = null;
  const session = { fake: true } as never;

  const view = (): ClaimView | null => (doc ? normalizeClaim(clone(doc)) : null);
  const setPath = (target: Obj, path: string, value: unknown) => {
    const parts = path.split('.');
    let o = target;
    for (const p of parts.slice(0, -1)) { o[p] ??= {}; o = o[p]; }
    o[parts[parts.length - 1]] = value;
  };
  const fence = (key: FenceKey): Obj => {
    if (!doc || doc.orgId !== key.orgId || !doc.op || doc.op.id !== key.opId || doc.op.attempt !== key.attempt || doc.op.step !== key.step) throw new OperationLostError(key);
    return doc;
  };
  const pushReceipt = (outcome: string, extra: Obj = {}) => {
    const op = doc!.op;
    doc!.receipts = [...(doc!.receipts ?? []), { opId: op.id, request: op.request, kind: op.kind, mirrorId: op.target?.mirrorId, outcome, finishedAt: new Date(), ...extra }].slice(-5);
  };

  const repo = {
    async archivedReceipt() { return null; },
    async archivedMirrorReceipt() { return null; },
    async get(id: string) { return doc && doc._id === id.toLowerCase() ? view() : null; },
    async accept(i: { azureId: string; request: OpRequest; orgId: string }): Promise<Acceptance> { return dispatchAcceptance({ doc: await repo.get(i.azureId), request: i.request, orgId: i.orgId, now: new Date() }); },
    async begin(i: StartInput) {
      const a = await repo.accept({ azureId: i.azure.resourceId, request: i.request, orgId: i.orgId });
      if (a.action === 'start') {
        const now = new Date();
        const op = buildOp({ opId: i.opId, request: i.request, attempt: i.attempt, actor: i.actor, target: i.target, prior: a.prior, now });
        doc = { _id: i.azure.resourceId.toLowerCase(), orgId: i.orgId, accountId: i.accountId, azure: { ...i.azure }, state: 'op', gen: ((doc?.gen as number | undefined) ?? 0) + 1, nonce: i.attempt, claimedAt: now, receipts: doc?.receipts ?? [], op };
        log.push(`begin:${i.request}`);
        return { action: 'started' as const, doc: view()! };
      }
      if (a.action === 'takeover') {
        doc!.op.attempt = i.attempt; doc!.op.renewedAt = new Date(); doc!.op.startedAt = new Date(); doc!.op.maxAgeAt = new Date(Date.now() + 30 * 60_000); doc!.gen += 1;
        log.push(`takeover:${i.request}`);
        return { action: 'taken-over' as const, doc: view()! };
      }
      return a;
    },
    async takeover() { return null; },
    async convertLegacy() { return null; },
    async fencedStep(key: FenceKey, write: RegistryWrite, protectedWrite?: (s: never) => Promise<unknown>) {
      const d = fence(key);
      if (failure) { const f = failure; failure = null; throw f; }
      if (write.kind === 'step') {
        for (const [path, v] of Object.entries(((write.update as Obj).$set ?? {}) as Obj)) setPath(d, path, v);
        d.op.step += 1;
      } else throw new Error('opsFakeRepo.fencedStep: only step writes are interpreted');
      log.push(`step:${d.op.phase}${d.op.attempt === 'none' ? ':ended' : ''}`);
      const result = protectedWrite ? await protectedWrite(session) : undefined;
      return { result, step: d.op.step };
    },
    async terminal(key: FenceKey, to: 'confirmed' | 'released', outcome: string, protectedWrite?: (s: never) => Promise<unknown>) {
      const d = fence(key);
      if (hasUnresolvedWrite(d.op)) throw new UnresolvedWriteError(key);
      const result = protectedWrite ? await protectedWrite(session) : undefined;
      pushReceipt(outcome);
      d.state = to; d.gen += 1; d.nonce = 'none'; delete d.op; if (to === 'released') d.releasedAt = new Date();
      log.push(`terminal:${to}:${outcome}`);
      return { result, step: key.step };
    },
    async fail(key: FenceKey, reason: string, protectedWrite?: (s: never) => Promise<unknown>) {
      const d = fence(key);
      if (hasUnresolvedWrite(d.op)) throw new UnresolvedWriteError(key);
      const result = protectedWrite ? await protectedWrite(session) : undefined;
      const c = compensationFor(d.op.prior);
      pushReceipt('failed', { reason });
      if (c.remove) doc = null;
      else { Object.assign(d, c.set); for (const f of c.unset) delete d[f]; d.gen += 1; }
      log.push(`fail:${reason.slice(0, 60)}`);
      return { result, step: key.step };
    },
    async renew() { return true; },
    async findByMirror(orgId: string, mirrorId: string) {
      return doc && doc.orgId === orgId && (doc.op?.target?.mirrorId === mirrorId || (doc.receipts ?? []).some((r: Obj) => r.mirrorId === mirrorId)) ? view() : null;
    },
    async findByOperationId(orgId: string, opId: string) {
      return doc && doc.orgId === orgId && (doc.op?.id === opId || (doc.receipts ?? []).some((r: Obj) => r.opId === opId)) ? view() : null;
    },
  };

  return {
    repo, doc: () => (doc ? clone(doc) : null), put: (d) => { doc = d ? clone(d) : null; }, log,
    addWrite: (w) => { doc!.op.writes.push({ seq: doc!.op.writes.length, resourceId: doc!._id, intent: {}, issueBy: new Date(), ...w }); },
    failNext: (e) => { failure = e; },
  };
}
