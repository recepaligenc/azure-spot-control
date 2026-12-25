import { ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { CreateFromTemplateV1, ScheduleInput } from '@idlezero/contracts';
import { DATA_DISK_GB, OS_DISK_GB } from '../../../../contracts/src/m12-create-box';
import { MongoService } from '../../mongo/mongo.service';
import type { OrgContext } from '../org.service';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { BoxTemplatesRepo } from './box-templates.repo';
import { BoxTemplatesService } from './box-templates.service';
import type { IntendedResource, KeptDiskHoldDoc, RequestedDataDisk, RequestedManifest, CreateResourceKind } from './box-template.types';
import { CreateAttemptsService, type FailureResult } from './create-attempts.service';
import { CreateEvidenceFactory, awaitedDeleteUrl } from './create-evidence';
import { CreateProgressRecorder, initialProgress } from './create-progress.recorder';
import { CreateTombstonesRepo } from './create-tombstones.repo';
import { KeptDiskHoldsRepo } from './kept-disk-holds.repo';
import { KeptDiskReservation, type FreshDisk } from './kept-disk-reservation.service';
import { payloadHash } from './payload-hash';

/**
 * THE CREATE JOURNEY (design/BOX-TEMPLATES-DESIGN.md §3.2 + §5) as the REAL create path (`MtVmsService.createServer`) uses it.
 *
 * `CreateAttemptsService` holds the pure rules and the row/tombstone I/O; `KeptDiskReservation` holds the hold and the
 * single-use reference. This service is the one seam the create path calls, so `mt-vms.service.ts` keeps its own shape and
 * carries ONE new optional dependency. Nothing here talks to Azure except through `CreateEvidenceFactory` (reads only).
 */

/** The fields of a create request that make up its identity: same id + same hash = the same request. `requestId` is not in it. */
const HASHED_FIELDS = [
  'name', 'accountId', 'region', 'size', 'maxPrice', 'priority', 'confirmOnDemand', 'project', 'sshPublicKey', 'osDiskGb',
  'dataDiskGb', 'existingDataDiskId', 'publicIp', 'sshSourceCidr', 'schedule', 'provisionMode', 'fromTemplate',
  // UI-P1-003 wave 6: part of what was asked for (a retry with another purpose is another request). Absent fields are ignored
  // by the hash, so every request journaled before these existed keeps its hash.
  'environment', 'workloadType',
  // UI-F-005: the idle choice is part of what was asked for too (absent = the org default, ignored by the hash as above).
  'idle',
  // UI-F-008: the wake address asked for (a replay naming another domain is another request; absent is ignored as above).
  'address',
] as const;

/** The replay identity of a create request: the canonical hash of what the client asked for (key order, `undefined` ignored). */
export function createPayloadHash(spec: object): string {
  const picked: Record<string, unknown> = {};
  for (const k of HASHED_FIELDS) {
    const v = (spec as Record<string, unknown>)[k];
    if (v !== undefined) picked[k] = v;
  }
  return payloadHash(picked);
}

/** The data-disk SKU a new data disk is created with (`MtVmProvisioner.liveFlow` → `attachDisk(…, 'Premium_LRS', …)`). */
export const NEW_DATA_DISK_SKU = 'Premium_LRS';

/**
 * The EXPECTED-OUTCOME MANIFEST of a create (F1-02): what the request asked for, normalized, written with the reservation
 * BEFORE any Azure write so recovery and hand-over always know what was asked for, not only what was reached.
 */
export function requestedManifestOf(spec: {
  publicIp?: boolean; dataDiskGb?: number; osDiskGb?: number; existingDataDiskId?: string; existingDataDiskInstanceId?: string;
  schedule?: ScheduleInput; size: string; region: string;
}): RequestedManifest {
  let dataDisk: RequestedDataDisk = { kind: 'none' };
  if (spec.existingDataDiskId) {
    dataDisk = { kind: 'kept', diskId: spec.existingDataDiskId.toLowerCase(), instanceId: spec.existingDataDiskInstanceId ?? '' };
  } else if ((spec.dataDiskGb ?? DATA_DISK_GB.none) > 0) {
    dataDisk = { kind: 'new', sizeGb: spec.dataDiskGb as number, sku: NEW_DATA_DISK_SKU };
  }
  return {
    publicIp: spec.publicIp !== false,
    dataDisk,
    osDiskGb: spec.osDiskGb ?? OS_DISK_GB.default,
    schedule: spec.schedule?.enabled ? spec.schedule : null,
    size: spec.size,
    region: spec.region,
  };
}

/**
 * What the provisioner tells the journal as it goes (design §3.2 R4-05). `intend` is called, and AWAITED, BEFORE each Azure
 * write — if it fails the write is not sent. `verified` after a read-back. `deleted` after the provisioner's own awaited
 * compensation delete returned success: it is the only operation evidence the app can record today (see `create-evidence.ts`).
 */
export interface CreateProgressPort {
  operation?: (keys: CreateResourceKind[], event: import('../../azure/azure-create-operation').CreateWriteEvent) => Promise<void>;
  intend(key: CreateResourceKind, name: string, id: string | null): Promise<void>;
  verified(key: CreateResourceKind, instanceId: string | null): Promise<void>;
  deleted(key: CreateResourceKind, name: string): Promise<void>;
}

export interface SettleCreatedArgs {
  rowId: string;
  boxName: string;
  boxAzureId: string;
  requestId: string | null;
  fromTemplate: CreateFromTemplateV1 | null;
  hold: KeptDiskHoldDoc | null;
  /** A LIVE create makes Azure resources that must each be read back; a mock create makes none. */
  live: boolean;
}

export interface SettleFailureArgs {
  rowId: string;
  accountId: string;
  requestId: string;
  hold: KeptDiskHoldDoc | null;
  error: { status: number; body: unknown };
}

@Injectable()
export class CreateJourneyService {
  private readonly log = new Logger(CreateJourneyService.name);

  constructor(
    private readonly attempts: CreateAttemptsService,
    private readonly recorder: CreateProgressRecorder,
    private readonly reservation: KeptDiskReservation,
    private readonly templatesRepo: BoxTemplatesRepo,
    private readonly templates: BoxTemplatesService,
    private readonly evidence: CreateEvidenceFactory,
    private readonly vms: MongoVmsRepo,
    private readonly mongo: MongoService,
    private readonly tombstones: CreateTombstonesRepo,
    private readonly holds: KeptDiskHoldsRepo,
  ) {}

  // ── replay (before the name gate) ───────────────────────────────────────────────────────────────────────────────────
  /** `null` = no earlier attempt, go on. A rejection is thrown as the 409 (or the replayed first error), WITHOUT the `attempt: 'none'` marker. */
  replay(ctx: OrgContext, requestId: string, hash: string): Promise<{ deduplicated: true; boxId: string } | null> {
    return this.attempts.replayOrThrow(ctx, requestId, hash);
  }

  // ── the template and the kept disk (before any spend) ───────────────────────────────────────────────────────────────
  /**
   * The template a create was prefilled from must exist in THIS org (cross-org → 404) and be the version the form saw. With a
   * kept disk, the reference and the disk's identity are checked too (DISK_REPLACED / TEMPLATE_REFERENCE_CONSUMED), all
   * before any hold, cap slot or Azure write.
   */
  async checkTemplate(ctx: OrgContext, from: CreateFromTemplateV1, disk: FreshDisk | null): Promise<void> {
    if (disk) {
      await this.reservation.checkTemplateStart(ctx, from, disk);
      return;
    }
    const t = await this.templatesRepo.get(ctx, from.templateId);
    if (!t) throw new NotFoundException('template not found');
    if (t.versionId !== from.versionId) {
      throw new HttpException({
        statusCode: HttpStatus.CONFLICT, code: 'TEMPLATE_VERSION_MISMATCH',
        message: 'this is not the saved version the form was filled from — reload the template and start again',
      }, HttpStatus.CONFLICT);
    }
  }

  /**
   * Take the kept disk's hold (and, for a template start, flip the single-use reference `available → reserved` in the SAME
   * transaction). Held → 409 DISK_HELD; a reference already used → 409 TEMPLATE_REFERENCE_CONSUMED. The holder is the pending
   * row id, known before the row exists.
   */
  acquireDiskHold(ctx: OrgContext, a: {
    diskId: string; instanceId: string; accountId: string; holder: string; targetVm: string; from: CreateFromTemplateV1 | null;
  }): Promise<KeptDiskHoldDoc> {
    const base = { diskId: a.diskId, instanceId: a.instanceId, accountId: a.accountId, holder: a.holder, targetVm: a.targetVm };
    return a.from
      ? this.reservation.acquireForTemplateStart(ctx, base, a.from, { diskId: a.diskId, instanceId: a.instanceId })
      : this.reservation.acquire(ctx, { ...base, purpose: 'create' });
  }

  /**
   * "Every hold records `submitted`, set durably BEFORE the Azure call" (design §3.2 R4-01): the provisioning may attach the disk
   * from its first write on, so the hold is marked submitted before it starts. A hold never marked submitted is read by the sweeper
   * as "nothing was ever sent" and RELEASED — for a create that did attach the disk, that would flip the single-use reference back
   * to `available` and let the disk be used twice.
   */
  async markSubmitted(ctx: OrgContext, hold: KeptDiskHoldDoc): Promise<void> {
    if (!(await this.holds.markSubmitted(ctx, hold._id, hold.generation, new Date()))) {
      throw new ConflictException('the kept-disk hold changed while the create was starting — try again');
    }
  }

  /** The create was refused BEFORE a row existed (cap, name race): nothing was sent, so the hold goes and the reference returns. */
  async abandonUnreserved(ctx: OrgContext, hold: KeptDiskHoldDoc): Promise<void> {
    if (hold.templateRef) await this.reservation.settleCreateFailedProven(ctx, hold._id);
    else await this.reservation.release(ctx, hold._id);
  }

  /** A preflight rejection after the row was reserved and before any Azure write: nothing was sent either. */
  abandonPreflight(ctx: OrgContext, hold: KeptDiskHoldDoc): Promise<void> {
    return this.abandonUnreserved(ctx, hold);
  }

  // ── the provisioner's journal ───────────────────────────────────────────────────────────────────────────────────────
  progressPort(ctx: OrgContext, rowId: string): CreateProgressPort {
    let binding: ReturnType<CreateProgressRecorder['bind']> | undefined;
    return {
      operation: async (keys, event) => this.recorder.recordWrite(ctx, await (binding ??= this.recorder.bind(ctx, rowId)), keys, event),
      intend: (key, name, id) => this.recorder.recordIntent(ctx, rowId, { key, name, id, at: new Date().toISOString() } satisfies IntendedResource),
      verified: (key, instanceId) => this.recorder.recordVerified(ctx, rowId, { key, instanceId, at: new Date().toISOString() }),
      deleted: (key, name) => this.recorder.recordOperation(ctx, rowId, { key, purpose: 'delete', url: awaitedDeleteUrl(key, name), acceptedAt: new Date().toISOString() }),
    };
  }

  newProgress(manifest: RequestedManifest) {
    return initialProgress(manifest);
  }

  // ── the outcome of a create ─────────────────────────────────────────────────────────────────────────────────────────
  /**
   * The create reached `markProvisioned`. A LIVE create is complete only when EVERY resource the request asked for was read
   * back (R4-02): then the kept-disk reference moves `reserved → consumed` and the hold is released. Otherwise the box is
   * usable but `landed-incomplete`: the reference stays reserved and the hold stays held until a VM read settles it (R4-01).
   * A mock create makes no Azure resource, so there is nothing to verify.
   */
  async settleCreated(ctx: OrgContext, a: SettleCreatedArgs): Promise<{ complete: boolean }> {
    let complete = true;
    if (a.requestId && a.live) {
      const row = await this.vms.get(ctx, a.rowId);
      if (row) {
        const { set, complete: ok } = await this.attempts.settleHandOver(ctx, row as unknown as Record<string, unknown>, a.rowId, a.hold?._id ?? null);
        complete = ok;
        if (!ok) await this.recorder.setCreateState(ctx, a.rowId, 'landed-incomplete', (set.createLeftovers as never) ?? []);
      }
    } else if (a.hold) {
      await this.reservation.settleCreateVerified(ctx, a.hold._id, a.rowId);
    }
    if (a.fromTemplate && a.requestId) {
      await this.templates.auditUsed(ctx, {
        templateId: a.fromTemplate.templateId, versionId: a.fromTemplate.versionId, boxId: a.rowId, boxName: a.boxName,
        boxAzureId: a.boxAzureId, requestId: a.requestId,
      });
    }
    return { complete };
  }

  /**
   * A non-timeout failure of a journaled create, settled BY EVIDENCE (§5 rows 3–5). `failed-safely` removes the row, writes
   * the tombstone and returns the hold; anything unproven keeps the row `compensation-unresolved` with its leftovers.
   */
  settleFailure(ctx: OrgContext, a: SettleFailureArgs): Promise<FailureResult> {
    return this.attempts.settleFailedCreate(
      ctx,
      { rowId: a.rowId, error: a.error, holdId: a.hold?._id ?? null },
      this.evidence.forAccount(ctx, a.accountId),
    );
  }

  // ── what the owner sees ─────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * AC16: a reaped attempt that is not yet resolved is LISTED to the owner with every intended identity, until evidence or the
   * audited operator action closes it. It is not a box, so it is served as the same kind of row an unresolved create already is
   * (`createState` on the box list, `azureId` still `pending:`), keyed by its request id.
   */
  async reapedRows(ctx: OrgContext): Promise<VmDoc[]> {
    return (await this.tombstones.listUnresolved(ctx)).map((rec) => ({
      _id: `reaped:${rec.requestId}`, orgId: ctx.orgId, accountId: rec.accountId ?? '', azureId: `pending:reaped:${rec.requestId}`,
      name: rec.boxName ?? '(unnamed create)', resourceGroup: '', region: rec.createProgress?.requested.region ?? '',
      size: rec.createProgress?.requested.size ?? '', priority: 'spot', maxPrice: null, powerState: 'creating', desiredState: 'running',
      project: null, tagsJson: null, lastSeenAt: rec.createdAt, createRequestId: rec.requestId, createState: 'compensation-unresolved',
      createLeftovers: (rec.createProgress?.intended ?? []).map((i) => ({ kind: i.key, id: i.id ?? i.name, name: i.name, status: 'unknown' as const })),
    }) as VmDoc);
  }

  // ── the reaper (design §3.2 "Reaper", §5 rows 9–10) ─────────────────────────────────────────────────────────────────
  /** The fields a LANDED row takes from the reservation it replaces, and whether every requested resource was verified (R4-02). Pure. */
  handOver(reservation: VmDoc): { set: Record<string, unknown>; complete: boolean } {
    return this.attempts.handOverFields(reservation as unknown as Record<string, unknown>);
  }

  /**
   * After the reaper's transaction committed the hand-over: a complete one consumes the reference and releases the hold; an
   * incomplete one keeps the hold held and the reference reserved until a VM read settles it (R4-01). Never called before the commit.
   */
  async afterHandOver(ctx: OrgContext, reservation: VmDoc, landedId: string, complete: boolean): Promise<void> {
    if (complete && reservation.createHoldId) await this.reservation.settleCreateVerified(ctx, reservation.createHoldId, landedId);
  }

  /**
   * A stale `pending` / `timed-out` reservation with no landed VM is reaped as before (the projection and the cap slot go) — but when
   * it carried a request id, the attempt record is NOT lost: removal and the `reaped-unresolved` record commit in ONE transaction
   * (R6-03). `false` = the saga reclaimed the row first; nothing was removed and nothing recorded.
   */
  async reapStaleIntoRecord(ctx: OrgContext, row: VmDoc, eligibleStates: readonly string[]): Promise<boolean> {
    const NOT_REMOVED = Symbol('reclaimed');
    try {
      await this.mongo.withTransaction(async (session) => {
        if (!(await this.vms.removeIfStillPendingCreate(ctx, row._id, eligibleStates, session, row))) throw NOT_REMOVED;
        await this.attempts.recordReaped(ctx, row as never, session);
      });
      return true;
    } catch (err) {
      if (err === NOT_REMOVED) return false;
      throw err;
    }
  }

  /**
   * A `compensation-unresolved` row, no VM landed: read each intended resource's recorded operation to a terminal state and THEN the
   * resource by identity. All proven ⇒ exact pending row, terminal history, hold/reference and admission settle atomically; same-ID replay stays terminal. Otherwise it
   * stays unresolved with the fresh leftovers (operator adjudication).
   */
  reapUnresolved(ctx: OrgContext, row: VmDoc): Promise<'removed' | 'unresolved'> {
    return this.attempts.reapCompensationUnresolved(ctx, row._id, this.evidence.forAccount(ctx, row.accountId), row.createHoldId ?? null);
  }

  /**
   * Per account, once per reconcile pass, AFTER a successful list: (1) every unresolved reaped record is re-judged — a VM that was
   * discovered carrying the reservation's `spotCreateId` takes the attempt's journal (so a replay finds THAT box, never a second one)
   * and closes the record; otherwise it closes only by evidence; (2) every due kept-disk hold of the account is settled by reading
   * the target VM / disk — expiry alone never releases. One failing item never stops the others.
   */
  async sweepAccount(ctx: OrgContext, accountId: string, landedByCreateId: ReadonlyMap<string, { id: string; row: VmDoc }>, now: Date = new Date()): Promise<void> {
    const evidence = this.evidence.forAccount(ctx, accountId);
    for (const rec of await this.tombstones.listUnresolved(ctx)) {
      if (rec.accountId !== accountId) continue;
      try {
        const landed = rec.boxId ? landedByCreateId.get(rec.boxId) ?? null : null;
        if (landed) {
          const progress = rec.createProgress;
          const { set } = this.attempts.handOverFields({
            createRequestId: rec.requestId, payloadHash: rec.payloadHash, fromTemplate: rec.fromTemplate, createProgress: progress,
          });
          await this.vms.adoptCreateJournal(ctx, landed.id, set);
        }
        await this.attempts.resolveReaped(ctx, rec.requestId, evidence, landed?.id ?? null);
      } catch (err) {
        this.log.warn(`create attempt ${rec.requestId} (org ${ctx.orgId}): the reaped record could not be re-judged this pass (${(err as Error).message})`);
      }
    }
    const probe = this.evidence.probeFor(ctx);
    for (const hold of await this.holds.listDue(ctx, now)) {
      if (hold.accountId !== accountId) continue;
      try {
        await this.reservation.sweep(ctx, hold._id, probe, now);
      } catch (err) {
        this.log.warn(`kept-disk hold ${hold._id} (org ${ctx.orgId}): could not be settled this pass (${(err as Error).message})`);
      }
    }
  }
}
