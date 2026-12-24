/**
 * The ownership-operation REGISTRY RECORD and its PURE transitions (design/MULTI-TENANT-DESIGN.md §13.3, §13.4,
 * §13.6.1). Build step 1 of the ownership protocol: the document shape of `vm_claims` and every decision that is a
 * function of (document, request, organization, time). Nothing in this file touches Mongo, Azure or a clock of its
 * own — time is always a parameter, so each rule is testable at its boundary without sleeping.
 *
 * The persistence of these rules lives in `ownership.repo.ts`, which expresses the SAME constants as server-side
 * predicates (`$$NOW`); the constants below are the single source for both, so a changed window cannot reach one side
 * and not the other.
 */

// ── constants (one place; the repository builds its server-side predicates from these) ──────────────────────────────

/** A lease is stale when `renewedAt` is older than this by the server clock (§13.4 "Lease renewal"). */
export const LEASE_STALE_MS = 5 * 60_000;
/** `maxAgeAt` = the attempt's `startedAt` + this; renewal rights end there (§13.4). */
export const OP_MAX_AGE_MS = 30 * 60_000;
/** The minimum quiet window after `issueBy` before an `unknown` write may be resolved under D1 = SETTLE (§13.4, OP-11). */
export const QUIET_WINDOW_MS = 30 * 60_000;
/** The last N terminal operations kept on the document (§13.6.5). */
export const RECEIPTS_KEPT = 5;

// ── document types ──────────────────────────────────────────────────────────────────────────────────────────────────

export type VmClaimState = 'unclaimed' | 'confirmed' | 'op' | 'released';
/** States written by today's code (mt-governance.service.ts:213-312); read-only here, normalised on first contact. */
export type LegacyClaimState = 'pending' | 'adopting';

/** What the caller asked for — the three public routes (§13.6.1). */
export type OpRequest = 'adopt' | 'release' | 'readopt';
export const OP_REQUESTS: readonly OpRequest[] = ['adopt', 'release', 'readopt'];
/**
 * What an adopt or re-adopt request turned out to be, set only after the fresh read (§13.6.1). `recover-a` / `recover-b`
 * are the two tag-drift recovery kinds of a RE-ADOPT (design §14.4): only `spotOrg` was stripped / a drifted on-demand box.
 */
export type OpKind = 'adopt' | 'repair' | 'recover-a' | 'recover-b';
export const OP_KINDS: readonly OpKind[] = ['adopt', 'repair', 'recover-a', 'recover-b'];

/**
 * Every phase an operation STORES (§13.6.2 adopt/repair, §13.6.3 release). `failed` is NOT a stored phase — it is a
 * transition that restores `op.prior` (§13.6.1). `done` is not a stored phase either: the design's prose names it as the end
 * of the sequence, but the terminal step (`terminal`, `fail`) removes the whole `op` object in the same fenced step, so no
 * document ever carries it. `legacy-unknown` is the phase of a normalised legacy document.
 */
export type OpPhase =
  | 'accepted' | 'resolving' | 'admitted' | 'claim-issued' | 'verified' | 'children' | 'recorded'
  | 'requested-recorded' | 'tag-issued' | 'mirror-removed'
  | 'legacy-unknown';
export const OP_PHASES: readonly OpPhase[] = [
  'accepted', 'resolving', 'admitted', 'claim-issued', 'verified', 'children', 'recorded',
  'requested-recorded', 'tag-issued', 'mirror-removed', 'legacy-unknown',
];

export type LedgerWriteKind = 'vm-tags-merge' | 'vm-tags-delete' | 'disk-tags' | 'ip-tags';
export const LEDGER_WRITE_KINDS: readonly LedgerWriteKind[] = ['vm-tags-merge', 'vm-tags-delete', 'disk-tags', 'ip-tags'];

/**
 * The states named in §13.4. `issuing`, `accepted` and `unknown` are the UNRESOLVED ones; `landed`/`rejected`/`unsent`/
 * `verified` are answers the attempt recorded; `unknown-abandoned` is the platform override of §13.6.7.
 * `resolved-settled` (build step 2) is where a D1 = SETTLE resolution lands: an `unknown` write whose quiet window
 * (`issueBy` + 30 min) has passed and which the app has settled to what a fresh Azure read shows. It is a RESOLVED
 * state (not in `UNRESOLVED_WRITE_STATES`) and always carries `evidence` (what Azure showed) and `resolvedAt`.
 */
export type LedgerWriteState =
  | 'issuing' | 'accepted' | 'unknown'
  | 'landed' | 'rejected' | 'unsent' | 'verified' | 'unknown-abandoned' | 'resolved-settled';
export const LEDGER_WRITE_STATES: readonly LedgerWriteState[] = [
  'issuing', 'accepted', 'unknown', 'landed', 'rejected', 'unsent', 'verified', 'unknown-abandoned', 'resolved-settled',
];
/** A write whose effect is not yet known (§13.2). No terminal transition and no takeover while any exists (§13.4). */
export const UNRESOLVED_WRITE_STATES: readonly LedgerWriteState[] = ['issuing', 'accepted', 'unknown'];

export interface LedgerWrite {
  seq: number;
  kind: LedgerWriteKind;
  resourceId: string;
  intent: Record<string, unknown>;
  bodyHash?: string;
  state: LedgerWriteState;
  /** `poller.toString()` of an accepted long-running tag update (§13.4); present from `accepted` on, so a successor can resume it. */
  poller?: string;
  issueBy: Date;
  issuedAt?: Date;
  resolvedAt?: Date;
  /** What a `verified` read or a `resolved-settled` fresh read showed (plain data: tag NAMES and booleans, never secrets). */
  evidence?: unknown;
  /** `rejected` only: 408 / 429 — the answer did not refuse the intent, so the operation retries the write (§13.4, OP-22). */
  throttled?: boolean;
  /** The answer that moved the entry to `landed` / `rejected` / `unknown`: the HTTP status, or why there was none. */
  answer?: { status?: number; reason?: string };
}

export interface AzureRef {
  resourceId: string;
  subscriptionId: string;
  resourceGroup: string;
  name: string;
  instanceId?: string;
}

/**
 * The document the operation started from, recorded at acceptance so the `failed` edge can restore it (§13.6.1).
 * Carries exactly what the restoration needs — including `orgId`/`accountId`, because an acquisition from `released` /
 * `unclaimed` replaces the previous (possibly other-organization) owner on the document.
 */
export type PriorShape =
  | { state: 'absent' }
  | { state: 'unclaimed'; orgId: string; accountId?: string; lastObservedAt?: Date; nonce: string; claimedAt: Date }
  | { state: 'released'; orgId: string; accountId?: string; releasedAt?: Date; nonce: string; claimedAt: Date }
  | { state: 'confirmed'; orgId: string; accountId: string; nonce: string; claimedAt: Date };

export interface OpRecord {
  id: string;
  request: OpRequest;
  kind?: OpKind;
  /** The current attempt id, or `'none'` once an attempt has stopped (§13.4: a takeover then needs no staleness wait). */
  attempt: string;
  /** The database fence counter (§13.5). Belongs to the main flow alone; lease renewal never touches it. */
  step: number;
  phase: OpPhase;
  /** Start of the CURRENT attempt (reset on takeover — see `ownership.repo.ts`), so `maxAgeAt = startedAt + 30 min` always holds. */
  startedAt: Date;
  renewedAt: Date;
  maxAgeAt: Date;
  actor: string;
  /**
   * `mirrorId` / `quarantineEpisode`: a re-adopt's box row and the quarantine episode read at acceptance (§13.6.4).
   * `mirroredPriority`: the row's recorded kind at acceptance — tag-drift recovery (§14.3 condition 6) compares the live
   * kind with it, also on a successor attempt whose mirror row is gone. Absent = the row recorded none (the spot era).
   */
  target: { mirrorId?: string; quarantineEpisode?: number; mirroredPriority?: string };
  admissionId?: string;
  prior: PriorShape;
  writes: LedgerWrite[];
  /** Release only: what the tag step found (`released` | `already-released` | `vm-gone` | `vm-replaced`), kept so a resumed attempt words the same outcome. */
  outcome?: string;
}

export interface Receipt {
  opId: string;
  request: OpRequest;
  kind?: OpKind;
  outcome: string;
  finishedAt: Date;
  mirrorId?: string;
  /** Present on `outcome: 'failed'` only (§13.6.1). */
  reason?: string;
}

/**
 * The normalised document every decision in this file works on. For a document written by the new code this is the
 * stored shape; for a legacy one (today's `pending`/`adopting`/`confirmed`, §13.6.1) it is the derived view and
 * `legacy` is true so the repository can address it by its legacy keys.
 */
export interface ClaimView {
  _id: string;
  orgId: string;
  accountId?: string;
  gen: number;
  state: VmClaimState;
  azure: AzureRef;
  /** Legacy field, defined on every shape so a rolled-back binary reads the document (§13.3, §13.10). */
  nonce: string;
  claimedAt: Date;
  op?: OpRecord;
  receipts: Receipt[];
  releasedAt?: Date;
  lastObservedAt?: Date;
  legacy: boolean;
}

/** A stored document that cannot be read as any shape of §13.3. Fail closed — never guessed at (global §1.1). */
export class MalformedClaimError extends Error {
  constructor(public readonly claimId: string, public readonly why: string) {
    super(`vm_claims document ${claimId} is malformed: ${why}`);
    this.name = 'MalformedClaimError';
  }
}

// ── small predicates ────────────────────────────────────────────────────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isDate = (v: unknown): v is Date => v instanceof Date && Number.isFinite(v.getTime());
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export const isUnresolvedWrite = (w: Pick<LedgerWrite, 'state'>): boolean => UNRESOLVED_WRITE_STATES.includes(w.state);
export const hasUnresolvedWrite = (op: Pick<OpRecord, 'writes'>): boolean => op.writes.some(isUnresolvedWrite);

/**
 * The unresolved states that BLOCK a takeover (build step 4, planner rule a). An `accepted` entry carries a stored
 * poller: Azure has the request and a successor can resume it to its real outcome (§13.6.6 step 2), so it does not
 * stop a takeover — the takeover resumes it FIRST. `issuing` (an attempt died between the intent and the answer) and
 * `unknown` (no usable answer) carry nothing to resume and wait for D1's quiet window. A TERMINAL transition still
 * refuses every unresolved state, `accepted` included (`NO_UNRESOLVED_WRITE` in the fence).
 */
export const TAKEOVER_BLOCKING_WRITE_STATES: readonly LedgerWriteState[] = ['issuing', 'unknown'];
export const blocksTakeover = (w: Pick<LedgerWrite, 'state'>): boolean => TAKEOVER_BLOCKING_WRITE_STATES.includes(w.state);
export const hasTakeoverBlockingWrite = (op: Pick<OpRecord, 'writes'>): boolean => op.writes.some(blocksTakeover);

/** The earliest instant an `unknown` write may be resolved under D1 = SETTLE: `issueBy` + the quiet window (§13.4). */
export const quietWindowEndsAt = (w: Pick<LedgerWrite, 'issueBy'>): Date => new Date(w.issueBy.getTime() + QUIET_WINDOW_MS);

/** `maxAgeAt` for an attempt that started at `startedAt` (§13.4). */
export const maxAgeFor = (startedAt: Date): Date => new Date(startedAt.getTime() + OP_MAX_AGE_MS);

/** An attempt that stopped on purpose (it met an `unknown` write, §13.4) — takeover needs no staleness wait. */
export const attemptEnded = (op: Pick<OpRecord, 'attempt'>): boolean => op.attempt === 'none';

/**
 * Stale = `renewedAt` older than 5 minutes (strictly), OR the operation's renewal rights have ended (`now` is at or
 * past `maxAgeAt`: §13.4 "takeover-able as soon as its writes are resolved"). An ENDED attempt is not "stale" — it is
 * a separate row of the dispatch table and is reported separately.
 */
export const leaseIsStale = (op: Pick<OpRecord, 'renewedAt' | 'maxAgeAt'>, now: Date): boolean =>
  now.getTime() - op.renewedAt.getTime() > LEASE_STALE_MS || now.getTime() >= op.maxAgeAt.getTime();

/** A live lease: an attempt is running and neither the staleness nor the maximum-age rule has fired. */
export const leaseIsLive = (op: OpRecord, now: Date): boolean => !attemptEnded(op) && !leaseIsStale(op, now);

/** Renewal matches only before `maxAgeAt` (§13.4); the repository's server-side filter is the same inequality. */
export const renewalAllowed = (op: Pick<OpRecord, 'maxAgeAt'>, now: Date): boolean => now.getTime() < op.maxAgeAt.getTime();

// ── reading a stored document ───────────────────────────────────────────────────────────────────────────────────────

const ARM_VM_ID = /^\/subscriptions\/([^/]+)\/resourcegroups\/([^/]+)\/providers\/microsoft\.compute\/virtualmachines\/([^/]+)$/i;

/** `azure.*` derived from a canonical ARM id (§13.6.1: a legacy document's `azure.*` "derived from `_id`"). */
export function azureRefFromId(armId: string): AzureRef | null {
  const m = ARM_VM_ID.exec(armId);
  return m ? { resourceId: armId.toLowerCase(), subscriptionId: m[1], resourceGroup: m[2], name: m[3] } : null;
}

function parseWrites(claimId: string, raw: unknown): LedgerWrite[] {
  if (!Array.isArray(raw)) throw new MalformedClaimError(claimId, 'op.writes is not an array');
  return raw.map((w, i): LedgerWrite => {
    if (!isRecord(w)) throw new MalformedClaimError(claimId, `op.writes[${i}] is not an object`);
    if (!isNonNegInt(w.seq)) throw new MalformedClaimError(claimId, `op.writes[${i}].seq`);
    if (!LEDGER_WRITE_KINDS.includes(w.kind as LedgerWriteKind)) throw new MalformedClaimError(claimId, `op.writes[${i}].kind`);
    if (!LEDGER_WRITE_STATES.includes(w.state as LedgerWriteState)) throw new MalformedClaimError(claimId, `op.writes[${i}].state`);
    if (!isNonEmpty(w.resourceId)) throw new MalformedClaimError(claimId, `op.writes[${i}].resourceId`);
    if (!isDate(w.issueBy)) throw new MalformedClaimError(claimId, `op.writes[${i}].issueBy`);
    // the fields a successor READS BACK (build step 2): `intent` and `poller` drive a resume, `bodyHash` / `evidence` /
    // `answer` are the audit trail. A present-but-wrong field is malformed (fail closed), never coerced.
    if (!isRecord(w.intent)) throw new MalformedClaimError(claimId, `op.writes[${i}].intent`);
    if (w.bodyHash !== undefined && !isNonEmpty(w.bodyHash)) throw new MalformedClaimError(claimId, `op.writes[${i}].bodyHash`);
    if (w.poller !== undefined && !isNonEmpty(w.poller)) throw new MalformedClaimError(claimId, `op.writes[${i}].poller`);
    if (w.issuedAt !== undefined && !isDate(w.issuedAt)) throw new MalformedClaimError(claimId, `op.writes[${i}].issuedAt`);
    if (w.resolvedAt !== undefined && !isDate(w.resolvedAt)) throw new MalformedClaimError(claimId, `op.writes[${i}].resolvedAt`);
    if (w.throttled !== undefined && typeof w.throttled !== 'boolean') throw new MalformedClaimError(claimId, `op.writes[${i}].throttled`);
    if (w.answer !== undefined && (!isRecord(w.answer) || (w.answer.status !== undefined && !isNonNegInt(w.answer.status)) || (w.answer.reason !== undefined && !isNonEmpty(w.answer.reason)))) {
      throw new MalformedClaimError(claimId, `op.writes[${i}].answer`);
    }
    if (w.state === 'resolved-settled' && (w.evidence === undefined || w.evidence === null || !isDate(w.resolvedAt))) {
      throw new MalformedClaimError(claimId, `op.writes[${i}] is resolved-settled without evidence / resolvedAt`);
    }
    return w as unknown as LedgerWrite;
  });
}

function parseOp(claimId: string, raw: unknown): OpRecord {
  if (!isRecord(raw)) throw new MalformedClaimError(claimId, 'op is not an object');
  if (!isNonEmpty(raw.id)) throw new MalformedClaimError(claimId, 'op.id');
  if (!OP_REQUESTS.includes(raw.request as OpRequest)) throw new MalformedClaimError(claimId, 'op.request');
  if (raw.kind !== undefined && !OP_KINDS.includes(raw.kind as OpKind)) throw new MalformedClaimError(claimId, 'op.kind');
  if (!isNonEmpty(raw.attempt)) throw new MalformedClaimError(claimId, 'op.attempt');
  if (!isNonNegInt(raw.step)) throw new MalformedClaimError(claimId, 'op.step');
  if (!OP_PHASES.includes(raw.phase as OpPhase)) throw new MalformedClaimError(claimId, 'op.phase');
  if (!isDate(raw.startedAt) || !isDate(raw.renewedAt) || !isDate(raw.maxAgeAt)) throw new MalformedClaimError(claimId, 'op timestamps');
  if (!isNonEmpty(raw.actor)) throw new MalformedClaimError(claimId, 'op.actor');
  if (!isRecord(raw.target)) throw new MalformedClaimError(claimId, 'op.target');
  if (!isRecord(raw.prior) || !['absent', 'unclaimed', 'released', 'confirmed'].includes(raw.prior.state as string)) {
    throw new MalformedClaimError(claimId, 'op.prior');
  }
  return { ...(raw as unknown as OpRecord), writes: parseWrites(claimId, raw.writes) };
}

function parseReceipts(claimId: string, raw: unknown): Receipt[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new MalformedClaimError(claimId, 'receipts is not an array');
  return raw.map((r, i) => {
    if (!isRecord(r) || !isNonEmpty(r.opId) || !OP_REQUESTS.includes(r.request as OpRequest) || !isNonEmpty(r.outcome) || !isDate(r.finishedAt)) {
      throw new MalformedClaimError(claimId, `receipts[${i}]`);
    }
    return r as unknown as Receipt;
  });
}

/**
 * Read a stored `vm_claims` document as a `ClaimView`.
 *
 * LEGACY (§13.6.1). `confirmed` without `gen` → a confirmed view, `gen: 0`. `pending` / `adopting` (no `op`) → "an
 * unfinished `adopt` whose phase is unknown and whose ledger is empty"; because a legacy document carries no write
 * record, its possible claim write is "treated as `unknown` from its `claimedAt`" — expressed here as ONE synthetic
 * `unknown` ledger entry (`issueBy` = `claimedAt`). That entry is what makes the dispatch answer "a change to this VM's
 * tags is not yet confirmed" until D1's quiet window has passed, and it is a VIEW only: nothing is written back.
 * The lease of the synthetic operation is `claimedAt` (the legacy field means "last renewal or the write time").
 *
 * Fail closed: every field the dispatch relies on is checked, and a document that cannot be read throws
 * `MalformedClaimError` instead of being guessed at.
 */
export function normalizeClaim(raw: unknown): ClaimView {
  if (!isRecord(raw)) throw new MalformedClaimError('<unknown>', 'not an object');
  const id = raw._id;
  if (!isNonEmpty(id)) throw new MalformedClaimError('<unknown>', '_id');
  if (!isNonEmpty(raw.orgId)) throw new MalformedClaimError(id, 'orgId');
  if (!isNonEmpty(raw.nonce)) throw new MalformedClaimError(id, 'nonce');
  if (!isDate(raw.claimedAt)) throw new MalformedClaimError(id, 'claimedAt');
  if (raw.accountId !== undefined && typeof raw.accountId !== 'string') throw new MalformedClaimError(id, 'accountId');
  const state = raw.state;
  const base = { _id: id, orgId: raw.orgId, accountId: raw.accountId as string | undefined, nonce: raw.nonce, claimedAt: raw.claimedAt };

  if (state === 'pending' || state === 'adopting') {
    if (raw.op !== undefined || raw.gen !== undefined) throw new MalformedClaimError(id, `legacy state '${state}' carries op/gen`);
    if (!isNonEmpty(raw.accountId)) throw new MalformedClaimError(id, 'accountId');
    const azure = azureRefFromId(id);
    if (!azure) throw new MalformedClaimError(id, '_id is not a canonical VM ARM id');
    const op: OpRecord = {
      id: `legacy:${raw.nonce}`, request: 'adopt', attempt: raw.nonce, step: 0, phase: 'legacy-unknown',
      startedAt: raw.claimedAt, renewedAt: raw.claimedAt, maxAgeAt: maxAgeFor(raw.claimedAt),
      actor: 'legacy', target: {},
      // 'adopting' was the lease taken over a previously confirmed document; 'pending' was a fresh claim
      prior: state === 'adopting'
        ? { state: 'confirmed', orgId: raw.orgId, accountId: raw.accountId, nonce: raw.nonce, claimedAt: raw.claimedAt }
        : { state: 'absent' },
      writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: id, intent: {}, state: 'unknown', issueBy: raw.claimedAt, issuedAt: raw.claimedAt }],
    };
    return { ...base, gen: 0, state: 'op', azure, op, receipts: [], legacy: true };
  }

  if (state === 'confirmed' && raw.gen === undefined) {
    if (raw.op !== undefined) throw new MalformedClaimError(id, "legacy 'confirmed' carries op");
    if (!isNonEmpty(raw.accountId)) throw new MalformedClaimError(id, 'accountId');
    const azure = azureRefFromId(id);
    if (!azure) throw new MalformedClaimError(id, '_id is not a canonical VM ARM id');
    return { ...base, gen: 0, state: 'confirmed', azure, receipts: [], legacy: true };
  }

  if (state !== 'unclaimed' && state !== 'confirmed' && state !== 'op' && state !== 'released') {
    throw new MalformedClaimError(id, `state '${String(state)}'`);
  }
  if (!isNonNegInt(raw.gen)) throw new MalformedClaimError(id, 'gen');
  if (!isRecord(raw.azure) || !isNonEmpty(raw.azure.resourceId)) throw new MalformedClaimError(id, 'azure');
  if ((state === 'confirmed' || state === 'op') && !isNonEmpty(raw.accountId)) throw new MalformedClaimError(id, 'accountId');
  if ((state === 'op') !== (raw.op !== undefined)) throw new MalformedClaimError(id, state === 'op' ? 'state op without op' : `op present in state '${state}'`);
  return {
    ...base, gen: raw.gen, state, azure: raw.azure as unknown as AzureRef,
    op: raw.op === undefined ? undefined : parseOp(id, raw.op),
    receipts: parseReceipts(id, raw.receipts),
    releasedAt: isDate(raw.releasedAt) ? raw.releasedAt : undefined,
    lastObservedAt: isDate(raw.lastObservedAt) ? raw.lastObservedAt : undefined,
    legacy: false,
  };
}

// ── acceptance dispatch (§13.6.1) ───────────────────────────────────────────────────────────────────────────────────

export interface AcceptanceInput {
  /** The registry document as read (`null` = absent). Raw documents are normalised by the caller via `normalizeClaim`. */
  doc: ClaimView | null;
  request: OpRequest;
  orgId: string;
  now: Date;
}

export type Acceptance =
  /** Insert (absent) or CAS (from `confirmed` / `released` / `unclaimed`) a new operation; `gen + 1`. */
  | { action: 'start'; prior: PriorShape; observed: ClaimView | null }
  /** Same organization, same request, stale or ended attempt, no unresolved write: new attempt, same operation id. */
  | { action: 'takeover'; observed: ClaimView & { op: OpRecord } }
  /** 409 "a ‹request› is in progress", with the operation id. */
  | { action: 'in-progress'; operationId: string; request: OpRequest }
  /** 409 "an unfinished ‹request› must be finished first", with the operation id. */
  | { action: 'other-kind'; operationId: string; heldRequest: OpRequest }
  /** 409 "a change to this VM's tags is not yet confirmed"; `resolvableAt` = when D1's quiet window ends for the latest write. */
  | { action: 'unresolved-write'; operationId: string; resolvableAt: Date | null }
  /** Another organization holds the VM. Carries nothing about it (§13.9: no organization id, name or count). */
  | { action: 'refused-other-org' };

/** What a `PriorShape` records about a document an operation is about to replace. */
export function capturePrior(doc: ClaimView | null): PriorShape {
  if (!doc) return { state: 'absent' };
  switch (doc.state) {
    case 'unclaimed':
      return { state: 'unclaimed', orgId: doc.orgId, accountId: doc.accountId, lastObservedAt: doc.lastObservedAt, nonce: doc.nonce, claimedAt: doc.claimedAt };
    case 'released':
      return { state: 'released', orgId: doc.orgId, accountId: doc.accountId, releasedAt: doc.releasedAt, nonce: doc.nonce, claimedAt: doc.claimedAt };
    case 'confirmed':
      return { state: 'confirmed', orgId: doc.orgId, accountId: doc.accountId as string, nonce: doc.nonce, claimedAt: doc.claimedAt };
    case 'op':
      // An operation never starts on top of another operation: the dispatch routes that to takeover / 409.
      throw new Error('capturePrior: a document in state op has no prior shape to capture');
  }
}

/**
 * The §13.6.1 table as a function of the current document, the request kind, the asking organization and the time.
 * It decides on the REGISTRY DOCUMENT ALONE, before anything about Azure is read.
 *
 *   absent · unclaimed · released        → start (any organization, any request)
 *   confirmed, owner O                   → start
 *   confirmed, another organization      → refused-other-org
 *   op of another organization           → refused-other-org
 *   op of O, live lease                  → in-progress                   (even with a write in flight: an attempt runs)
 *   op of O, stale or ended attempt:
 *       an issuing / unknown write       → unresolved-write              (whatever the request; an `accepted` poller
 *                                                                          does NOT block: the takeover resumes it first)
 *       none, same request               → takeover                      (an adopt takes over an adopt whatever op.kind)
 *       none, other request              → other-kind
 */
export function dispatchAcceptance({ doc, request, orgId, now }: AcceptanceInput): Acceptance {
  if (!doc) return { action: 'start', prior: { state: 'absent' }, observed: null };
  switch (doc.state) {
    case 'unclaimed':
    case 'released':
      return { action: 'start', prior: capturePrior(doc), observed: doc };
    case 'confirmed':
      return doc.orgId === orgId ? { action: 'start', prior: capturePrior(doc), observed: doc } : { action: 'refused-other-org' };
    case 'op': {
      const op = doc.op;
      if (!op) throw new MalformedClaimError(doc._id, 'state op without op');
      if (doc.orgId !== orgId) return { action: 'refused-other-org' };
      if (leaseIsLive(op, now)) return { action: 'in-progress', operationId: op.id, request: op.request };
      if (hasTakeoverBlockingWrite(op)) {
        const ends = op.writes.filter(blocksTakeover).map((w) => quietWindowEndsAt(w).getTime());
        return { action: 'unresolved-write', operationId: op.id, resolvableAt: ends.length ? new Date(Math.max(...ends)) : null };
      }
      if (op.request !== request) return { action: 'other-kind', operationId: op.id, heldRequest: op.request };
      return { action: 'takeover', observed: { ...doc, op } };
    }
  }
}

/** A retry that names a finished operation id gets its receipt instead of starting a new operation (§13.6.5). */
export function receiptFor(doc: Pick<ClaimView, 'receipts'> | null, operationId: string): Receipt | null {
  return doc?.receipts.find((r) => r.opId === operationId) ?? null;
}

// ── receipts, operation construction, compensation ──────────────────────────────────────────────────────────────────

/** Append a receipt, keeping the last `RECEIPTS_KEPT`. The repository's pipeline expression computes the same thing. */
export function pushReceipt(receipts: readonly Receipt[], receipt: Receipt): Receipt[] {
  return [...receipts, receipt].slice(-RECEIPTS_KEPT);
}

export interface NewOpInput {
  opId: string;
  request: OpRequest;
  attempt: string;
  actor: string;
  target?: OpRecord['target'];
  admissionId?: string;
  prior: PriorShape;
  now: Date;
}

/** The `op` of a freshly accepted operation: step 0, phase `accepted`, empty ledger, `maxAgeAt` = start + 30 min. */
export function buildOp(i: NewOpInput): OpRecord {
  if (!isNonEmpty(i.opId) || !isNonEmpty(i.attempt) || i.attempt === 'none') throw new Error('buildOp: opId and a real attempt id are required');
  if (!isNonEmpty(i.actor)) throw new Error('buildOp: actor is required');
  return {
    id: i.opId, request: i.request, attempt: i.attempt, step: 0, phase: 'accepted',
    startedAt: i.now, renewedAt: i.now, maxAgeAt: maxAgeFor(i.now),
    actor: i.actor, target: i.target ?? {}, ...(i.admissionId ? { admissionId: i.admissionId } : {}),
    prior: i.prior, writes: [],
  };
}

/**
 * The `failed` edge (§13.6.1): "restores the document to its prior shape (absent / unclaimed / released /
 * confirmed, recorded at acceptance as `op.prior`)". Returns the restoration as data; the repository applies it in one
 * fenced step together with the receipt. `absent` removes the claim; the repository archives the failure
 * receipt in the executing organization's bounded archive in that same transaction.
 */
export type Compensation =
  | { remove: true }
  | { remove: false; set: Record<string, unknown>; unset: string[] };

export function compensationFor(prior: PriorShape): Compensation {
  switch (prior.state) {
    case 'absent':
      return { remove: true };
    case 'unclaimed':
      return {
        remove: false, unset: ['op', ...(prior.accountId === undefined ? ['accountId'] : []), ...(prior.lastObservedAt === undefined ? ['lastObservedAt'] : [])],
        set: { state: 'unclaimed', orgId: prior.orgId, nonce: prior.nonce, claimedAt: prior.claimedAt,
          ...(prior.accountId === undefined ? {} : { accountId: prior.accountId }),
          ...(prior.lastObservedAt === undefined ? {} : { lastObservedAt: prior.lastObservedAt }) },
      };
    case 'released':
      return {
        remove: false, unset: ['op', ...(prior.accountId === undefined ? ['accountId'] : []), ...(prior.releasedAt === undefined ? ['releasedAt'] : [])],
        set: { state: 'released', orgId: prior.orgId, nonce: prior.nonce, claimedAt: prior.claimedAt,
          ...(prior.accountId === undefined ? {} : { accountId: prior.accountId }),
          ...(prior.releasedAt === undefined ? {} : { releasedAt: prior.releasedAt }) },
      };
    case 'confirmed':
      return { remove: false, unset: ['op'], set: { state: 'confirmed', orgId: prior.orgId, accountId: prior.accountId, nonce: prior.nonce, claimedAt: prior.claimedAt } };
  }
}
