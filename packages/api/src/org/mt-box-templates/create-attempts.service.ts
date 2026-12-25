import { landedCompletionRevision } from './landed-completion-revision';
import { ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { BillingAdmissionService } from '../../billing/billing-admission.service';
import type { CreateAttemptLeftoverV1, CreateAttemptStatusResolvedV1, MarkAttemptCheckedResultV1 } from '@idlezero/contracts';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import {
  attemptStatusOf, decideCompensationReap, decideReplay, handOverVerdict, reapedRecordResolved, resolveAll, safeStoredError, settleFailure,
  type AzureEvidence, type ReplayDecision,
} from './create-attempt';
import { CreateProgressRecorder } from './create-progress.recorder';
import { CreateTombstonesRepo } from './create-tombstones.repo';
import { KeptDiskReservation } from './kept-disk-reservation.service';
import type { AttemptRowView, CreateProgress, CreateResourceKind } from './box-template.types';

/** The states a row is "pending" in (the create saga still owns it): mirrors `PENDING_CREATE_STATES` + `create-timeout`. */
const PENDING_ROW = /^pending:/;

/**
 * What the owner reads before "Mark as checked in Azure" and what the audit row records (design §3.2): the action frees only the
 * app's own bookkeeping. One constant — the mock copies it word for word and the web dialog shows the same sentence.
 */
export const CHECKED_IN_AZURE_CONSEQUENCE =
  'The app stops listing this attempt and frees its own bookkeeping. Nothing in Azure changes: any resource you saw there — '
  + 'a VM, a disk, a public IP — stays yours to delete, and a disk or public IP keeps billing until you do.';

/** What the create path's failure handler tells this service about the attempt that just failed. */
export interface FailureInput {
  rowId: string;
  /** The structured error the first submit got — replayed to a second submit of the same id once `failed-safely`. */
  error: { status: number; body: unknown };
  /** The create's kept-disk hold, if it holds one: released and the reference returned ONLY on a proven failure. */
  holdId?: string | null;
}

export type FailureResult =
  | { state: 'failed-safely'; closeAdmission: true }
  | { state: 'compensation-unresolved'; closeAdmission: false; leftovers: CreateAttemptLeftoverV1[] };

/**
 * THE CREATE-ATTEMPT JOURNAL SERVICE (design §3.2 + §5). The VM row IS the attempt record; tombstones remember removed rows.
 * It answers replays and status reads, settles a failure by evidence, applies the hand-over verdict, and keeps the
 * `reaped-unresolved` record. The pure rules are in `create-attempt.ts`; the create path / reaper that call this are T4's.
 */
@Injectable()
export class CreateAttemptsService {
  constructor(
    private readonly orgStore: OrgStore,
    private readonly tombstones: CreateTombstonesRepo,
    private readonly recorder: CreateProgressRecorder,
    private readonly reservation: KeptDiskReservation,
    private readonly audit: MongoAuditRepo,
    private readonly mongo: MongoService,
    private readonly admissions: BillingAdmissionService,
  ) {}

  private vms(ctx: OrgContext) {
    return this.orgStore.for(ctx.orgId).collection('vms');
  }

  /** The attempt row for a request id, in THIS org only. */
  async findRow(ctx: OrgContext, requestId: string): Promise<AttemptRowView | null> {
    const raw = (await this.vms(ctx).findOne({ createRequestId: requestId } as never)) as Record<string, unknown> | null;
    if (!raw) return null;
    if (raw.orgId !== undefined && raw.orgId !== ctx.orgId) throw new Error(`org-isolation invariant violated: a vms doc in org ${ctx.orgId}'s collection carries orgId ${String(raw.orgId)}`);
    return {
      _id: String(raw._id), azureId: String(raw.azureId), accountId: String(raw.accountId), name: String(raw.name), powerState: String(raw.powerState),
      createRequestId: requestId,
      payloadHash: typeof raw.payloadHash === 'string' ? raw.payloadHash : null,
      createState: raw.createState === 'compensation-unresolved' || raw.createState === 'landed-incomplete' ? raw.createState : null,
      createLeftovers: Array.isArray(raw.createLeftovers) ? (raw.createLeftovers as CreateAttemptLeftoverV1[]) : [],
      createProgress: (raw.createProgress as CreateProgress | undefined) ?? null,
      ...(raw.createState === 'landed-incomplete' ? { completionRevision: landedCompletionRevision(raw) } : {}),
      ...(raw.createCompletion ? { completion: raw.createCompletion as import('@idlezero/contracts').CreateAttemptCompletionV1 } : {}),
      fromTemplate: (raw.fromTemplate as AttemptRowView['fromTemplate'] | undefined) ?? null,
    };
  }

  /** The decision for a `create` that carries a request id (design §3.2 (1)–(3)); the caller acts on it. */
  async decideReplay(ctx: OrgContext, requestId: string, hash: string): Promise<ReplayDecision> {
    const row = await this.findRow(ctx, requestId);
    const tombstone = row ? null : await this.tombstones.findByRequestId(ctx, requestId);
    return decideReplay({ row, tombstone, hash });
  }

  /**
   * `proceed` → null; `dedupe` → the existing box id; any rejection → thrown as the 409 (or the replayed first error). The
   * thrown body carries NO `attempt: 'none'` marker: a replay is about an attempt that exists.
   */
  async replayOrThrow(ctx: OrgContext, requestId: string, hash: string): Promise<{ deduplicated: true; boxId: string } | null> {
    const d = await this.decideReplay(ctx, requestId, hash);
    if (d.action === 'proceed') return null;
    if (d.action === 'dedupe') return { deduplicated: true, boxId: d.boxId };
    throw new HttpException(d.body, d.status);
  }

  /** `GET mt/vms/attempts/:requestId`; unknown → 404 (the client treats that as "not yet reserved", never as terminal). */
  async status(ctx: OrgContext, requestId: string): Promise<CreateAttemptStatusResolvedV1> {
    const row = await this.findRow(ctx, requestId);
    const tombstone = row ? null : await this.tombstones.findByRequestId(ctx, requestId);
    const status = attemptStatusOf(requestId, row, tombstone);
    if (!status) throw new NotFoundException('no such create attempt');
    if (row?.completionRevision) status.completionRevision = row.completionRevision;
    const completion = row?.completion;
    if (completion && ['technical-verified', 'operator-attested'].includes(completion.kind)) {
      status.resolvedBy = completion.kind;
      status.completion = { kind: completion.kind, at: completion.at, actorUserId: completion.actorUserId,
        ...(completion.reason ? { reason: completion.reason } : {}), ...(completion.acceptedUnverified ? { acceptedUnverified: completion.acceptedUnverified } : {}) };
    }
    return status;
  }

  /**
   * The audited operator action "Mark as checked in Azure" (design §3.2): the owner looked in Azure and closes THIS org's
   * `reaped-unresolved` record, which then leaves the unresolved list and stops refusing its account's removal. Nothing in Azure is
   * touched. Compare-and-set, so two presses (or a press racing evidence) write ONE append and ONE audit row; an already-closed
   * record answers `already: true` and writes nothing new. Unknown / another org's id → 404; any other kind of attempt → 409.
   */
  async markCheckedByOperator(ctx: OrgContext, requestId: string): Promise<MarkAttemptCheckedResultV1> {
    const tomb = await this.tombstones.findByRequestId(ctx, requestId);
    if (!tomb) {
      // a live attempt row carries the id but is not a cleaned-up record: say so instead of "no such attempt"
      if (await this.findRow(ctx, requestId)) throw new ConflictException('this attempt is still in progress — only a create that was cleaned up before it was confirmed can be marked as checked');
      throw new NotFoundException('no such create attempt');
    }
    if (tomb.state !== 'reaped-unresolved') throw new ConflictException(`this attempt is not waiting for a check (it is ${tomb.state})`);
    if (tomb.resolved) {
      await this.healCheckedAudit(ctx, tomb);
      return { resolved: true, already: true };
    }
    const closed = await this.tombstones.closeIfOpen(ctx, requestId, { at: new Date(), kind: 'operator-checked', detail: CHECKED_IN_AZURE_CONSEQUENCE });
    if (!closed) {
      // lost the race to evidence or another press: it is closed now — report that, write nothing
      const now = await this.tombstones.findByRequestId(ctx, requestId);
      if (now?.state === 'reaped-unresolved' && now.resolved) return { resolved: true, already: true };
      throw new ConflictException('the attempt changed while it was being marked — look again');
    }
    await this.auditChecked(ctx, requestId);
    return { resolved: true, already: false };
  }

  /** One audit row per closed attempt: the id is deterministic per request id, so a replay can never add a second. */
  private auditChecked(ctx: OrgContext, requestId: string): Promise<unknown> {
    return this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'create-attempt-checked-by-operator',
      detail: `create attempt ${requestId} marked as checked in Azure. ${CHECKED_IN_AZURE_CONSEQUENCE}`,
      providerEventId: `create-attempt-checked:${requestId}`,
    });
  }

  /** A crash between the close and its audit row heals on the next press (same deterministic id; a no-op when the row exists). */
  private async healCheckedAudit(ctx: OrgContext, tomb: { requestId: string; appends?: Array<{ kind: string }> }): Promise<void> {
    if (tomb.appends?.[tomb.appends.length - 1]?.kind === 'operator-checked') await this.auditChecked(ctx, tomb.requestId);
  }

  // ── a non-timeout failure ───────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Settle a failed create BY EVIDENCE (service:435, §5 rows 3–5). `failed-safely` only when it is true: the provisioner
   * rejected before its first write, or every intended resource is proven absent-or-removed. Then the row is removed, a
   * `failed-safely` tombstone carries the structured error, the hold is released and the reference returned to `available`.
   * Otherwise the row stays `compensation-unresolved` with its leftovers, the hold stays KEPT, and the admission stays.
   */
  async settleFailedCreate(ctx: OrgContext, input: FailureInput, evidence: AzureEvidence): Promise<FailureResult> {
    let row = await this.rowDoc(ctx, input.rowId);
    if (!row) throw new NotFoundException('create attempt row not found');
    // Record the first failure BEFORE cloud reads; progress may still be appended while they await.
    const identity = { _id: row._id, azureId: row.azureId,
      createRequestId: row.createRequestId === undefined ? { $exists: false } : row.createRequestId,
      payloadHash: row.payloadHash === undefined ? { $exists: false } : row.payloadHash,
      $and: [{ azureId: { $regex: PENDING_ROW } }],
    };
    const pinned = await this.vms(ctx).updateOne(identity as never, [{ $set: {
      createState: 'compensation-unresolved',
      createFailureError: { $ifNull: ['$createFailureError', { $literal: safeStoredError(input.error.status, input.error.body) }] },
    } }] as never);
    if (pinned.matchedCount !== 1) return { state: 'compensation-unresolved', closeAdmission: false, leftovers: [] };
    row = await this.rowDoc(ctx, input.rowId);
    if (!row || row.createState !== 'compensation-unresolved' || typeof row.azureId !== 'string' || !PENDING_ROW.test(row.azureId)) {
      return { state: 'compensation-unresolved', closeAdmission: false, leftovers: [] };
    }
    const progress = (row.createProgress as CreateProgress | undefined) ?? { intended: [], operations: [] } as unknown as CreateProgress;
    const terminal = await this.allOperationsTerminal(progress, evidence);
    const resolved = terminal ? await resolveAll(progress, evidence) : [];
    const outcome = terminal ? settleFailure(progress, resolved) : { state: 'compensation-unresolved' as const, leftovers: progress.intended.map((r) => ({ kind: r.key, id: r.id ?? r.name, name: r.name, status: 'unknown' as const })) };
    if (outcome.state === 'compensation-unresolved') {
      await this.vms(ctx).updateOne(this.pendingSnapshot(row) as never, { $set: { createLeftovers: outcome.leftovers } } as never);
      return { state: 'compensation-unresolved', closeAdmission: false, leftovers: outcome.leftovers };
    }
    const finished = await this.finishProven(ctx, row, input.holdId);
    return finished === 'removed' ? { state: 'failed-safely', closeAdmission: true }
      : { state: 'compensation-unresolved', closeAdmission: false, leftovers: [] };
  }

  /** Every recorded operation must be terminal, even a duplicate or a late one; an unknown intent cannot prove absence. */
  private async allOperationsTerminal(progress: CreateProgress, evidence: AzureEvidence): Promise<boolean> {
    for (const op of progress.operations ?? []) {
      if (!progress.intended.some((r) => r.key === op.key)) return false;
      const state = await evidence.readOperation(op.url, op, progress.intended.find((r) => r.key === op.key), progress);
      if (state !== 'Succeeded' && state !== 'Failed' && state !== 'Canceled') return false;
    }
    return true;
  }

  private pendingSnapshot(row: Record<string, unknown>): Record<string, unknown> {
    return { _id: row._id, azureId: { $regex: PENDING_ROW }, $expr: { $eq: ['$$ROOT', { $literal: row }] } };
  }

  // ── hand-over ───────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * The hand-over verdict (reconcile:959): the fields the LANDED row receives in the same transaction that removes the
   * reservation (`createRequestId`, `payloadHash`, `fromTemplate`, `createProgress`, plus `createState: 'landed-incomplete'`
   * and its list when any requested resource is unverified). The caller (T4's `transferCreateIdentity`) merges them into its
   * `$set`. A complete hand-over also settles the kept-disk hold: `reserved → consumed`, hold released. An incomplete one
   * KEEPS the hold and leaves the reference reserved (R4-01).
   */
  async settleHandOver(ctx: OrgContext, reservation: Record<string, unknown>, landedBoxId: string, holdId?: string | null): Promise<{ set: Record<string, unknown>; complete: boolean }> {
    const { set, complete } = this.handOverFields(reservation);
    if (complete && holdId) await this.reservation.settleCreateVerified(ctx, holdId, landedBoxId);
    return { set, complete };
  }

  /**
   * The PURE half of the hand-over: the fields the landed row receives and whether every requested resource was verified. No
   * I/O, so a caller that must write them inside its own transaction (the reaper) can compute them first and settle the hold
   * only AFTER that transaction commits — a hold settled before a transfer that then rolls back would be settled on a lie.
   */
  handOverFields(reservation: Record<string, unknown>): { set: Record<string, unknown>; complete: boolean } {
    const progress = reservation.createProgress as CreateProgress | undefined;
    const set: Record<string, unknown> = {};
    if (typeof reservation.createHoldId === 'string') set.createHoldId = reservation.createHoldId;
    if (typeof reservation.createRequestId === 'string') {
      set.createRequestId = reservation.createRequestId;
      if (typeof reservation.payloadHash === 'string') set.payloadHash = reservation.payloadHash;
      if (reservation.fromTemplate) set.fromTemplate = reservation.fromTemplate;
      if (progress) set.createProgress = progress;
    }
    if (!progress) return { set, complete: true };
    const verdict = handOverVerdict(progress);
    if (!verdict.complete) {
      set.createState = 'landed-incomplete';
      set.createLeftovers = verdict.missing.map((k) => missingItem(k, progress));
      return { set, complete: false };
    }
    return { set, complete: true };
  }

  // ── removal ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** A row carrying a request id is being removed by a delete (mock or real) or an account removal: remember it as `deleted`. */
  async tombstoneDeleted(ctx: OrgContext, row: { _id: string; accountId?: string; name?: string; createRequestId?: string | null; payloadHash?: string | null; fromTemplate?: AttemptRowView['fromTemplate'] }, session?: ClientSession): Promise<void> {
    if (!row.createRequestId) return; // id-less creates behave exactly as today (pinned)
    await this.tombstones.write(ctx, {
      requestId: row.createRequestId, state: 'deleted', payloadHash: row.payloadHash ?? null, accountId: row.accountId ?? null,
      boxName: row.name ?? null, boxId: row._id, error: null, fromTemplate: row.fromTemplate ?? null, createProgress: null,
    }, session);
  }

  // ── the reaper ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Reaper, `compensation-unresolved` row (reconcile:913): read each intended resource's recorded OPERATION to a terminal
   * state and THEN the resource by identity. Proven cleanup atomically retains terminal request history, removes the exact
   * pending snapshot and settles its hold. Same-ID replay stays terminal; a new create requires a new request ID.
   */
  async reapCompensationUnresolved(ctx: OrgContext, rowId: string, evidence: AzureEvidence, holdId?: string | null): Promise<'removed' | 'unresolved'> {
    const row = await this.rowDoc(ctx, rowId);
    if (!row || row.createState !== 'compensation-unresolved') return 'unresolved';
    const progress = (row.createProgress as CreateProgress | undefined) ?? { intended: [], operations: [] } as unknown as CreateProgress;
    if (!await this.allOperationsTerminal(progress, evidence)) return 'unresolved';
    const resolved = await resolveAll(progress, evidence);
    const verdict = decideCompensationReap(progress, resolved);
    if (verdict.action === 'keep-unresolved') {
      await this.vms(ctx).updateOne(this.pendingSnapshot(row) as never, { $set: { createLeftovers: verdict.leftovers } } as never);
      return 'unresolved';
    }
    return this.finishProven(ctx, row, holdId);
  }

  private async finishProven(ctx: OrgContext, row: Record<string, unknown>, holdId?: string | null): Promise<'removed' | 'unresolved'> {
    if (typeof row.azureId !== 'string' || !PENDING_ROW.test(row.azureId)) return 'unresolved';
    await this.orgStore.ensureProvisioned(ctx.orgId); // DDL/indexes must precede the transaction.
    await this.admissions.prepare(ctx.orgId);
    return this.mongo.withTransaction(async (session) => {
      const requestId = typeof row.createRequestId === 'string' ? row.createRequestId : null;
      const existing = requestId ? await this.tombstones.findByRequestId(ctx, requestId, session) : null;
      if (existing && (existing.state !== 'failed-safely' || existing.payloadHash !== strOrNull(row.payloadHash)
          || existing.accountId !== strOrNull(row.accountId))) {
        throw new ConflictException('create attempt history changed — look again');
      }
      const deleted = await this.vms(ctx).deleteOne(this.pendingSnapshot(row) as never, { session });
      if (deleted.deletedCount !== 1) return 'unresolved'; // evidence is stale: no history/hold changes.
      if (requestId && !existing) {
        const stored = row.createFailureError as { status?: unknown; body?: unknown } | undefined;
        const error = stored && Number.isInteger(stored.status) && Number(stored.status) >= 400 && Number(stored.status) <= 599
          ? safeStoredError(Number(stored.status), stored.body)
          : safeStoredError(502, { message: 'The earlier create failed; its resources are now proven removed. Start a new request to retry.' });
        await this.tombstones.write(ctx, {
          requestId, state: 'failed-safely', payloadHash: strOrNull(row.payloadHash), accountId: strOrNull(row.accountId),
          boxName: strOrNull(row.name), boxId: null, error,
          fromTemplate: (row.fromTemplate as AttemptRowView['fromTemplate'] | undefined) ?? null, createProgress: null,
        }, session);
      }
      const held = holdId ?? (typeof row.createHoldId === 'string' ? row.createHoldId : null);
      if (holdId && typeof row.createHoldId === 'string' && holdId !== row.createHoldId) throw new ConflictException('create hold changed — look again');
      if (held) await this.reservation.settleCreateFailedProven(ctx, held, session, { rowId: String(row._id), accountId: strOrNull(row.accountId) });
      await this.admissions.finishResource(ctx.orgId, 'create', String(row._id), 'definitely-not-created', session);
      return 'removed';
    });
  }

  /**
   * Reaper, a stale `pending`/`timed-out` row with no landed VM (§5 row 10, R6-03): the projection is cleaned up as today by
   * the caller, but the attempt record is NOT lost — it moves to a durable `reaped-unresolved` record carrying the request
   * id, payload hash, template and the full progress (every intended identity and operation).
   */
  async recordReaped(ctx: OrgContext, row: { _id: string; accountId?: string; name?: string; createRequestId?: string | null; payloadHash?: string | null; fromTemplate?: AttemptRowView['fromTemplate']; createProgress?: CreateProgress | null }, session?: ClientSession): Promise<boolean> {
    if (!row.createRequestId) return false;
    await this.tombstones.write(ctx, {
      // `boxId` is the reservation row's id — the value the VM would carry as its `spotCreateId` tag — so a box discovered later can be
      // matched to this record (AC16). The status answer still reports `boxId: null` for a reaped attempt (`attemptStatusOf`).
      requestId: row.createRequestId, state: 'reaped-unresolved', payloadHash: row.payloadHash ?? null, accountId: row.accountId ?? null,
      boxName: row.name ?? null, boxId: row._id, error: null, fromTemplate: row.fromTemplate ?? null, createProgress: row.createProgress ?? null,
    }, session);
    return true;
  }

  /** A late fact for a reaped attempt: a late operation result, or the operator's audited "checked in Azure". */
  appendToReaped(ctx: OrgContext, requestId: string, kind: 'operation-result' | 'operator-checked', detail: string): Promise<boolean> {
    return this.tombstones.append(ctx, requestId, { at: new Date(), kind, detail });
  }

  /**
   * Re-judge a reaped record: a discovered VM carrying the id (the hand-over resolves it) or every intended resource proven
   * by operation evidence + identity read closes it; anything else leaves it listed to the owner.
   */
  async resolveReaped(ctx: OrgContext, requestId: string, evidence: AzureEvidence, discoveredBoxId: string | null): Promise<'resolved' | 'unresolved'> {
    const rec = await this.tombstones.findByRequestId(ctx, requestId);
    if (!rec || rec.state !== 'reaped-unresolved') return 'unresolved';
    if (rec.resolved) return 'resolved';
    if (!discoveredBoxId && rec.createProgress && !await this.allOperationsTerminal(rec.createProgress, evidence)) return 'unresolved';
    const resolved = rec.createProgress ? await resolveAll(rec.createProgress, evidence) : [];
    if (!reapedRecordResolved(resolved, discoveredBoxId !== null)) return 'unresolved';
    const closed = await this.tombstones.markResolved(ctx, requestId, {
      at: new Date(), kind: discoveredBoxId ? 'discovered' : 'operation-result',
      detail: discoveredBoxId ? `a discovered box (${discoveredBoxId}) carries this request id` : 'every intended resource is proven absent by operation evidence',
    }, rec);
    return closed ? 'resolved' : 'unresolved';
  }

  private async rowDoc(ctx: OrgContext, rowId: string): Promise<Record<string, unknown> | null> {
    const raw = (await this.vms(ctx).findOne({ _id: rowId } as never)) as Record<string, unknown> | null;
    if (raw && raw.orgId !== undefined && raw.orgId !== ctx.orgId) throw new Error(`org-isolation invariant violated: a vms doc in org ${ctx.orgId}'s collection carries orgId ${String(raw.orgId)}`);
    return raw;
  }
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function missingItem(key: CreateResourceKind, progress: CreateProgress): CreateAttemptLeftoverV1 {
  const i = progress.intended.find((x) => x.key === key);
  return { kind: key, id: i?.id ?? i?.name ?? key, name: i?.name ?? key, status: 'unknown' };
}
