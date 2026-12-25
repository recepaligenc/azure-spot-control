import { ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { randomBytes } from 'node:crypto';
import type { CreateFromTemplateV1 } from '@idlezero/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';
import { BoxTemplatesRepo, isDuplicateKey } from './box-templates.repo';
import { KeptDiskHoldsRepo } from './kept-disk-holds.repo';
import type { BoxTemplateDoc, HoldPurpose, KeptDiskHoldDoc } from './box-template.types';
import { createFencePolicy, FENCE_ABORT_MS, FenceRefused, type FencePolicy } from './hold-fence';
import type { OperationReading } from './create-attempt';

/**
 * KEPT-DISK RESERVATION (design/BOX-TEMPLATES-DESIGN.md §3.2 "Kept-disk reservation (R2-05/R3-05/R3-06)", R4-01/R4-03).
 *
 * One reservation helper for EVERY kept-disk mutation — a create with `existingDataDiskId`, `attachToBox`, and
 * `deleteKeptDisk` — so a disk instance has at most one writer at a time. A hold is acquired AFTER tenant/account ownership
 * is validated and BEFORE any Azure write. It is released ONLY on a settled, read-back outcome; expiry alone never releases.
 *
 * The template's single-use REFERENCE moves with the hold, in ONE transaction at acquisition (`available → reserved`),
 * and settles to `consumed` (attachment verified) or back to `available` (failure proven by identity). Consumption lives on
 * the template, never on the hold: a disk kept again later is an ordinary kept disk again.
 */

// ── error bodies ─────────────────────────────────────────────────────────────────────────────────────────────────────
const conflict = (code: string, message: string, extra: Record<string, unknown> = {}): HttpException =>
  new HttpException({ statusCode: HttpStatus.CONFLICT, code, message, ...extra }, HttpStatus.CONFLICT);

export const diskHeld = (h: Pick<KeptDiskHoldDoc, 'purpose' | 'since' | 'doNotReuse'>): HttpException =>
  conflict('DISK_HELD', h.doNotReuse
    ? 'this disk must not be reused: a delete of it may still be pending'
    : `this disk is held by another ${h.purpose} since ${h.since.toISOString()} — try again when it has finished`,
  { purpose: h.purpose, since: h.since.toISOString(), doNotReuse: h.doNotReuse });
export const referenceConsumed = (): HttpException =>
  conflict('TEMPLATE_REFERENCE_CONSUMED', 'this template\'s kept disk was already used (or is being used) by another start — it can be re-attached only once');
export const diskReplaced = (): HttpException =>
  conflict('DISK_REPLACED', 'the disk at that address is no longer the one the template saved (it was replaced) — nothing was started and nothing was spent');
// Not in BOX_TEMPLATE_ERROR_CODES (see the T3 report, question 2):
export const TEMPLATE_VERSION_MISMATCH = 'TEMPLATE_VERSION_MISMATCH';
export const TEMPLATE_HAS_NO_KEPT_DISK = 'TEMPLATE_HAS_NO_KEPT_DISK';

// ── lifetimes ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A create hold lives for the create budget (10 min) plus the reaper window (30 min). Expiry only makes it DUE for settling. */
export const CREATE_HOLD_TTL_MS = 40 * 60_000;
/** A standalone attach / delete hold. */
export const STANDALONE_HOLD_TTL_MS = 15 * 60_000;
export const holdExpiry = (purpose: HoldPurpose, now: Date): Date =>
  new Date(now.getTime() + (purpose === 'create' ? CREATE_HOLD_TTL_MS : STANDALONE_HOLD_TTL_MS));

// ── the template check (pure) ────────────────────────────────────────────────────────────────────────────────────────
export interface FreshDisk { diskId: string; instanceId: string }

/**
 * R3-05 / F1-05: with `fromTemplate` + `existingDataDiskId`, the version must be the one the form was prefilled from, the
 * reference must be `available` (a `reserved`, `consumed` or `gone` one all answer TEMPLATE_REFERENCE_CONSUMED), and the
 * disk the fresh read found must be the very instance the template saved (else DISK_REPLACED) — all before any spend.
 */
export function assertTemplateAllowsDisk(
  template: Pick<BoxTemplateDoc, 'versionId' | 'settings' | 'reference'>, from: CreateFromTemplateV1, fresh: FreshDisk,
): void {
  if (template.versionId !== from.versionId) {
    throw conflict(TEMPLATE_VERSION_MISMATCH, 'this is not the saved version the form was filled from — reload the template and start again');
  }
  const saved = template.settings.dataDisk;
  if (!template.reference || template.reference.kind !== 'kept' || saved.kind !== 'known' || saved.value.kind !== 'kept') {
    throw conflict(TEMPLATE_HAS_NO_KEPT_DISK, 'this template does not point at a kept disk');
  }
  if (template.reference.state !== 'available') throw referenceConsumed();
  if (saved.value.diskId.toLowerCase() !== fresh.diskId.toLowerCase() || saved.value.instanceId !== fresh.instanceId) throw diskReplaced();
}

// ── settlement (pure) ────────────────────────────────────────────────────────────────────────────────────────────────
export type VmReading =
  | { state: 'unreadable' }
  | { state: 'absent' }
  | { state: 'present'; provisioning: string; hasDisk: boolean };
export type DiskReading =
  | { state: 'unreadable' }
  | { state: 'gone' }
  | { state: 'present'; deleting: boolean; provisioningState: string | null; attachedTo: string | null };

/** What the sweeper may read. Every read is identity-bound by the implementation. */
export interface HoldProbe {
  readVm(hold: KeptDiskHoldDoc): Promise<VmReading>;
  readDisk(hold: KeptDiskHoldDoc): Promise<DiskReading>;
  readOperation(url: string): Promise<OperationReading>;
}

export type SettleDecision =
  | { action: 'release'; reference: 'consumed' | 'available' | 'none' }
  | { action: 'keep'; reason: string }
  | { action: 'unconfirmed' }
  | { action: 'do-not-reuse' };

const TERMINAL = new Set<OperationReading>(['Succeeded', 'Failed', 'Canceled']);
const VM_CHANGING = new Set(['creating', 'updating', 'deleting', 'migrating']);

/**
 * Settle a SUBMITTED hold whose every recorded operation is terminal and whose generation the sweeper now owns
 * (R4-01/R4-03). Absence is never proof: a VM settled WITHOUT the disk releases only because the caller already saw every
 * operation terminal.
 */
export function decideHoldSettlement(
  hold: Pick<KeptDiskHoldDoc, 'purpose' | 'templateRef' | 'operations' | 'doNotReuse'>,
  vm: VmReading | null,
  disk: DiskReading | null,
): SettleDecision {
  if (hold.purpose === 'delete') {
    if (hold.operations.length === 0 || hold.doNotReuse) {
      // R8-01: a delete whose acceptance was not recorded is NEVER released for reuse — only a read that shows it gone
      return disk?.state === 'gone' ? { action: 'release', reference: 'none' } : { action: 'do-not-reuse' };
    }
    if (!disk || disk.state === 'unreadable') return { action: 'keep', reason: 'status unknown — the disk could not be read' };
    if (disk.state === 'gone') return { action: 'release', reference: 'none' };
    if (disk.deleting) return { action: 'keep', reason: 'Azure reports the disk Deleting' };
    // present, not deleting, and the call completed: the delete did not take effect
    return (disk.provisioningState ?? '').toLowerCase() === 'succeeded'
      ? { action: 'release', reference: 'none' }
      : { action: 'keep', reason: `the disk reports ${disk.provisioningState ?? 'an unknown state'}` };
  }
  // create / attach. Design §3.2: "the sweeper settles a kept hold by reading the TARGET VM: the disk is in its disk list →
  // consumed + released; the VM is Updating/Creating → keep; the VM is settled without the disk AND every recorded operation of
  // the hold is terminal → released (never on absence alone)". So the ATTACHMENT is positive proof whether or not an operation
  // was recorded; but absence is proof only when there was a recorded operation to have finished — with none recorded the hold
  // is `unconfirmed` (listed, released only by the audited operator action).
  const noOperation = hold.operations.length === 0;
  const onSuccess = hold.templateRef ? ('consumed' as const) : ('none' as const);
  const onNone = hold.templateRef ? ('available' as const) : ('none' as const);
  if (!vm || vm.state === 'unreadable') {
    return noOperation ? { action: 'unconfirmed' } : { action: 'keep', reason: 'status unknown — the target VM could not be read' };
  }
  if (vm.state === 'present') {
    if (vm.hasDisk) return { action: 'release', reference: onSuccess };
    if (VM_CHANGING.has(vm.provisioning.toLowerCase())) return { action: 'keep', reason: `the target VM is ${vm.provisioning}` };
    return noOperation ? { action: 'unconfirmed' } : { action: 'release', reference: onNone }; // settled WITHOUT the disk, every operation terminal
  }
  return noOperation ? { action: 'unconfirmed' } : { action: 'release', reference: onNone }; // the VM does not exist, every operation terminal: the disk was never attached to it
}

export type OperatorReleaseOffer = { offered: true } | { offered: false; reason: string };

/**
 * (e) OPERATOR RELEASE of an `unconfirmed` ATTACH hold (create or standalone) is OFFERED only after the abort window has
 * passed since `submitted` AND a fresh read shows the disk unattached and not Deleting. A delete hold is never offered one.
 */
export function operatorReleaseOffer(hold: Pick<KeptDiskHoldDoc, 'purpose' | 'submittedAt' | 'operations' | 'doNotReuse'>, now: Date, disk: DiskReading): OperatorReleaseOffer {
  if (hold.purpose === 'delete' || hold.doNotReuse) return { offered: false, reason: 'a possibly-pending delete is never released for reuse; it clears when Azure reads the disk gone' };
  if (!hold.submittedAt || hold.operations.length > 0) return { offered: false, reason: 'this hold is not unconfirmed' };
  if (now.getTime() - hold.submittedAt.getTime() < FENCE_ABORT_MS) return { offered: false, reason: 'the request may still be in flight — wait for the abort window to pass' };
  if (disk.state !== 'present') return { offered: false, reason: disk.state === 'gone' ? 'the disk is gone' : 'the disk could not be read' };
  if (disk.deleting) return { offered: false, reason: 'Azure reports the disk Deleting' };
  if (disk.attachedTo) return { offered: false, reason: 'the disk is attached' };
  return { offered: true };
}

/** The consequence text an operator release shows and its audit row records (design §3.2 RESIDUAL). */
export const OPERATOR_RELEASE_RESIDUAL =
  'If the earlier attach request reached Azure and Azure completes it late, the disk can still end up attached to the box it was aimed at. '
  + 'Nothing is lost and no new charge starts (the disk already bills); the Kept disks card shows where it ended up.';

// ── the service ─────────────────────────────────────────────────────────────────────────────────────────────────────
export interface AcquireArgs {
  diskId: string;
  instanceId: string;
  accountId: string;
  holder: string;
  purpose: HoldPurpose;
  targetVm: string | null;
  now?: Date;
}

export interface FencedWriteContext {
  fence: FencePolicy;
  /** Call right after Azure ACCEPTS the write and before awaiting its completion. Always permitted, even after a takeover. */
  recordOperation: (url: string) => Promise<void>;
}

export type SweepResult =
  | { action: 'gone' | 'not-due' }
  | { action: 'released'; reference: 'consumed' | 'available' | 'none' }
  | { action: 'kept'; reason: string }
  | { action: 'unconfirmed' | 'do-not-reuse' };

const newHoldId = (): string => 'h' + randomBytes(12).toString('hex');

@Injectable()
export class KeptDiskReservation {
  private readonly log = new Logger(KeptDiskReservation.name);

  constructor(
    private readonly holds: KeptDiskHoldsRepo,
    private readonly templates: BoxTemplatesRepo,
    private readonly mongo: MongoService,
    private readonly audit: MongoAuditRepo,
  ) {}

  private build(ctx: OrgContext, a: AcquireArgs, templateRef: KeptDiskHoldDoc['templateRef']): KeptDiskHoldDoc {
    const now = a.now ?? new Date();
    return {
      _id: newHoldId(), orgId: ctx.orgId, diskIdLower: a.diskId.toLowerCase(), instanceId: a.instanceId, accountId: a.accountId,
      holder: a.holder, purpose: a.purpose, targetVm: a.targetVm, templateRef, since: now, expiresAt: holdExpiry(a.purpose, now),
      generation: 0, submittedAt: null, lastRequest: null, operations: [], doNotReuse: false,
    };
  }

  /** An ORDINARY acquisition (no template): a second holder of the same disk instance gets 409 DISK_HELD. */
  async acquire(ctx: OrgContext, a: AcquireArgs): Promise<KeptDiskHoldDoc> {
    const doc = this.build(ctx, a, null);
    try {
      return await this.holds.insertHold(ctx, doc);
    } catch (err) {
      throw await this.asHeld(ctx, a, err);
    }
  }

  private async asHeld(ctx: OrgContext, a: Pick<AcquireArgs, 'diskId' | 'instanceId'>, err: unknown): Promise<unknown> {
    if (!isDuplicateKey(err)) return err;
    const existing = await this.holds.findByDisk(ctx, a.diskId, a.instanceId);
    return existing ? diskHeld(existing) : err;
  }

  /**
   * Before any spend: validate the template + the fresh disk read. Returns nothing the caller may rely on for safety —
   * `acquireForTemplateStart` decides again inside its transaction (a start that read `available` and paused must fail the
   * compare-and-set if another start consumed the disk meanwhile, R11-01).
   */
  async checkTemplateStart(ctx: OrgContext, from: CreateFromTemplateV1, fresh: FreshDisk): Promise<BoxTemplateDoc> {
    const template = await this.templates.get(ctx, from.templateId);
    if (!template) throw new NotFoundException('template not found');
    assertTemplateAllowsDisk(template, from, fresh);
    return template;
  }

  /**
   * A create FROM A TEMPLATE with its kept disk: the hold acquisition and the reference flip `available → reserved {holdId}`
   * are ONE transaction (compare-and-set on `reference.state === 'available'`). A second start, or one that paused after
   * `checkTemplateStart`, fails here with TEMPLATE_REFERENCE_CONSUMED and leaves no hold behind.
   */
  async acquireForTemplateStart(ctx: OrgContext, a: Omit<AcquireArgs, 'purpose'>, from: CreateFromTemplateV1, fresh: FreshDisk): Promise<KeptDiskHoldDoc> {
    const doc = this.build(ctx, { ...a, purpose: 'create' }, { templateId: from.templateId, versionId: from.versionId });
    try {
      return await this.mongo.withTransaction(async (session) => {
        const template = await this.templates.getInSession(ctx, from.templateId, session);
        if (!template) throw new NotFoundException('template not found');
        assertTemplateAllowsDisk(template, from, fresh); // authoritative: read INSIDE the transaction
        await this.holds.insertHold(ctx, doc, session);
        if (!(await this.templates.reserveReference(ctx, from.templateId, doc._id, session))) throw referenceConsumed();
        return doc;
      });
    } catch (err) {
      throw await this.asHeld(ctx, a, err);
    }
  }

  // ── settling ────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The disk was read back in the VM's disk list: `reserved → consumed`, hold RELEASED. */
  async settleCreateVerified(ctx: OrgContext, holdId: string, boxId: string, session?: ClientSession, attempt?: { rowId: string; accountId: string | null }): Promise<void> {
    await this.settleWithReference(ctx, holdId, 'consumed', boxId, undefined, session, attempt);
  }

  /** Failure PROVEN by identity: `reserved → available`, hold released. Never called for timed-out / unresolved / incomplete. */
  async settleCreateFailedProven(ctx: OrgContext, holdId: string, session?: ClientSession, attempt?: { rowId: string; accountId: string | null }): Promise<void> {
    await this.settleWithReference(ctx, holdId, 'available', null, undefined, session, attempt);
  }

  private async settleWithReference(ctx: OrgContext, holdId: string, to: 'consumed' | 'available' | 'none', boxId: string | null, generation?: number, session?: ClientSession, attempt?: { rowId: string; accountId: string | null }): Promise<void> {
    const settle = async (session: ClientSession) => {
      const hold = await this.holds.getInSession(ctx, holdId, session);
      if (!hold) return; // already settled by someone else: idempotent
      if (attempt && (hold.purpose !== 'create' || hold.holder !== attempt.rowId || hold.accountId !== attempt.accountId)) {
        throw conflict('CREATE_HOLD_MISMATCH', 'the disk hold belongs to another create attempt');
      }
      if (hold.templateRef && to !== 'none') {
        const ok = to === 'consumed'
          ? await this.templates.consumeReference(ctx, hold.templateRef.templateId, holdId, boxId ?? hold.targetVm ?? hold.holder, session)
          : await this.templates.releaseReference(ctx, hold.templateRef.templateId, holdId, session);
        // A template DELETED while its start was in flight has no reference left to move — the hold is still released.
        // Any other refusal means the reference is not what this hold reserved, which must never be papered over.
        if (!ok && (await this.templates.getInSession(ctx, hold.templateRef.templateId, session))) {
          throw conflict('REFERENCE_STATE_UNEXPECTED', 'the template reference was not reserved by this hold');
        }
      }
      await this.holds.deleteHold(ctx, holdId, { session, ...(generation !== undefined ? { generation } : {}) });
    };
    if (session) await settle(session);
    else await this.mongo.withTransaction(settle);
  }

  /** Release without touching a reference (attach / delete holds, or a create hold with no template). */
  async release(ctx: OrgContext, holdId: string): Promise<void> {
    await this.holds.deleteHold(ctx, holdId);
  }

  // ── the fenced writer ───────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Run ONE Azure write under a hold. Order matters and is the design's: a fast-fail generation check (it may refuse before
   * anything is recorded), `submitted` set durably BEFORE the call, then the call with a fence policy that re-checks the
   * generation in the LAST pipeline policy. The write is handed `recordOperation` so the operation URL is appended right after
   * Azure accepts it — always permitted, even when the generation has moved.
   */
  async runFencedWrite<T>(ctx: OrgContext, hold: KeptDiskHoldDoc, write: (w: FencedWriteContext) => Promise<T>, now: Date = new Date()): Promise<T> {
    const current = await this.holds.currentGeneration(ctx, hold._id);
    if (current !== hold.generation) {
      await this.holds.setLastRequest(ctx, hold._id, 'unsent');
      throw new FenceRefused(hold._id);
    }
    if (!(await this.holds.markSubmitted(ctx, hold._id, hold.generation, now))) {
      await this.holds.setLastRequest(ctx, hold._id, 'unsent');
      throw new FenceRefused(hold._id);
    }
    const fence = createFencePolicy({
      holdId: hold._id,
      expected: hold.generation,
      currentGeneration: () => this.holds.currentGeneration(ctx, hold._id),
      record: (o) => this.holds.setLastRequest(ctx, hold._id, o),
    });
    return write({ fence, recordOperation: async (url) => { await this.holds.appendOperation(ctx, hold._id, url, new Date()); } });
  }

  // ── the sweeper ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Settle ONE due hold by reading Azure. Recovery first polls every recorded operation to a terminal state; only then may
   * it bump the generation (taking ownership) and apply the read-back rules. Expiry alone never releases.
   */
  async sweep(ctx: OrgContext, holdId: string, probe: HoldProbe, now: Date = new Date()): Promise<SweepResult> {
    const hold = await this.holds.get(ctx, holdId);
    if (!hold) return { action: 'gone' };
    if (now.getTime() < hold.expiresAt.getTime()) return { action: 'not-due' };
    if (!hold.submittedAt) {
      // nothing was ever sent: a durable fact, not an inference from time
      const ref = hold.templateRef ? 'available' : 'none';
      await this.settleWithReference(ctx, holdId, ref, null, hold.generation);
      return { action: 'released', reference: ref };
    }
    for (const op of hold.operations) {
      const r = await probe.readOperation(op.url);
      if (r === 'unreadable') return { action: 'kept', reason: 'status unknown — an operation could not be read' };
      if (!TERMINAL.has(r)) return { action: 'kept', reason: 'an operation is still running' };
    }
    if (hold.operations.length === 0 && hold.purpose !== 'delete') {
      // Submitted, nothing recorded. The disk in the target VM's disk list is positive proof (design §3.2), so ONE read decides
      // before anything is taken over: only a release needs the hold's ownership. Anything else stays listed as `unconfirmed`
      // (released only by the audited operator action) or kept (the VM is still changing) — the generation is not touched.
      const early = decideHoldSettlement(hold, await probe.readVm(hold), null);
      if (early.action !== 'release') return early.action === 'keep' ? { action: 'kept', reason: early.reason } : { action: 'unconfirmed' };
    }
    const owned = await this.holds.bumpGeneration(ctx, holdId, hold.generation);
    if (owned === null) return { action: 'kept', reason: 'another process took over this hold' };
    const vm = hold.purpose === 'delete' ? null : await probe.readVm(hold);
    const disk = hold.purpose === 'delete' ? await probe.readDisk(hold) : null;
    const decision = decideHoldSettlement(hold, vm, disk);
    if (decision.action === 'release') {
      await this.settleWithReference(ctx, holdId, decision.reference, hold.targetVm, owned);
      if (hold.purpose === 'delete' && disk?.state === 'gone') await this.markTemplatesGone(ctx, hold.diskIdLower, hold.instanceId);
      return { action: 'released', reference: decision.reference };
    }
    if (decision.action === 'do-not-reuse') {
      await this.holds.markDoNotReuse(ctx, holdId);
      return { action: 'do-not-reuse' };
    }
    return decision.action === 'keep' ? { action: 'kept', reason: decision.reason } : { action: 'unconfirmed' };
  }

  /**
   * A read that was made AFTER the delete shows this disk INSTANCE gone: the `available` template references to exactly it read `gone`
   * (design §3.1; identity-bound by id + instance). The hold is already settled, so a failure here is logged, not thrown — the template
   * stays `available`, which is harmless because Start again reads the disk live.
   */
  private async markTemplatesGone(ctx: OrgContext, diskIdLower: string, instanceId: string): Promise<void> {
    try {
      await this.templates.markReferencesGoneForDisk(ctx, diskIdLower, instanceId);
    } catch (err) {
      this.log.error(`kept disk ${diskIdLower} (${instanceId}) read gone but its templates could not be marked gone (${(err as Error).message})`);
    }
  }

  // ── the audited operator actions ────────────────────────────────────────────────────────────────────────────────────
  /** Release an `unconfirmed` attach hold, only when `operatorReleaseOffer` offers it. Audited; names the residual. */
  async operatorRelease(ctx: OrgContext, holdId: string, disk: DiskReading, now: Date = new Date()): Promise<void> {
    const hold = await this.holds.get(ctx, holdId);
    if (!hold) throw new NotFoundException('no such hold');
    const offer = operatorReleaseOffer(hold, now, disk);
    if (!offer.offered) throw new ConflictException(offer.reason);
    const owned = await this.holds.bumpGeneration(ctx, holdId, hold.generation);
    if (owned === null) throw new ConflictException('the hold changed while releasing — look again');
    await this.settleWithReference(ctx, holdId, hold.templateRef ? 'available' : 'none', null, owned);
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'kept-disk-hold-released-by-operator', vmAzureId: hold.diskIdLower,
      detail: `${hold.purpose} hold on ${hold.diskIdLower} released after the owner checked in Azure. ${OPERATOR_RELEASE_RESIDUAL}`,
    });
  }

  /** "I deleted it in Azure": accepted only when the read shows the disk gone. Audited. */
  async confirmDeleteGone(ctx: OrgContext, holdId: string, disk: DiskReading): Promise<void> {
    const hold = await this.holds.get(ctx, holdId);
    if (!hold) throw new NotFoundException('no such hold');
    if (hold.purpose !== 'delete') throw new ConflictException('this is not a delete hold');
    if (disk.state === 'unreadable') throw new ConflictException('the disk could not be read just now, so it is not offered for reuse yet — try again');
    if (disk.state !== 'gone') throw new ConflictException('Azure still shows the disk — it is not offered for reuse until it reads gone');
    await this.holds.deleteHold(ctx, holdId);
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'kept-disk-delete-confirmed-gone', vmAzureId: hold.diskIdLower,
      detail: `delete hold on ${hold.diskIdLower} cleared: Azure reads the disk gone`,
    });
  }

  /** The Kept disks card's "held by <purpose> since <t>" — for one disk id (any instance). */
  heldBy(ctx: OrgContext, diskId: string): Promise<KeptDiskHoldDoc[]> {
    return this.holds.listForDisk(ctx, diskId);
  }
}
