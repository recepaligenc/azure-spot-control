/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The input pipeline (design §3.3): a fixed order of total steps. Errors are deterministic — the first failing step
 * wins, and inside a step the first check in the order written here. Nothing positional is ever reported, so
 * permuting the input array cannot change any outcome.
 */
import { classifyAzureLifecycle } from '../event-classify';
import {
  MAX_INSTANT_MS, MAX_OCCURRED_MS, MIN_INSTANT_MS, THIRTY_DAYS_MS, canonicalJson, compareStrings, isPlainObject,
  parseInstant, sha256Hex, toJsonClone,
} from './canonical';
import type {
  Caller, DeriveError, EvidenceKind, GroupIdentity, HealthFacts, OpStatus, OpVerb, OperationFacts, Ownership,
  Priority, RejectReason, WorkerFacts,
} from './types';

export const MAX_RAW_ITEMS = 2000;

/** Roles (design §4.2) — a complete partition of valid items. */
export type Role = 'anchor' | 'recovery' | 'context' | 'attempt' | 'health';

/** A validated, normalized item. Instants are milliseconds; `rank` orders items that share an instant (§4.1). */
export interface NormItem {
  evidenceKey: string;
  ingestSeq: number;
  ingestedMs: number;
  occurredMs: number;
  kind: EvidenceKind;
  ownership: Ownership;
  priority: Priority;
  operation?: OperationFacts;
  health?: HealthFacts;
  worker?: WorkerFacts;
  role: Role;
  rank: number;
}

export interface NormPolicy {
  policyVersion: string;
  mergeGapMs: number;
  healthBeforeOperationMs: number;
  healthBeforeWorkerMs: number;
  healthAfterMs: number;
  latenessMs: number;
  /** normalized reason (trimmed, lower-cased) → confirmed */
  allowList: Map<string, boolean>;
}

export type PipelineOutcome =
  | {
      ok: true;
      groupKey: string;
      identity: GroupIdentity;
      policy: NormPolicy;
      asOfMs: number;
      arrived: NormItem[]; // used items with ingestedAt ≤ asOf, ascending ingestSeq
      notYetArrived: string[];
      conflicts: { evidenceKey: string; usedSeq: number; ignoredSeqs: number[] }[];
      rejected: { id: string; reason: RejectReason }[];
    }
  | { ok: false; error: DeriveError };

const DURATIONS = ['mergeGapMs', 'healthBeforeOperationMs', 'healthBeforeWorkerMs', 'healthAfterMs', 'latenessMs'] as const;
const ITEM_FIELDS = new Set([
  'evidenceKey', 'ingestSeq', 'ingestedAt', 'occurredAt', 'kind', 'ownership', 'priority', 'operation', 'health', 'worker',
]);
const KINDS: readonly EvidenceKind[] = ['operation', 'health', 'worker'];
const OWNERSHIPS: readonly Ownership[] = ['owned', 'mismatch', 'unknown'];
const VERBS: readonly OpVerb[] = ['deallocate', 'powerOff', 'start', 'delete', 'other'];
const STATUSES: readonly OpStatus[] = ['Succeeded', 'Failed', 'other'];
const CALLERS: readonly Caller[] = ['app', 'customer', 'absent'];
const TRANSITIONS: readonly WorkerFacts['transition'][] = ['running->down', 'down->running'];

/**
 * Maintenance / host-failure membership, taken from today's classifier itself (design approval note 3): a non-spot,
 * succeeded deallocate carrying the reason classifies as maintenance or host failure exactly when the reason is in
 * those sets — the spot-preemption branch cannot fire for a regular VM, and an unmatched reason falls through to the
 * caller split. So there is one source for the sets, and event-classify.ts stays unedited.
 */
export function fixedReasonClass(reason: string): 'maintenance' | 'host-failure' | null {
  const kind = classifyAzureLifecycle({
    operation: 'Microsoft.Compute/virtualMachines/deallocate/action',
    status: 'Succeeded',
    resourceHealthReason: reason,
    callerKind: 'unknown',
    vmPriority: 'regular',
    livePowerState: 'deallocated',
  });
  return kind === 'platform-maintenance' ? 'maintenance' : kind === 'host-failure' ? 'host-failure' : null;
}

export function normalizeReason(text: string): string {
  return text.trim().toLowerCase();
}

function fail(error: DeriveError['error'], detail: string): PipelineOutcome {
  return { ok: false, error: { error, detail } };
}

function hasExactKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

/** Role and same-instant rank (§4.1, §4.2): stop op 0 · worker stop 1 · start op 2 · worker recovery 3 · attempt 4 · health 5 · context 6. */
function roleOf(kind: EvidenceKind, op?: OperationFacts, worker?: WorkerFacts): { role: Role; rank: number } {
  if (kind === 'health') return { role: 'health', rank: 5 };
  if (kind === 'worker') return worker!.transition === 'running->down' ? { role: 'anchor', rank: 1 } : { role: 'recovery', rank: 3 };
  if (op!.status !== 'Succeeded') return { role: 'attempt', rank: 4 };
  if (op!.verb === 'deallocate' || op!.verb === 'powerOff') return { role: 'anchor', rank: 0 };
  if (op!.verb === 'start') return { role: 'recovery', rank: 2 };
  return { role: 'context', rank: 6 };
}

type ItemCheck = { ok: true; item: NormItem } | { ok: false; id: string; reason: RejectReason };

function checkItem(raw: unknown): ItemCheck {
  if (!isPlainObject(raw)) return { ok: false, id: sha256Hex(canonicalJson(raw)), reason: 'not-an-object' };
  const key = typeof raw.evidenceKey === 'string' && raw.evidenceKey.length > 0 ? raw.evidenceKey : null;
  const id = key ?? sha256Hex(canonicalJson(raw));
  const reject = (reason: RejectReason): ItemCheck => ({ ok: false, id, reason });

  if (Object.keys(raw).some((k) => !ITEM_FIELDS.has(k))) return reject('unknown-field');
  if (key === null) return reject('bad-evidence-key');
  if (typeof raw.ingestSeq !== 'number' || !Number.isSafeInteger(raw.ingestSeq) || raw.ingestSeq < 1) return reject('bad-ingest-seq');
  const ingested = parseInstant(raw.ingestedAt);
  const occurred = parseInstant(raw.occurredAt);
  if ((!ingested.ok && ingested.reason === 'bad-instant') || (!occurred.ok && occurred.reason === 'bad-instant')) return reject('bad-instant');
  if (!ingested.ok || !occurred.ok || occurred.ms > MAX_OCCURRED_MS) return reject('instant-out-of-range');
  if (!KINDS.includes(raw.kind as EvidenceKind)) return reject('bad-kind');
  const kind = raw.kind as EvidenceKind;
  if (!OWNERSHIPS.includes(raw.ownership as Ownership)) return reject('bad-ownership');
  if (!Object.hasOwn(raw, 'priority') || !(raw.priority === 'spot' || raw.priority === 'regular' || raw.priority === null)) {
    return reject('bad-priority');
  }
  if (KINDS.some((other) => other !== kind && Object.hasOwn(raw, other))) return reject('extra-subobject');

  let operation: OperationFacts | undefined;
  let health: HealthFacts | undefined;
  let worker: WorkerFacts | undefined;
  if (kind === 'operation') {
    const o = raw.operation;
    if (!isPlainObject(o) || !hasExactKeys(o, ['verb', 'status', 'caller'])
      || !VERBS.includes(o.verb as OpVerb) || !STATUSES.includes(o.status as OpStatus) || !CALLERS.includes(o.caller as Caller)) {
      return reject('bad-operation');
    }
    operation = { verb: o.verb as OpVerb, status: o.status as OpStatus, caller: o.caller as Caller };
  } else if (kind === 'health') {
    const h = raw.health;
    const field = (v: unknown) => v === null || typeof v === 'string';
    if (!isPlainObject(h) || !hasExactKeys(h, ['reason', 'reasonType', 'summary']) || !field(h.reason) || !field(h.reasonType) || !field(h.summary)) {
      return reject('bad-health');
    }
    health = { reason: h.reason as string | null, reasonType: h.reasonType as string | null, summary: h.summary as string | null };
  } else {
    const w = raw.worker;
    if (!isPlainObject(w) || !hasExactKeys(w, ['transition']) || !TRANSITIONS.includes(w.transition as WorkerFacts['transition'])) {
      return reject('bad-worker');
    }
    worker = { transition: w.transition as WorkerFacts['transition'] };
  }

  const { role, rank } = roleOf(kind, operation, worker);
  return {
    ok: true,
    item: {
      evidenceKey: key, ingestSeq: raw.ingestSeq, ingestedMs: ingested.ms, occurredMs: occurred.ms,
      kind, ownership: raw.ownership as Ownership, priority: raw.priority as Priority,
      operation, health, worker, role, rank,
    },
  };
}

/** Observation content for deduplication: everything except the delivery metadata (`ingestSeq`, `ingestedAt`). */
function contentOf(item: NormItem): string {
  return canonicalJson({
    evidenceKey: item.evidenceKey, occurredMs: item.occurredMs, kind: item.kind, ownership: item.ownership,
    priority: item.priority, operation: item.operation, health: item.health, worker: item.worker,
  });
}

export function runPipeline(rawInput: unknown, rawPolicy: unknown, rawAsOf: unknown): PipelineOutcome {
  // Step 1 — input domain: copy into plain data; every later step reads only the copy.
  let cloned: { ok: true; value: unknown } | { ok: false };
  try {
    cloned = toJsonClone([rawInput, rawPolicy, rawAsOf]);
  } catch {
    // Only a proxy's reflective trap can throw here (getters are never invoked): that input is not JSON either.
    cloned = { ok: false };
  }
  if (!cloned.ok) return fail('non-json-input', 'the input, policy and asOf must be JSON values without cycles');
  const parts = cloned.value as unknown[];
  const input = parts[0];
  const policy = parts[1];
  const asOf = parts[2];

  // Step 2 — envelope, in the documented order.
  if (!isPlainObject(input) || !isPlainObject(policy) || !Array.isArray(input.items)) {
    return fail('bad-shape', 'input and policy must be objects and input.items an array');
  }
  const asOfParsed = parseInstant(asOf);
  if (!asOfParsed.ok && asOfParsed.reason === 'bad-instant') return fail('bad-asof', 'asOf must be an ISO instant with a zone');
  if (!asOfParsed.ok) return fail('instant-out-of-range', `asOf must lie in years 1970–9999 (${MIN_INSTANT_MS}..${MAX_INSTANT_MS} ms)`);
  for (let i = 0; i < DURATIONS.length; i++) {
    const name = DURATIONS[i];
    const v = policy[name];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > THIRTY_DAYS_MS) {
      return fail('duration-out-of-range', `${name} must be an integer from 0 to ${THIRTY_DAYS_MS} ms`);
    }
  }
  if (typeof policy.policyVersion !== 'string' || policy.policyVersion.trim().length === 0) {
    return fail('bad-policy-version', 'policyVersion must be a non-empty string');
  }
  if (typeof input.groupKey !== 'string' || input.groupKey.length === 0 || input.groupKey.length > 512) {
    return fail('bad-group-key', 'groupKey must be a string of 1–512 characters');
  }
  const ident = input.identity;
  const identityOk = isPlainObject(ident) && (
    (ident.status === 'bound' && hasExactKeys(ident, ['status', 'vmId']) && typeof ident.vmId === 'string' && ident.vmId.length > 0)
    || (ident.status === 'unresolved' && hasExactKeys(ident, ['status', 'reason']) && typeof ident.reason === 'string'));
  if (!identityOk) return fail('bad-identity', "identity must be { status: 'bound', vmId } or { status: 'unresolved', reason }");
  if (!Array.isArray(policy.allowList)) return fail('bad-allow-list', 'allowList must be an array');
  const allowList = new Map<string, boolean>();
  const rawList = policy.allowList as unknown[];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!isPlainObject(entry) || !hasExactKeys(entry, ['reason', 'confirmed']) || typeof entry.reason !== 'string'
      || typeof entry.confirmed !== 'boolean' || normalizeReason(entry.reason).length === 0) {
      return fail('bad-allow-list', 'each allow-list entry must be { reason: non-empty string, confirmed: boolean }');
    }
  }
  // Collect first, then report the smallest conflicting reason, so the diagnostic never depends on entry order (C2-2).
  const confirmations = new Map<string, Set<boolean>>();
  const entries = policy.allowList as { reason: string; confirmed: boolean }[];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const reason = normalizeReason(entry.reason);
    const set = confirmations.get(reason) ?? new Set<boolean>();
    set.add(entry.confirmed);
    confirmations.set(reason, set);
  }
  const conflicting: string[] = [];
  confirmations.forEach((set, reason) => { if (set.size > 1) conflicting.push(reason); });
  conflicting.sort(compareStrings);
  if (conflicting.length > 0) return fail('allow-list-conflict', `"${conflicting[0]}" is listed as both confirmed and unconfirmed`);
  confirmations.forEach((set, reason) => { allowList.set(reason, set.has(true)); });
  const reasons = [...allowList.keys()].sort(compareStrings);
  for (let i = 0; i < reasons.length; i++) {
    if (fixedReasonClass(reasons[i]) !== null) return fail('allow-list-overlaps-fixed-sets', `"${reasons[i]}" is also a maintenance or host-failure reason`);
  }
  if (input.items.length > MAX_RAW_ITEMS) return fail('too-many-items', `${input.items.length} raw items; at most ${MAX_RAW_ITEMS}`);

  // Steps 3–4 — normalize and validate each item.
  const valid: NormItem[] = [];
  const rejected: { id: string; reason: RejectReason }[] = [];
  const rawItems = input.items;
  for (let i = 0; i < rawItems.length; i++) {
    const checked = checkItem(rawItems[i]);
    if (checked.ok) valid.push(checked.item);
    else rejected.push({ id: checked.id, reason: checked.reason });
  }
  rejected.sort((a, b) => compareStrings(a.id, b.id) || compareStrings(a.reason, b.reason));

  // Step 5 — arrival tokens over ALL valid items, before anything is removed. Duplicates are found in a pass of their
  // own FIRST, so the error never depends on where the copies sit in the input (code review C1-1).
  const seqCount = new Map<number, number>();
  for (let i = 0; i < valid.length; i++) seqCount.set(valid[i].ingestSeq, (seqCount.get(valid[i].ingestSeq) ?? 0) + 1);
  const duplicated: number[] = [];
  seqCount.forEach((n, seq) => { if (n > 1) duplicated.push(seq); });
  duplicated.sort((a, b) => a - b);
  if (duplicated.length > 0) return fail('duplicate-ingest-seq', `ingestSeq ${duplicated[0]} is used by more than one valid item`);
  valid.sort((a, b) => a.ingestSeq - b.ingestSeq);
  for (let i = 1; i < valid.length; i++) {
    if (valid[i].ingestedMs < valid[i - 1].ingestedMs) {
      return fail('invalid-arrival-order', `ingestSeq ${valid[i].ingestSeq} arrived before ingestSeq ${valid[i - 1].ingestSeq}`);
    }
  }

  // Step 6 — set aside what has not arrived by asOf.
  const notYet = new Set<string>();
  const arrivedAll: NormItem[] = [];
  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    if (item.ingestedMs > asOfParsed.ms) notYet.add(item.evidenceKey);
    else arrivedAll.push(item);
  }

  // Step 7 — dedupe arrived items by evidenceKey (smallest ingestSeq is used).
  const byKey = new Map<string, NormItem[]>();
  for (let i = 0; i < arrivedAll.length; i++) {
    const item = arrivedAll[i];
    const copies = byKey.get(item.evidenceKey);
    if (copies) copies.push(item);
    else byKey.set(item.evidenceKey, [item]);
  }
  const arrived: NormItem[] = [];
  const conflicts: { evidenceKey: string; usedSeq: number; ignoredSeqs: number[] }[] = [];
  byKey.forEach((copies, evidenceKey) => {
    const used = copies[0]; // arrivedAll is ascending by ingestSeq
    arrived.push(used);
    const content = contentOf(used);
    if (copies.slice(1).some((c) => contentOf(c) !== content)) {
      conflicts.push({ evidenceKey, usedSeq: used.ingestSeq, ignoredSeqs: copies.slice(1).map((c) => c.ingestSeq) });
    }
  });
  arrived.sort((a, b) => a.ingestSeq - b.ingestSeq);
  conflicts.sort((a, b) => compareStrings(a.evidenceKey, b.evidenceKey));

  return {
    ok: true,
    groupKey: input.groupKey,
    identity: ident as GroupIdentity,
    policy: {
      policyVersion: policy.policyVersion,
      mergeGapMs: policy.mergeGapMs as number,
      healthBeforeOperationMs: policy.healthBeforeOperationMs as number,
      healthBeforeWorkerMs: policy.healthBeforeWorkerMs as number,
      healthAfterMs: policy.healthAfterMs as number,
      latenessMs: policy.latenessMs as number,
      allowList,
    },
    asOfMs: asOfParsed.ms,
    arrived,
    notYetArrived: [...notYet].sort(compareStrings),
    conflicts,
    rejected,
  };
}
