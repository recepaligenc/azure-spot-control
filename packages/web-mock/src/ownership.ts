// Ownership-operation mocks (design/MULTI-TENANT-DESIGN.md §13.6.1, §13.13 AC12, §14.5): the answers a box's re-adopt and
// release give while the registry holds an unfinished operation, and the tag-drift recovery's refusals. PARITY with the api:
//  · the refusal words and the condition each reason failed are COPIES of `REFUSAL_WORDS` / `CONDITION_OF`
//    (packages/api/src/org/ownership/recovery-proof.ts) — the web package cannot import the api, so a kept parity test
//    (web/src/mock-layer.test.ts) reads that file and fails when a word or a condition drifts;
//  · the 409 dispatch mirrors `OwnershipOperationsService.begin` (running → in-progress · unconfirmed write → write-unconfirmed ·
//    an unfinished operation of ANOTHER kind → other-kind · an unfinished one of the SAME kind → resumed, no conflict).
// Plain data only: nothing here names an organization, a count, an account or a tag value (§13.9).
import type {
  OwnershipReceiptV1, OwnershipConflictBodyV1, OwnershipOperationRequestV1, OwnershipOperationViewV1, ReadoptRefusalBodyV1, ReadoptRefusalReasonV1,
} from '@idlezero/contracts';
import type { Scenario } from './scenarios';

/** Every reason the proof can refuse a re-adopt for (the ambiguity refusal keeps its own `ownership-ambiguous` code). */
export const READOPT_REFUSAL_REASONS: readonly ReadoptRefusalReasonV1[] = [
  'record-mismatch', 'name-prefix', 'no-instance-id', 'instance-unreadable', 'machine-replaced',
  'other-owner', 'out-of-scope', 'kind-mismatch', 'stray-spelling', 'shape-unsupported',
];

export type RecoveryReason = ReadoptRefusalReasonV1 | 'ambiguous';

/** COPY of the api's `REFUSAL_WORDS` (§14.5) — the words the admin reads. None names an organization, a count, an account or a tag value. */
export const REFUSAL_WORDS: Record<RecoveryReason, string> = {
  'record-mismatch': 'this box record does not match the machine at this address in this account — nothing was changed',
  'name-prefix': "the machine's name no longer matches this organization's naming rule — nothing was changed",
  'no-instance-id': 'this box left management before the app recorded which machine it is — restore its tags in Azure',
  'instance-unreadable': 'the app could not read which machine this is right now — try again shortly',
  'machine-replaced': 'a different machine now lives at this address — the record follows the new one',
  ambiguous: 'the app cannot decide who owns this machine — contact support',
  'other-owner': 'another organization or tool owns this machine now',
  'out-of-scope': "not visible in this account's declared resource-group scope",
  'kind-mismatch': "the machine's kind no longer matches the record",
  'stray-spelling': 'an ownership tag on this machine is spelled in a different letter case — remove it in Azure, then re-adopt',
  'shape-unsupported': 'the tags on this machine are not in a shape the app can restore on its own — restore them in Azure',
};

/** COPY of the api's `CONDITION_OF`: which of the proof's seven conditions each reason failed (the audit row names it). */
export const CONDITION_OF: Record<RecoveryReason, number> = {
  'record-mismatch': 1, 'name-prefix': 1,
  'no-instance-id': 2, 'instance-unreadable': 2, 'machine-replaced': 2,
  ambiguous: 3, 'other-owner': 4, 'out-of-scope': 5, 'kind-mismatch': 6, 'stray-spelling': 7, 'shape-unsupported': 7,
};

/** The `drift-refused-<reason>` scenario of a reason, and back. */
export const REFUSAL_SCENARIO_PREFIX = 'drift-refused-';
export const refusalScenarioOf = (reason: ReadoptRefusalReasonV1): `drift-refused-${ReadoptRefusalReasonV1}` => `${REFUSAL_SCENARIO_PREFIX}${reason}`;
export function refusalReasonOf(sc: Scenario): ReadoptRefusalReasonV1 | null {
  if (!sc.startsWith(REFUSAL_SCENARIO_PREFIX)) return null;
  const reason = sc.slice(REFUSAL_SCENARIO_PREFIX.length);
  return (READOPT_REFUSAL_REASONS as readonly string[]).includes(reason) ? (reason as ReadoptRefusalReasonV1) : null;
}

export const refusalBody = (reason: ReadoptRefusalReasonV1): ReadoptRefusalBodyV1 =>
  ({ statusCode: 409, message: REFUSAL_WORDS[reason], code: 'readopt-refused', reason });
export const AMBIGUOUS_BODY = { statusCode: 409, message: REFUSAL_WORDS.ambiguous, code: 'ownership-ambiguous' } as const;

// ── operation ids (26 Crockford characters, as the api's `newOperationId`) ──────────────────────────────────────────────
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let opCounter = 0;
export function newMockOperationId(): string {
  opCounter += 1;
  return `01HZX3K9R5WQ4T8V2B6N7M0P${CROCKFORD[(opCounter >> 5) % 32]}${CROCKFORD[opCounter % 32]}`;
}

// ── the registry's unfinished operations, per box (what the box detail's `ownershipOperation` projects) ─────────────────
const ops = new Map<string, OwnershipOperationViewV1>();
const receipts = new Map<string, OwnershipReceiptV1[]>();
export function rememberOwnershipReceipt(key: string, sc: Scenario, receipt: OwnershipReceiptV1): OwnershipReceiptV1 {
  sync(sc);
  receipts.set(key, [...(receipts.get(key) ?? []), receipt].slice(-5));
  return receipt;
}
export function ownershipReceiptFor(key: string, operationId: string, request: OwnershipOperationRequestV1, sc: Scenario): OwnershipReceiptV1 | undefined {
  sync(sc);
  return receipts.get(key)?.find(r => r.operationId === operationId && r.request === request);
}
export function finishReadopt(vmId: string, sc: Scenario): OwnershipReceiptV1 {
  const held = ownershipViewFor(vmId, sc);
  const receipt = rememberOwnershipReceipt(vmId, sc, { operationId: held?.operationId ?? newMockOperationId(), request: 'readopt', outcome: 're-adopted' });
  clearOwnershipOp(vmId, sc);
  return receipt;
}
export function finishRelease(vmId: string, sc: Scenario): OwnershipReceiptV1 {
  const held = ownershipViewFor(vmId, sc);
  const receipt = rememberOwnershipReceipt(vmId, sc, { operationId: held?.operationId ?? newMockOperationId(), request: 'release', outcome: 'released' });
  clearOwnershipOp(vmId, sc);
  return receipt;
}
let seededFor: Scenario | null = null;
const UNCONFIRMED_WINDOW_MS = 10 * 60_000; // D1 = SETTLE: the earliest time the app may resolve an unconfirmed write

/** The scenarios that start with an operation already held, and on which box (view scenarios, §4.0 every state demoable). */
function seed(sc: Scenario): void {
  ops.clear(); receipts.clear();
  const now = Date.now();
  if (sc === 'ownership-running') ops.set('vm1', { v: 1, operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', request: 'release', state: 'running', phase: 'tag-issued', resolvableAt: null });
  if (sc === 'ownership-unconfirmed') ops.set('vm1', { v: 1, operationId: '01HZX3K9R5WQ4T8V2B6N7M0P2E', request: 'release', state: 'change-unconfirmed', phase: 'tag-issued', resolvableAt: new Date(now + UNCONFIRMED_WINDOW_MS).toISOString() });
  if (sc === 'ownership-unfinished') ops.set('vm4', { v: 1, operationId: '01HZX3K9R5WQ4T8V2B6N7M0P3F', request: 'readopt', state: 'unfinished', phase: 'children', resolvableAt: null });
}
/** A scenario switch re-seeds (a held operation of one scenario never leaks into the next). */
function sync(sc: Scenario): void {
  if (seededFor === sc) return;
  seededFor = sc;
  seed(sc);
}

export function ownershipViewFor(vmId: string, sc: Scenario): OwnershipOperationViewV1 | undefined { sync(sc); return ops.get(vmId); }
export function holdOwnershipOp(vmId: string, sc: Scenario, view: Omit<OwnershipOperationViewV1, 'v' | 'operationId'>): OwnershipOperationViewV1 {
  sync(sc);
  const held: OwnershipOperationViewV1 = { v: 1, operationId: newMockOperationId(), ...view };
  ops.set(vmId, held);
  return held;
}
export function clearOwnershipOp(vmId: string, sc: Scenario): void { sync(sc); ops.delete(vmId); }
export function unconfirmedUntil(): string { return new Date(Date.now() + UNCONFIRMED_WINDOW_MS).toISOString(); }
export function resetOwnershipMock(): void { ops.clear(); receipts.clear(); seededFor = null; opCounter = 0; }

const REQUEST_WORDS: Record<OwnershipOperationRequestV1, string> = { adopt: 'adoption', release: 'release', readopt: 're-adopt' };

/** The api's `unconfirmed()` answer, word for word. */
export function unconfirmedBody(held: { operationId: string; request: OwnershipOperationRequestV1 }, resolvableAt: string | null): OwnershipConflictBodyV1 {
  return {
    statusCode: 409,
    message: resolvableAt
      ? `a change to this VM's tags is not yet confirmed — the app settles it from a fresh read after ${resolvableAt} (operation ${held.operationId})`
      : `a change to this VM's tags is not yet confirmed — retry shortly (operation ${held.operationId})`,
    code: 'ownership-write-unconfirmed', operationId: held.operationId, request: held.request, resolvableAt,
  };
}

/**
 * The 409 a new `requested` operation meets when the box already holds one (§13.6.1's dispatch table), or null when it may
 * proceed — no operation held, or an UNFINISHED one of the same kind (the request resumes it).
 */
export function ownershipConflict(vmId: string, requested: OwnershipOperationRequestV1, sc: Scenario): OwnershipConflictBodyV1 | null {
  const held = ownershipViewFor(vmId, sc);
  if (!held) return null;
  if (held.state === 'running') {
    return { statusCode: 409, message: `${REQUEST_WORDS[held.request]} is in progress for this VM (operation ${held.operationId})`, code: 'ownership-op-in-progress', operationId: held.operationId, request: held.request };
  }
  if (held.state === 'change-unconfirmed') return unconfirmedBody(held, held.resolvableAt);
  if (held.request === requested) return null;
  return {
    statusCode: 409, message: `an unfinished ${REQUEST_WORDS[held.request]} must be finished first (operation ${held.operationId}) — retry it, or ask an org-admin to abandon it`,
    code: 'ownership-op-other-kind', operationId: held.operationId, request: held.request,
  };
}
