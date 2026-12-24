/**
 * THE WRITE LEDGER of the ownership protocol (design/MULTI-TENANT-DESIGN.md §13.4, D1 = SETTLE; build step 2).
 *
 * Every ownership write to Azure is a ledger entry with five recorded steps, each a FENCED database step (§13.5):
 *
 *   1. intent   — `recordIntent`: append `{seq, kind, resourceId, intent, bodyHash?, state: 'issuing', issueBy}`.
 *   2. issue    — the attempt checks `mayIssue` on its own clocks immediately before the send; a refused send is
 *                 `recordUnsent`; `recordIssued` records `issuedAt` when the request is handed to the transport.
 *   3. answer   — `recordAnswer` (`landed` | `rejected` | `unknown`) or, for a long-running tag update, `recordAccepted`
 *                 with the serialized poller as soon as Azure accepts the request.
 *   4. verify   — `recordVerified` after a fresh read confirmed the effect.
 *   5. resolve  — `resolveUnknownAfterQuietWindow`: an `unknown` write is settled to what Azure shows, and only after
 *                 `issueBy + 30 min` by the SERVER clock.
 *
 * TIME. `issueBy` is computed by Mongo as `$$NOW + 10 s` inside the appending pipeline update and READ BACK from the
 * document into the ticket: the application clock never invents it. The local check compares that read-back value with
 * BOTH a wall clock and a monotonic clock captured BEFORE the intent step (so the time the transaction itself took
 * shortens the window rather than extending it). A suspended process stops the monotonic clock; a stepped wall clock
 * misleads the other; either one past the deadline refuses. The wall comparison is between the application clock and
 * the database clock — their skew is a stated residual, bounded by the 10 s window, not removed by it.
 *
 * THE SEAM (AC1). The ownership-writing Azure methods require a `LedgerToken` and refuse without one
 * (`azure/ownership-write-token.ts`). A token is minted ONLY here: the constructor demands a module-private key, so
 * another module cannot construct one. The token is the AUTHORITY to write for one operation attempt; each individual
 * write then records its own intent through it and gets an `IntentTicket` (opId, attempt, seq, issueBy, monotonic
 * deadline). The split is deliberate: the intent must name the exact keys and values, which are known only after the
 * Azure method's own fresh read inside the per-VM mutex — and §13.4 step 0 puts that read BEFORE the intent so no slow
 * call sits between the intent and the send (OP-12).
 *
 * The step counter. `LedgerSession` holds the operation's fence key and the step counter the attempt holds. Ledger
 * steps of one session are serialized (a concurrent second step would present a stale counter and lose the fence), and
 * every step advances the counter from the value the fence returned.
 *
 * Pure parts (classification, the clock rule, the pipelines) are exported and unit-tested without a database; the
 * pipelines are exercised against a real Mongo in `test/ownership-ledger.e2e-spec.ts`.
 */
import { performance } from 'node:perf_hooks';
import type { ClientSession, Document } from 'mongodb';
import type { OwnershipRepo } from './ownership.repo';
import { OperationLostError, type FenceKey, type RegistryWrite } from './ownership-fence';
import {
  LEDGER_WRITE_KINDS, QUIET_WINDOW_MS, leaseIsLive,
  type ClaimView, type LedgerWrite, type LedgerWriteKind, type LedgerWriteState,
} from './ownership-record';

// ── constants ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The right to send expires this long after the intent is recorded (§13.4 step 1). */
export const ISSUE_WINDOW_MS = 10_000;

// ── clocks ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface LedgerClocks {
  /** Wall clock, epoch milliseconds. */
  wallNow(): number;
  /** Monotonic clock, milliseconds from an arbitrary origin; stops while the process is suspended. */
  monoNow(): number;
}
export const SYSTEM_CLOCKS: LedgerClocks = { wallNow: () => Date.now(), monoNow: () => performance.now() };

// ── errors ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The send was refused: `issueBy` had passed on the wall clock or the monotonic clock (§13.4 step 2). Nothing was sent. */
export class LedgerSendRefusedError extends Error {
  constructor(public readonly ticket: Pick<IntentTicket, 'opId' | 'attempt' | 'seq' | 'kind' | 'resourceId'>) {
    super(`ledger send refused: the issue deadline of ${ticket.kind} #${ticket.seq} on ${ticket.resourceId} has passed — nothing was sent`);
    this.name = 'LedgerSendRefusedError';
  }
}
/** The attempt met an `unknown` write and ended (`attempt: 'none'`); it writes no further ledger entry (§13.4, OP-14). */
export class AttemptEndedError extends Error {
  constructor(public readonly session: Pick<LedgerSession, 'id' | 'opId'>) {
    super(`ledger: the attempt on ${session.id} (operation ${session.opId}) has ended — it writes no further ledger entry`);
    this.name = 'AttemptEndedError';
  }
}
/** A ledger entry was asked to move along an edge the protocol does not have. A bug of the caller; never retried. */
export class LedgerTransitionError extends Error {
  constructor(public readonly from: LedgerWriteState, public readonly to: LedgerWriteState | 'issued') {
    super(`ledger: an entry in state ${from} cannot move to ${to}`);
    this.name = 'LedgerTransitionError';
  }
}
/** The document does not show the entry the step just appended — the read-back disagreed with the write. */
export class LedgerReadBackError extends Error {
  constructor(public readonly why: string) {
    super(`ledger read-back failed: ${why}`);
    this.name = 'LedgerReadBackError';
  }
}
/** D1: no resolution before `issueBy + 30 minutes` by the server clock (§13.4). */
export class QuietWindowNotElapsedError extends Error {
  constructor(public readonly seq: number, public readonly endsAt: Date | null) {
    super(`ledger: write #${seq} cannot be resolved yet — the quiet window${endsAt ? ` ends ${endsAt.toISOString()}` : ''} (server clock) has not passed`);
    this.name = 'QuietWindowNotElapsedError';
  }
}
/** A resolution was asked for something that cannot be resolved this way (not `unknown`, a live attempt, a legacy view). */
export class LedgerResolveRefusedError extends Error {
  constructor(public readonly why: string) {
    super(`ledger: resolution refused — ${why}`);
    this.name = 'LedgerResolveRefusedError';
  }
}

// ── classification (pure) ───────────────────────────────────────────────────────────────────────────────────────────

export type UnknownReason = 'http-5xx' | 'unexpected-status' | 'timeout' | 'abort' | 'network';

/** What an answer PROVES about a write (§13.4 step 3). */
export type WriteAnswer =
  | { state: 'landed'; status?: number }
  /**
   * An answered 4xx: the request was not applied. 408 and 429 are flagged `throttled` — the operation retries the write.
   * `reason: 'lro-failed'` is a long-running update that reached a terminal `failed` / `canceled` status (no status code).
   */
  | { state: 'rejected'; status?: number; reason?: 'lro-failed'; throttled?: true }
  | { state: 'unknown'; reason: UnknownReason; status?: number };

const validStatus = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;

/**
 * A status code, by what the answer proves.
 *   2xx           → landed.
 *   any 4xx       → rejected (OP-22: 400, 401, 403, 404, 408, 409, 412, 422, 429 …); 408 / 429 add `throttled`.
 *   5xx           → unknown: ARM may have processed the request before failing.
 *   1xx / 3xx / a code outside 100-599 / not an integer → unknown: an answer we cannot interpret proves nothing, and a
 *                    write that may have landed must not be called refused.
 */
export function classifyHttpStatus(status: number): WriteAnswer {
  if (!validStatus(status)) return { state: 'unknown', reason: 'unexpected-status' };
  if (status >= 200 && status <= 299) return { state: 'landed', status };
  if (status >= 400 && status <= 499) return status === 408 || status === 429 ? { state: 'rejected', status, throttled: true } : { state: 'rejected', status };
  if (status >= 500) return { state: 'unknown', reason: 'http-5xx', status };
  return { state: 'unknown', reason: 'unexpected-status', status };
}

/**
 * A thrown error, by what it proves. An error that CARRIES a status (the SDK's `RestError.statusCode`, a fetch wrapper's
 * `status`) is that answer. An error without one is a request with no answer: a timeout, an abort, or a network failure —
 * all `unknown`. (A 2xx carried on an error — a response that arrived but could not be parsed — is still a 2xx answer.)
 */
export function classifyThrownError(err: unknown): WriteAnswer {
  const e = (err ?? {}) as { statusCode?: unknown; status?: unknown; name?: unknown; code?: unknown };
  const status = validStatus(e.statusCode) ? e.statusCode : validStatus(e.status) ? e.status : undefined;
  if (status !== undefined) return classifyHttpStatus(status);
  if (e.name === 'TimeoutError' || e.code === 'ETIMEDOUT' || e.code === 'ESOCKETTIMEDOUT') return { state: 'unknown', reason: 'timeout' };
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return { state: 'unknown', reason: 'abort' };
  return { state: 'unknown', reason: 'network' };
}

/** A pure rule: may the entry move from `from` to `to`? (`resolved-settled` is reached only by `resolveUnknownAfterQuietWindow`.) */
const EDGES: Readonly<Record<string, readonly LedgerWriteState[]>> = {
  issuing: ['unsent', 'accepted', 'landed', 'rejected', 'unknown', 'resolved-settled'], // resolved-settled: a crashed attempt's entry
  accepted: ['landed', 'rejected'],
  landed: ['verified'],
  unknown: ['resolved-settled'],
};
export const ledgerEdgeAllowed = (from: LedgerWriteState, to: LedgerWriteState): boolean => (EDGES[from] ?? []).includes(to);

// ── the clock rule (pure) ───────────────────────────────────────────────────────────────────────────────────────────

export interface IssueDeadline { issueBy: Date; monoDeadline: number }

/**
 * `true` only while BOTH clocks are before the deadline (§13.4 step 2, OP-12). Strict: at the deadline the right is gone.
 *   · a stalled monotonic clock (the process was suspended) with a wall clock that moved on → the wall check refuses;
 *   · a stepped-back wall clock with a monotonic clock that moved on → the monotonic check refuses.
 */
export function withinIssueWindow(t: IssueDeadline, clocks: LedgerClocks = SYSTEM_CLOCKS): boolean {
  return clocks.wallNow() < t.issueBy.getTime() && clocks.monoNow() < t.monoDeadline;
}

// ── pipelines (pure; every caller-supplied value is wrapped in $literal) ────────────────────────────────────────────

function stripUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map(stripUndefined) as unknown as T;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => [k, stripUndefined(x)])) as T;
  }
  return v;
}
const lit = (v: unknown): Document => ({ $literal: stripUndefined(v) });
const SERVER_NOW = '$$NOW';

export interface IntentInput {
  kind: LedgerWriteKind;
  resourceId: string;
  /** The exact keys and values the write sets or removes — see `tagIntent`. */
  intent: Record<string, unknown>;
  /** Hash of a full-resource body, where one is sent (§13.4 step 1). */
  bodyHash?: string;
}

/**
 * The intent of a tag write as stored: the operation and the tag set as `[{key, value}]` PAIRS, never as an object keyed
 * by tag name — a tag name may contain characters (`.`, a leading `$`) that a Mongo field name must not.
 */
export function tagIntent(operation: string, tags: Record<string, string>): Record<string, unknown> {
  return { operation, tags: Object.entries(tags).map(([key, value]) => ({ key, value })) };
}

/** Append one `issuing` entry; `seq` = the current length of the array and `issueBy` = server `$$NOW` + 10 s. */
export function appendIntentStage(i: IntentInput): Document {
  const fixed: Record<string, unknown> = {
    kind: i.kind, resourceId: i.resourceId, intent: i.intent, bodyHash: i.bodyHash, state: 'issuing',
  };
  return {
    $set: {
      'op.writes': {
        $concatArrays: [
          { $ifNull: ['$op.writes', []] },
          [{ $mergeObjects: [lit(fixed), { seq: { $size: { $ifNull: ['$op.writes', []] } }, issueBy: { $add: [SERVER_NOW, ISSUE_WINDOW_MS] } }] }],
        ],
      },
    },
  };
}

/** Merge `fields` (an expression object) into the entry with this `seq`; every other entry is left as it is. */
export function updateEntryStage(seq: number, fields: Document, onlyIf?: Document): Document {
  const match: Document = onlyIf ? { $and: [{ $eq: ['$$w.seq', seq] }, onlyIf] } : { $eq: ['$$w.seq', seq] };
  return {
    $set: {
      'op.writes': {
        $map: { input: '$op.writes', as: 'w', in: { $cond: [match, { $mergeObjects: ['$$w', fields] }, '$$w'] } },
      },
    },
  };
}

/** The server-side quiet-window predicate on the entry `$$w`: `$$NOW` strictly after `issueBy + 30 min`. */
export const QUIET_WINDOW_PASSED: Document = { $gt: [SERVER_NOW, { $add: ['$$w.issueBy', QUIET_WINDOW_MS] }] };

// ── session, repository seam ────────────────────────────────────────────────────────────────────────────────────────

/** The two members of the repository the ledger uses — a narrow seam so a fake registry can stand in for it. */
export type LedgerRepo = Pick<OwnershipRepo, 'fencedStep' | 'get'>;

/** The fence key of one running attempt and the step counter it holds. Mutated by the ledger after every step. */
export interface LedgerSession {
  id: string;
  orgId: string;
  opId: string;
  attempt: string;
  step: number;
  /** Set when the attempt met an `unknown` write: it writes no further ledger entry. */
  ended?: boolean;
  /** Local attempt right for NEW intents/sends only; answer recording and settlement remain possible after expiry. */
  canStartWrite?: () => boolean;
}

/** A session holding the document's CURRENT fence values — for a successor that resumes a stored poller or resolves a write. */
export function sessionOf(doc: ClaimView): LedgerSession {
  if (!doc.op) throw new LedgerResolveRefusedError('the document carries no operation');
  return { id: doc._id, orgId: doc.orgId, opId: doc.op.id, attempt: doc.op.attempt, step: doc.op.step };
}

const QUEUES = new WeakMap<LedgerSession, Promise<unknown>>();

/** Steps of one session run one at a time, in call order; a failed step does not poison the queue (the next one fails on its own fence). */
function serialized<T>(session: LedgerSession, fn: () => Promise<T>): Promise<T> {
  const run = (QUEUES.get(session) ?? Promise.resolve()).catch(() => undefined).then(fn);
  QUEUES.set(session, run.catch(() => undefined));
  return run;
}

function keyOf(s: LedgerSession): FenceKey {
  return { id: s.id, orgId: s.orgId, opId: s.opId, attempt: s.attempt, step: s.step };
}

async function step<T>(repo: LedgerRepo, session: LedgerSession, write: RegistryWrite, after?: () => Promise<T>): Promise<T | undefined> {
  return serialized(session, async () => {
    if (session.ended) throw new AttemptEndedError(session);
    if (write.kind === 'step' && write.requireUnexpiredAttempt && session.canStartWrite?.() === false) throw new OperationLostError(keyOf(session));
    const out = await repo.fencedStep(keyOf(session), write);
    session.step = out.step;
    return after ? after() : undefined;
  });
}

/** Read the document back and return the entry with this `seq`, after checking the fence values the read must show. */
async function readEntry(repo: LedgerRepo, session: LedgerSession, seq: number | 'last'): Promise<LedgerWrite> {
  const doc = await repo.get(session.id);
  if (!doc?.op || doc.op.id !== session.opId || doc.orgId !== session.orgId) throw new OperationLostError(keyOf(session));
  if (doc.op.attempt !== session.attempt) throw new OperationLostError(keyOf(session));
  if (doc.op.step !== session.step) throw new OperationLostError(keyOf(session));
  const w = seq === 'last' ? doc.op.writes[doc.op.writes.length - 1] : doc.op.writes.find((x) => x.seq === seq);
  if (!w) throw new LedgerReadBackError(`no ledger entry ${seq === 'last' ? 'was appended' : `#${seq}`} on ${session.id}`);
  return w;
}

// ── the ticket and the token ────────────────────────────────────────────────────────────────────────────────────────

interface Ctx { repo: LedgerRepo; session: LedgerSession; clocks: LedgerClocks }
const MINT = Symbol('ledger-mint');
/** Every token the constructor has minted. `instanceof` alone is forgeable (`Object.create(LedgerToken.prototype)`); membership is not. */
const MINTED_TOKENS = new WeakSet<object>();

/**
 * One recorded intent: what the attempt holds for one write. Carries `opId`, `attempt`, `seq`, `issueBy` (read back from
 * the document) and the monotonic deadline derived from the clock reading taken BEFORE the intent step.
 * Only `LedgerToken.recordIntent` mints one.
 */
export class IntentTicket {
  readonly opId: string;
  readonly attempt: string;
  readonly seq: number;
  readonly kind: LedgerWriteKind;
  readonly resourceId: string;
  readonly issueBy: Date;
  readonly monoDeadline: number;
  /** The state THIS ticket last recorded. */
  state: LedgerWriteState = 'issuing';
  private issuedRecorded: Promise<void> | null = null;

  constructor(mint: symbol, private readonly ctx: Ctx, f: { opId: string; attempt: string; seq: number; kind: LedgerWriteKind; resourceId: string; issueBy: Date; monoDeadline: number }) {
    if (mint !== MINT) throw new Error('IntentTicket: only the ledger mints a ticket');
    this.opId = f.opId; this.attempt = f.attempt; this.seq = f.seq; this.kind = f.kind; this.resourceId = f.resourceId;
    this.issueBy = f.issueBy; this.monoDeadline = f.monoDeadline;
  }

  /** Both clocks before `issueBy`? */
  mayIssue(clocks?: LedgerClocks): boolean {
    return !this.ctx.session.ended && this.ctx.session.canStartWrite?.() !== false
      && mayIssue(this, clocks ?? this.ctx.clocks);
  }
  /** The refused send: record `unsent`; the operation stops at its phase (§13.4 step 2). */
  recordUnsent(): Promise<void> { return recordUnsent(this.ctx.repo, this.ctx.session, this); }
  /**
   * The request is being handed to the transport: start recording `issuedAt`. NOT awaited before the send — a database
   * round trip between the deadline check and the send would be the slow call §13.4 step 0 forbids. The promise is kept
   * and `issuedAtRecorded()` surfaces its failure after the send; the next ledger step queues behind it.
   */
  handOff(): void {
    if (this.issuedRecorded) return;
    this.issuedRecorded = recordIssued(this.ctx.repo, this.ctx.session, this);
    this.issuedRecorded.catch(() => undefined); // surfaced by issuedAtRecorded(), not lost
  }
  issuedAtRecorded(): Promise<void> { return this.issuedRecorded ?? Promise.resolve(); }
  recordAccepted(poller: string): Promise<void> { return recordAccepted(this.ctx.repo, this.ctx.session, this, poller); }
  recordAnswer(answer: WriteAnswer): Promise<void> { return recordAnswer(this.ctx.repo, this.ctx.session, this, answer); }
  recordVerified(evidence: Record<string, unknown>): Promise<void> { return recordVerified(this.ctx.repo, this.ctx.session, this, evidence); }
}

/**
 * The AUTHORITY to write to Azure for one operation attempt (design AC1, OP-28). The ownership-writing Azure methods
 * require one and refuse without it. Minted only by `ledgerToken` in this module.
 */
export class LedgerToken {
  readonly opId: string;
  readonly attempt: string;

  constructor(mint: symbol, private readonly ctx: Ctx) {
    if (mint !== MINT) throw new Error('LedgerToken: only the ledger mints a token');
    MINTED_TOKENS.add(this);
    this.opId = ctx.session.opId;
    this.attempt = ctx.session.attempt;
  }

  /** Record one write's intent through this token and receive its ticket (§13.4 step 1). */
  async recordIntent(input: IntentInput): Promise<IntentTicket> {
    return recordIntent(this.ctx.repo, this.ctx.session, input, this.ctx.clocks);
  }
}

/** True only for a token this module minted (not for a look-alike, and not for an object that merely inherits the prototype). */
export function isLedgerToken(v: unknown): v is LedgerToken {
  return typeof v === 'object' && v !== null && MINTED_TOKENS.has(v);
}

/** The ledger's token for one running attempt. */
export function ledgerToken(repo: LedgerRepo, session: LedgerSession, clocks: LedgerClocks = SYSTEM_CLOCKS): LedgerToken {
  return new LedgerToken(MINT, { repo, session, clocks });
}

// ── the steps ───────────────────────────────────────────────────────────────────────────────────────────────────────

function validateIntent(i: IntentInput): void {
  if (!LEDGER_WRITE_KINDS.includes(i.kind)) throw new Error(`ledger: unknown write kind '${String(i.kind)}'`);
  if (typeof i.resourceId !== 'string' || i.resourceId.length === 0) throw new Error('ledger: resourceId is required');
  if (typeof i.intent !== 'object' || i.intent === null || Array.isArray(i.intent)) throw new Error('ledger: intent must be an object');
  if (i.bodyHash !== undefined && (typeof i.bodyHash !== 'string' || i.bodyHash.length === 0)) throw new Error('ledger: bodyHash must be a non-empty string');
}

/** Step 1: record the intent with its deadline and return the ticket (`issueBy` read back from the document). */
export async function recordIntent(repo: LedgerRepo, session: LedgerSession, input: IntentInput, clocks: LedgerClocks = SYSTEM_CLOCKS): Promise<IntentTicket> {
  validateIntent(input);
  // taken BEFORE the transaction: the time the step itself takes shortens the monotonic window, it never extends it
  const monoBefore = clocks.monoNow();
  const entry = await step(repo, session, { kind: 'step', requireUnexpiredAttempt: true, update: [appendIntentStage(input)] }, () => readEntry(repo, session, 'last'));
  const w = entry as LedgerWrite;
  if (w.state !== 'issuing' || w.kind !== input.kind || w.resourceId !== input.resourceId) {
    throw new LedgerReadBackError(`the appended entry is ${w.kind} ${w.resourceId} ${w.state}, not the recorded intent`);
  }
  return new IntentTicket(MINT, { repo, session, clocks }, {
    opId: session.opId, attempt: session.attempt, seq: w.seq, kind: w.kind, resourceId: w.resourceId,
    issueBy: w.issueBy, monoDeadline: monoBefore + ISSUE_WINDOW_MS,
  });
}

/** Step 2 (check): true only while BOTH clocks are before `issueBy`. */
export function mayIssue(t: IssueDeadline, clocks: LedgerClocks = SYSTEM_CLOCKS): boolean {
  return withinIssueWindow(t, clocks);
}

function moveTo(t: IntentTicket, to: LedgerWriteState): void {
  if (!ledgerEdgeAllowed(t.state, to)) throw new LedgerTransitionError(t.state, to);
}

/** The send was refused: `issuing → unsent`. */
export async function recordUnsent(repo: LedgerRepo, session: LedgerSession, t: IntentTicket): Promise<void> {
  moveTo(t, 'unsent');
  await step(repo, session, { kind: 'step', update: [updateEntryStage(t.seq, { state: 'unsent', resolvedAt: SERVER_NOW })] });
  t.state = 'unsent';
}

/** The request is being handed to the transport: set `issuedAt` (state stays `issuing`). */
export async function recordIssued(repo: LedgerRepo, session: LedgerSession, t: IntentTicket): Promise<void> {
  if (t.state !== 'issuing') throw new LedgerTransitionError(t.state, 'issued');
  await step(repo, session, { kind: 'step', update: [updateEntryStage(t.seq, { issuedAt: SERVER_NOW })] });
}

/** Azure accepted a long-running request: `issuing → accepted`, with the serialized poller (`poller.toString()`). */
export async function recordAccepted(repo: LedgerRepo, session: LedgerSession, t: IntentTicket, poller: string): Promise<void> {
  moveTo(t, 'accepted');
  if (typeof poller !== 'string' || poller.length === 0) throw new Error('ledger: a poller state is required to record an accepted write');
  await step(repo, session, { kind: 'step', update: [updateEntryStage(t.seq, { state: 'accepted', poller: lit(poller) })] });
  t.state = 'accepted';
}

/**
 * Step 3: the answer. `landed` / `rejected` (408 / 429 flagged `throttled`) / `unknown`. An `unknown` answer ENDS the
 * attempt in the same fenced step (`op.attempt = 'none'`, §13.4 OP-14): the session writes nothing further, and the
 * operation is takeover-able as soon as the write is resolved.
 */
export async function recordAnswer(repo: LedgerRepo, session: LedgerSession, t: IntentTicket, answer: WriteAnswer): Promise<void> {
  moveTo(t, answer.state);
  const fields: Document = { state: answer.state, answer: lit({ status: 'status' in answer ? answer.status : undefined, reason: 'reason' in answer ? answer.reason : undefined }) };
  if (answer.state === 'rejected' && answer.throttled) fields.throttled = true;
  if (answer.state !== 'unknown') fields.resolvedAt = SERVER_NOW;
  const stages: Document[] = [updateEntryStage(t.seq, fields)];
  if (answer.state === 'unknown') stages.push({ $set: { 'op.attempt': lit('none') } });
  await step(repo, session, { kind: 'step', update: stages });
  t.state = answer.state;
  if (answer.state === 'unknown') session.ended = true;
}

/** Step 4: a fresh read confirmed the effect: `landed → verified`, with the evidence (plain data, never a secret). */
export async function recordVerified(repo: LedgerRepo, session: LedgerSession, t: IntentTicket, evidence: Record<string, unknown>): Promise<void> {
  moveTo(t, 'verified');
  if (typeof evidence !== 'object' || evidence === null || Array.isArray(evidence)) throw new Error('ledger: verification evidence must be an object');
  await step(repo, session, { kind: 'step', update: [updateEntryStage(t.seq, { state: 'verified', evidence: lit(evidence) })] });
  t.state = 'verified';
}

/**
 * A ticket for an entry that is ALREADY in the document — for a successor that resumes a stored poller (`accepted`).
 * It cannot send (`mayIssue` is false: the right to send was the earlier attempt's) and carries the entry's state.
 */
export function ticketFromEntry(repo: LedgerRepo, session: LedgerSession, entry: LedgerWrite, clocks: LedgerClocks = SYSTEM_CLOCKS): IntentTicket {
  const t = new IntentTicket(MINT, { repo, session, clocks }, {
    opId: session.opId, attempt: session.attempt, seq: entry.seq, kind: entry.kind, resourceId: entry.resourceId,
    issueBy: entry.issueBy, monoDeadline: Number.NEGATIVE_INFINITY,
  });
  t.state = entry.state;
  return t;
}

export interface FreshRead {
  /** What the fresh Azure read shows about the resource (the read must have SUCCEEDED — a failed read never resolves a write). */
  observed: 'ours' | 'unmanaged' | 'other-owner' | 'resource-absent';
  /** Tag NAMES seen (never values). */
  tagNames: string[];
  readAt: Date;
}

/**
 * D1 = SETTLE (§13.4): resolve an `unknown` write to what a fresh Azure read shows — `unknown → resolved-settled` with
 * the read as `evidence` — and ONLY after `issueBy + 30 min` by the SERVER clock. An entry still `issuing` when its
 * attempt is gone (the process died between the intent and the answer — "a crash reads as `unknown`", AC3) is resolved
 * the same way: its lease is no longer live, so nothing is still sending it. An `accepted` entry is NOT settled — it
 * carries a poller and is resumed to its real outcome instead. The window is checked inside the
 * fenced pipeline update (`$$NOW`), so a skewed application clock cannot resolve early; an early call changes nothing
 * but the step counter and throws `QuietWindowNotElapsedError`.
 *
 * The caller is not an attempt holder (the stopped attempt is `'none'`), so the session takes the document's CURRENT
 * fence values: if anything changes between the read and the step, the fence matches nothing and the step is lost.
 * A live lease is refused (an attempt is running); a legacy document's synthetic `unknown` is not stored and cannot be
 * resolved here — step 4 converts it first.
 */
export async function resolveUnknownAfterQuietWindow(
  repo: LedgerRepo, session: LedgerSession, args: { seq: number; freshRead: FreshRead; recordSettlement?: (session: ClientSession) => Promise<void> },
): Promise<void> {
  const { seq, freshRead } = args;
  if (!freshRead || !['ours', 'unmanaged', 'other-owner', 'resource-absent'].includes(freshRead.observed) || !Array.isArray(freshRead.tagNames) || !(freshRead.readAt instanceof Date)) {
    throw new LedgerResolveRefusedError('a successful fresh read is required as the evidence');
  }
  await serialized(session, async () => {
    const doc = await repo.get(session.id);
    if (!doc?.op || doc.op.id !== session.opId || doc.orgId !== session.orgId) throw new OperationLostError(keyOf(session));
    if (doc.legacy) throw new LedgerResolveRefusedError('a legacy document carries no stored ledger entry');
    if (leaseIsLive(doc.op, new Date())) throw new LedgerResolveRefusedError('an attempt is still running on this operation');
    const entry = doc.op.writes.find((w) => w.seq === seq);
    if (!entry) throw new LedgerResolveRefusedError(`no ledger entry #${seq}`);
    if (entry.state !== 'unknown' && entry.state !== 'issuing') throw new LedgerResolveRefusedError(`entry #${seq} is ${entry.state}, not unknown`);
    session.attempt = doc.op.attempt;
    session.step = doc.op.step;
    session.ended = false;
    const evidence = { observed: freshRead.observed, tagNames: [...freshRead.tagNames], readAt: freshRead.readAt };
    const out = await repo.fencedStep(keyOf(session), {
      kind: 'step',
      update: [updateEntryStage(seq, { state: 'resolved-settled', resolvedAt: SERVER_NOW, evidence: lit(evidence) }, { $and: [{ $in: ['$$w.state', ['unknown', 'issuing']] }, QUIET_WINDOW_PASSED] })],
    }, args.recordSettlement ? async dbSession => {
      // The pipeline may leave the entry unknown when the SERVER quiet window has not elapsed.
      // Only a real transition earns a notification, and both writes commit or roll back together.
      const updated = await repo.get(session.id, dbSession);
      if (!updated?.op || updated.orgId !== session.orgId || updated.op.id !== session.opId) throw new OperationLostError(keyOf(session));
      if (updated.op.writes.find(w => w.seq === seq)?.state === 'resolved-settled') await args.recordSettlement!(dbSession);
    } : undefined);
    session.step = out.step;
    const after = await repo.get(session.id);
    if (!after?.op || after.orgId !== session.orgId || after.op.id !== session.opId) throw new OperationLostError(keyOf(session));
    const w = after?.op?.writes.find((x) => x.seq === seq);
    if (!w) throw new LedgerReadBackError(`entry #${seq} vanished on ${session.id}`);
    if (w.state === 'unknown' || w.state === 'issuing') throw new QuietWindowNotElapsedError(seq, new Date(w.issueBy.getTime() + QUIET_WINDOW_MS));
    if (w.state !== 'resolved-settled') throw new LedgerReadBackError(`entry #${seq} is ${w.state} after the resolution step`);
  });
}
