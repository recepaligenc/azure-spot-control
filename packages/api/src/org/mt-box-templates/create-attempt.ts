import { HttpStatus } from '@nestjs/common';
import type { CreateAttemptLeftoverV1, CreateAttemptResolvedByV1, CreateAttemptStatusResolvedV1 } from '@idlezero/contracts';
import type {
  AttemptRowView, CreateProgress, CreateResourceKind, CreateTombstoneDoc, IntendedResource, OperationRecord, RequestedManifest,
} from './box-template.types';

/**
 * THE CREATE-ATTEMPT STATE MACHINE (design/BOX-TEMPLATES-DESIGN.md §3.2 + the §5 transition table), as pure functions.
 *
 * Every decision the create path, the reaper and the status route make about an attempt is a function here, so each row
 * of §5 is a test of one function rather than a timing experiment. The I/O (the rows, the Azure reads) is injected by the
 * callers (`CreateAttemptsService`, and in T4 the create path and the reaper).
 */

// ── codes the replay answers carry ───────────────────────────────────────────────────────────────────────────────────
// The eight attempt/disk codes live in @idlezero/contracts (BOX_TEMPLATE_ERROR_CODES). These four are named in design §3.2 but
// are not in that list (see the T3 report, question 2).
export const REQUEST_ID_REUSED = 'REQUEST_ID_REUSED';
export const TEMPLATE_NAME_TAKEN = 'TEMPLATE_NAME_TAKEN';
export const CREATE_FAILED_SAFELY = 'CREATE_FAILED_SAFELY';

export const PENDING_PREFIX = 'pending:';

// ── the manifest: what a request asks for, and what a landed box must therefore have ───────────────────────────────
/** The keys a landed box must have VERIFIED for the request to count as complete (R4-02). */
export function requiredKeys(requested: RequestedManifest): CreateResourceKind[] {
  const keys: CreateResourceKind[] = ['vm', 'nic', 'os-disk'];
  if (requested.publicIp) keys.push('public-ip', 'nsg');
  if (requested.dataDisk.kind !== 'none') keys.push('data-disk');
  return keys;
}

export interface HandOverVerdict {
  complete: boolean;
  /** Requested or intended resources with no read-back. */
  missing: CreateResourceKind[];
}

/**
 * Hand-over (reconcile:959): compare `verified[]` against EVERY resource the request asked for AND every resource the
 * provisioner reached (intended). Missing any → `landed-incomplete` (the box is usable; replay 409; the reference is NOT
 * consumed; the hold is KEPT until a VM read settles it — R4-01/R4-02).
 */
export function handOverVerdict(progress: Pick<CreateProgress, 'requested' | 'intended' | 'verified'>): HandOverVerdict {
  const want = new Set<CreateResourceKind>([...requiredKeys(progress.requested), ...progress.intended.map((i) => i.key)]);
  const have = new Set(progress.verified.map((v) => v.key));
  const missing = [...want].filter((k) => !have.has(k));
  return { complete: missing.length === 0, missing };
}

// ── proof of (non-)existence ─────────────────────────────────────────────────────────────────────────────────────────
export type OperationReading = 'InProgress' | 'Succeeded' | 'Failed' | 'Canceled' | 'unreadable';
export type ResourceReading = 'present' | 'absent' | 'unreadable';

/** What the recovery reads from Azure. Both reads are identity-bound by the implementation (the resource's id/instance). */
export interface AzureEvidence {
  readOperation(url: string, operation?: OperationRecord, resource?: IntendedResource, progress?: Pick<CreateProgress, 'binding' | 'intended'>): Promise<OperationReading>;
  readResource(resource: IntendedResource): Promise<ResourceReading>;
}

/**
 * How one intended resource stands after recovery looked at it.
 *  - `removed`          our compensation delete reached a terminal operation and a later read shows it gone;
 *  - `proven-absent`    its create operation is terminal and a read AFTER that shows it absent — nothing more can land;
 *  - `leftover`         a read shows it present (Azure documents failed provisioning that leaves the resource);
 *  - `pending`          a recorded operation is not terminal yet — the resource may still appear;
 *  - `unconfirmed`      no operation was recorded and no read shows it: absence alone is NEVER proof (R5-02); only the
 *                       audited operator action closes it, never time;
 *  - `unknown`          Azure could not be read.
 */
export type ResolvedState = 'removed' | 'proven-absent' | 'leftover' | 'pending' | 'unconfirmed' | 'unknown';

const TERMINAL = new Set<OperationReading>(['Succeeded', 'Failed', 'Canceled']);

export interface ResolvedResource {
  resource: IntendedResource;
  state: ResolvedState;
}

/**
 * Resolve ONE intended resource by evidence (R5-02/R6-02/R7-02). The two rules, enforced by the CALL ORDER here:
 *  - a resource read as absent resolves NOTHING without terminal operation evidence;
 *  - a terminal operation resolves NOTHING without an identity-bound read made AFTER it was observed terminal.
 */
export async function resolveIntended(
  resource: IntendedResource,
  operations: readonly OperationRecord[],
  evidence: AzureEvidence,
  progress?: Pick<CreateProgress, 'binding' | 'intended'>,
): Promise<ResolvedResource> {
  const mine = operations.filter((o) => o.key === resource.key);
  for (const op of mine) {
    const state = await evidence.readOperation(op.url, op, resource, progress);
    if (state === 'unreadable') return { resource, state: 'unknown' };
    if (!TERMINAL.has(state)) return { resource, state: 'pending' };
  }
  // No resource read occurs until EVERY write for this resource is terminal. In particular a completed earlier
  // create/delete cannot hide a later retry, attach, or compensation whose response was lost.
  const after = await evidence.readResource(resource);
  if (after === 'present') return { resource, state: 'leftover' };
  if (after === 'unreadable') return { resource, state: 'unknown' };
  if (!mine.length) return { resource, state: 'unconfirmed' };
  return { resource, state: mine.some((o) => o.purpose === 'delete') ? 'removed' : 'proven-absent' };
}

export async function resolveAll(progress: Pick<CreateProgress, 'intended' | 'operations' | 'binding'>, evidence: AzureEvidence): Promise<ResolvedResource[]> {
  const out: ResolvedResource[] = [];
  for (const r of progress.intended) out.push(await resolveIntended(r, progress.operations, evidence, progress));
  return out;
}

const SETTLED: ReadonlySet<ResolvedState> = new Set<ResolvedState>(['removed', 'proven-absent']);
export const isSettled = (s: ResolvedState): boolean => SETTLED.has(s);

/** The leftovers list for the owner: every resource NOT proven away, by exact id/name. */
export function leftoversOf(resolved: readonly ResolvedResource[]): CreateAttemptLeftoverV1[] {
  return resolved
    .filter((r) => !isSettled(r.state))
    .map((r) => ({
      kind: r.resource.key,
      id: r.resource.id ?? r.resource.name,
      name: r.resource.name,
      status: r.state === 'leftover' ? ('failed' as const) : ('unknown' as const),
    }));
}

export type FailureOutcome =
  | { state: 'failed-safely' }
  | { state: 'compensation-unresolved'; leftovers: CreateAttemptLeftoverV1[] };

/**
 * A non-timeout failure (service:435). `failed-safely` ENDS the browser journal, so it is chosen only when it is true:
 * the provisioner rejected BEFORE its first Azure write (`intended[]` empty), or EVERY intended resource is proven
 * absent-or-removed by operation evidence. Anything else keeps the row `compensation-unresolved` with its leftovers and
 * keeps the admission (§5 rows 3–5).
 */
export function settleFailure(progress: Pick<CreateProgress, 'intended'>, resolved: readonly ResolvedResource[]): FailureOutcome {
  if (progress.intended.length === 0) return { state: 'failed-safely' };
  // a resource that was intended but is missing from `resolved` was not looked at: unproven
  const byKey = new Map(resolved.map((r) => [r.resource.key, r.state] as const));
  const allProven = progress.intended.every((i) => {
    const s = byKey.get(i.key);
    return s !== undefined && isSettled(s);
  });
  if (allProven) return { state: 'failed-safely' };
  const looked = resolved.filter((r) => progress.intended.some((i) => i.key === r.resource.key));
  const notLooked: ResolvedResource[] = progress.intended
    .filter((i) => !byKey.has(i.key))
    .map((resource) => ({ resource, state: 'unknown' as const }));
  return { state: 'compensation-unresolved', leftovers: leftoversOf([...looked, ...notLooked]) };
}

export type ReapVerdict =
  | { action: 'retain-terminal-history' } // every leftover proven: retain failed-safely request binding (§5 row 9)
  | { action: 'keep-unresolved'; leftovers: CreateAttemptLeftoverV1[] };

/** The reaper's decision for a `compensation-unresolved` row (reconcile:913). */
export function decideCompensationReap(progress: Pick<CreateProgress, 'intended'>, resolved: readonly ResolvedResource[]): ReapVerdict {
  const out = settleFailure(progress, resolved);
  return out.state === 'failed-safely' ? { action: 'retain-terminal-history' } : { action: 'keep-unresolved', leftovers: out.leftovers };
}

/**
 * A stale `pending`/`timed-out` row (§5 row 10): the PROJECTION is reaped as today, but its attempt record is NOT lost —
 * it moves to a durable `reaped-unresolved` record carrying every intended identity and operation. When the VM landed as
 * its own discovered row the hand-over resolves it instead (the caller passes `landed`).
 */
export function decideStaleReap(landed: boolean): { action: 'handover' } | { action: 'tombstone-reaped-unresolved' } {
  return landed ? { action: 'handover' } : { action: 'tombstone-reaped-unresolved' };
}

/** A `reaped-unresolved` record resolves when a discovered VM carries the id, or every intended resource is proven away. */
export function reapedRecordResolved(resolved: readonly ResolvedResource[], discovered: boolean): boolean {
  return discovered || (resolved.length > 0 && resolved.every((r) => isSettled(r.state)));
}

// ── replay + status ─────────────────────────────────────────────────────────────────────────────────────────────────
export type ReplayDecision =
  | { action: 'proceed' }
  | { action: 'dedupe'; boxId: string }
  | { action: 'reject'; status: number; body: Record<string, unknown> };

const reject = (code: string, message: string, extra: Record<string, unknown> = {}): ReplayDecision => ({
  action: 'reject', status: HttpStatus.CONFLICT, body: { statusCode: HttpStatus.CONFLICT, code, message, ...extra },
});

const isPendingRow = (row: AttemptRowView): boolean => row.azureId.startsWith(PENDING_PREFIX);

/**
 * `create` with a `requestId`, after authorization and BEFORE the name gate (design §3.2 (1)–(3)). The answers carry NO
 * `attempt: 'none'` marker — a replay is about an attempt that exists, so the client's journal stays open (R4-04).
 */
export function decideReplay(args: { row: AttemptRowView | null; tombstone: CreateTombstoneDoc | null; hash: string }): ReplayDecision {
  const { row, tombstone, hash } = args;
  if (row) {
    if (row.payloadHash !== null && row.payloadHash !== hash) {
      return reject(REQUEST_ID_REUSED, 'this request id was already used for a different request — a new request needs a new id');
    }
    if (row.createState === 'compensation-unresolved') {
      return reject('CREATE_UNRESOLVED', 'an earlier attempt of this create left parts in Azure that are not proven removed', { leftovers: row.createLeftovers });
    }
    if (row.createState === 'landed-incomplete') {
      return reject('CREATE_LANDED_INCOMPLETE', 'the machine exists but something that was asked for is not confirmed yet', { boxId: row._id, missing: row.createLeftovers });
    }
    if (isPendingRow(row)) return reject('CREATE_IN_PROGRESS', 'this create is still being confirmed — it will not start a second machine');
    return { action: 'dedupe', boxId: row._id };
  }
  if (tombstone) {
    if (tombstone.payloadHash !== null && tombstone.payloadHash !== hash) {
      return reject(REQUEST_ID_REUSED, 'this request id was already used for a different request — a new request needs a new id');
    }
    switch (tombstone.state) {
      case 'deleted':
        return reject('CREATE_DELETED', 'the machine this create made was deleted — create another with a new id (a new id is a new machine)');
      case 'reaped-unresolved':
        if (tombstone.resolved) return { action: 'proceed' };
        return reject('CREATE_REAPED', 'this create could not be confirmed and was cleaned up — create another with a new id (a new id is a new machine; if the old attempt still lands it appears as a discovered box)');
      case 'failed-safely': {
        const err = tombstone.error;
        return {
          action: 'reject',
          status: err?.status ?? HttpStatus.CONFLICT,
          body: { ...(err?.body ?? {}), statusCode: err?.status ?? HttpStatus.CONFLICT, code: CREATE_FAILED_SAFELY, state: 'failed-safely' },
        };
      }
    }
  }
  return { action: 'proceed' };
}

/** `GET mt/vms/attempts/:requestId` → the readable state; null = nothing known (the client treats 404 as "not yet reserved"). */
export function attemptStatusOf(requestId: string, row: AttemptRowView | null, tombstone: CreateTombstoneDoc | null): CreateAttemptStatusResolvedV1 | null {
  if (row) {
    if (row.createState === 'compensation-unresolved') {
      return { requestId, state: 'compensation-unresolved', boxId: null, leftovers: row.createLeftovers };
    }
    if (row.createState === 'landed-incomplete') return { requestId, state: 'landed-incomplete', boxId: row._id, leftovers: row.createLeftovers };
    if (isPendingRow(row)) {
      return { requestId, state: row.powerState === 'create-timeout' ? 'timed-out' : 'pending', boxId: null, leftovers: [] };
    }
    return { requestId, state: 'succeeded', boxId: row._id, leftovers: [] };
  }
  if (!tombstone) return null;
  switch (tombstone.state) {
    case 'deleted': return { requestId, state: 'deleted', boxId: tombstone.boxId, leftovers: [] };
    case 'failed-safely': return { requestId, state: 'failed-safely', boxId: null, leftovers: [] };
    case 'reaped-unresolved': {
      const resolvedBy = tombstone.resolved ? resolvedByOf(tombstone) : undefined;
      return {
        requestId,
        state: 'reaped-unresolved',
        boxId: null,
        leftovers: tombstone.resolved ? [] : (tombstone.createProgress?.intended ?? []).map((i) => ({
          kind: i.key, id: i.id ?? i.name, name: i.name, status: 'unknown' as const,
        })),
        ...(resolvedBy ? { resolvedBy } : {}),
      };
    }
  }
}

/** Who closed a resolved `reaped-unresolved` record: the kind of its LAST append (null when it carries none, e.g. an old record). */
function resolvedByOf(t: CreateTombstoneDoc): CreateAttemptResolvedByV1 | undefined {
  const last = t.appends?.[t.appends.length - 1];
  return last ? last.kind : undefined;
}

/** The structured error a `failed-safely` tombstone keeps, reduced to what is safe to replay (no stack, no headers). */
export function safeStoredError(status: number, body: unknown): { status: number; body: Record<string, unknown> } {
  const src = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const keep: Record<string, unknown> = {};
  for (const k of ['message', 'code', 'category', 'step']) if (typeof src[k] === 'string') keep[k] = src[k];
  return { status, body: keep };
}
