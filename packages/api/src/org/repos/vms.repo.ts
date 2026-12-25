import type { BoxEnvironmentV1, StartOperatorAction, WorkloadType } from '@idlezero/contracts';
import { randomBytes } from 'node:crypto';
import { NAME_GENERATIONS, OWNERSHIP_NAMES } from '../../azure/ownership-names';
import { markedCreateId } from '../../azure/spot-org-gate';
import type { ClientSession } from 'mongodb';
import { Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from './org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import { azureRefFromId, type AzureRef, type ClaimView } from '../ownership/ownership-record';
import type { ObservationFence, ObservationOutcome } from '../ownership/ownership.repo';
import type { PowerWriteToken } from '../../mt-events/stop-runtime/power-observation';

/**
 * Per-org VM-mirror repository — the MongoDB replacement for the Prisma `VmCache`, scoped to `o_<orgId>_vms`.
 * Cache identity is `azureId` WITHIN the org's own collection (codex B2: not global) — the same physical Azure
 * VM seen via two orgs' creds can never collide. Fields mirror today's VmCache; the source of truth remains the
 * Azure tags.
 */
export interface VmDoc extends Document {
  _id: string;
  orgId: string;
  accountId: string;
  azureId: string;
  name: string;
  resourceGroup: string;
  region: string;
  size: string;
  priority: string;
  maxPrice: number | null;
  evictionPolicy?: string | null; // spot eviction policy (Deallocate/Delete) — mirrors the single-tenant VmCache field
  powerState: string;
  /** Actual cloud observations, separate from optimistic manual display/intent writes. */
  observedPowerState?: string;
  observedPowerVersion?: number;
  powerObservedAt?: Date;
  observedVmId?: string | null;
  desiredState: string | null;
  project: string | null;
  tagsJson: Record<string, unknown> | null;
  // Storage/network cost metadata (synced by the cost-snapshot job) so cost can include disk + public-IP — these
  // bill 24/7 even while the VM is deallocated (DOMAIN §3). null = not yet synced → cost discloses excludesIdleStorage.
  // storageSyncedAt is the AUTHORITATIVE "storage metadata has been synced" flag — NOT osDiskSku (an ephemeral/local
  // OS disk has no managed OS SKU, so osDiskSku stays null while data disks + a public IP still bill, codex).
  storageSyncedAt?: Date | null;
  osDiskSku?: string | null; // managed OS-disk SKU (e.g. Premium_LRS); null when ephemeral/local OS disk (no managed disk)
  osDiskGiB?: number | null;
  dataDiskSku?: string | null; // representative data-disk SKU (data disks priced at their own tier — accurate even with an ephemeral OS)
  dataDiskGiB?: number | null; // total data-disk GiB
  // ADDITIVE OPTIONAL (M11 cost-honesty): set by the storage sync when a SINGLE VM's data disks span DIFFERENT
  // tiers, so the single representative `dataDiskSku` under-represents — M11 surfaces this as a partiality marker.
  // Absent on rows synced before this field existed → M11 falls back to its cross-VM mixed-SKU detection.
  dataDiskMixedSku?: boolean | null;
  /** A data-disk tier we could not read, so the representative SKU may not speak for the set. */
  dataDiskTierUnknown?: boolean | null;
  /** A data-disk size we could not read, so the GiB total is short by an unknown amount. */
  dataDiskSizeUnknown?: boolean | null;
  hasStaticIp?: boolean | null; // a billable public IP attached? null = unknown (not synced), false = confirmed none ($0)
  /**
   * LIFE-1 (design/BOX-LIFECYCLE-PLAN.md Part P, Part 2 A4). `createId` = the create reservation id, which is the VM's
   * `spotCreateId` tag (absent on rows the worker discovered before this field; a confirmed reservation's `_id` IS it).
   * `vmId` = Azure's instance id of the VM this row mirrors. `createdVmId` / `createdOsDiskId` = the identity captured
   * by the create flow right after the VM landed; only a disk whose uniqueId equals `createdOsDiskId` is the app's.
   * `deleting` = the id of the delete operation fencing this box; while set, every mutating action refuses.
   */
  createId?: string | null;
  vmId?: string | null;
  createdVmId?: string | null;
  createdOsDiskId?: string | null;
  /** When `vmId` was observed (the earliest moment its read could have happened, or a delete acceptance's latest). */
  vmIdSeenAt?: Date | null;
  deleting?: string;
  /** Availability zones the VM is pinned to ([] = regional); null/absent = not read yet (LIFE-1 W6 placement). */
  zones?: string[] | null;
  lastSeenAt: Date;
  // Power-control state the worker reads to avoid re-issuing an action while Azure settles (the cooldown guard).
  // Eviction/backoff/quarantine state is a documented follow-on — these two carry the basic converge cooldown.
  lastAction?: 'start' | 'deallocate' | null;
  lastActionAt?: Date | null;
  // DISPLAY-ONLY mirror of the per-VM workload + $/hr rates (design/track-b/saas-backend-wiring Decision A), stamped
  // by the reconcile worker's BEST-EFFORT projection pass AFTER it converges power — so a hung pricing/idle source can
  // never delay start/stop. M9 stays AUTHORITATIVE for idle decisions; these fields feed only the SaaS Boxes
  // Type/$/hr columns and can never drive an idle stop. All optional → a not-yet-mirrored row degrades to `—`.
  // COST-HONESTY (DOMAIN §3): an unknown rate is `null`, NEVER 0; a PARTIAL idle component leaves idleRatePerHr null
  // with rateStatus 'partial' (a partial disk+IP figure must never present as a complete idle rate).
  workload?: 'interactive' | 'serving' | 'k8s' | null; // the EFFECTIVE workload (from MtIdleService — operator-set wins)
  // UI-P1-003 wave 6 (additive, set ONCE by the create): the purpose chosen in the create wizard, and the workload its answers
  // described. `workloadType` is the RECORD of what the create asked for; the create also APPLIES it as the box's M9 workload
  // (MtIdleService.putWorkload — idle_state, the authoritative fact), which the worker then mirrors into `workload` above.
  // This field itself never drives an idle decision. Absent on rows created without them.
  environment?: BoxEnvironmentV1 | null;
  workloadType?: WorkloadType | null;
  computeRatePerHr?: number | null; // running compute $/hr; null = unknown → UI shows "—", NEVER $0
  idleRatePerHr?: number | null; // disk + public-IP $/hr that keeps billing while asleep; null when partial/unknown (§3)
  rateCurrency?: string | null;
  rateStatus?: 'ok' | 'partial' | 'unknown' | null; // so the UI never reads a partial figure as the whole truth
  workloadMirroredAt?: Date | null; // when the worker last stamped workload — distinguishes "unknown" vs "not yet mirrored"
  ratesMirroredAt?: Date | null; // ditto for the rates (support/diagnosability, §3.7)
  // Spot failure / eviction / quarantine state the MT worker maintains IN THE ORG MIRROR (not in Azure tags — the
  // single-tenant worker tags spotStartFailures, but the multi-tenant worker keeps this bookkeeping in the org's own
  // store to avoid an extra Azure mutation per failure; lost only on a full mirror wipe, then re-discovered).
  spotStartFailures?: number; // consecutive failed spot starts (capacity)
  lastStartError?: string | null; // 'capacity' | 'quota' | 'transient' | null — the active failure class
  // the last start Azure ACCEPTED, stamped on EVERY accepted start (not only when a prior failure is on record);
  // cleared by EVERY one of: the box observed running (clearStartFailures), a recorded failure (recordStartFailure),
  // a deallocate action (worker recordAction or manual applyManualIntent), and desired state no longer running while
  // the box is still down (clearStartAccepted). While it is set and the box is not running, the UI says 'start
  // accepted, waiting' (showing any prior failure class as 'previous failure'), and a box still down at the next
  // worker check is counted as a failed start.
  startAcceptedAt?: Date | null;
  interruptedAt?: Date | null;
  stopMarkerVersion?: number;
  stopPublicationId?: string;
  stopClass?: string;
  stopCoverage?: { horizon: string; status: 'retained' | 'limited'; reason?: 'retention-horizon' } | null;
  evictedAt?: Date | null; // set when Azure preempted a running VM; cleared on recovery
  /**
   * WHEN the fact behind `evictedAt` happened — not when we wrote it.
   *
   * Two writers maintain that marker and they see different clocks: the event drain applies a provider event's
   * `occurredAt`, which can arrive late, while the reconcile worker applies what the box looks like right now.
   * Without a recorded instant the mirror had no way to tell an OLD fact from a NEW one, so a late `started`
   * could clear an eviction recorded after it, and a late eviction could reinstate a marker already cleared.
   */
  evictionObservedAt?: Date | null;
  /** When the cloud created this VM (Azure `timeCreated`), mirrored by the worker; absent when never read. */
  cloudCreatedAt?: Date | null;
  quarantinedAt?: Date | null; // set when a mirrored VM left the org's live managed set; cleared when it returns
  quarantineReason?: string | null; // WHY the VM was quarantined (tag-drift | not-found | unknown — see MtReconcileService.determineQuarantineReason)
  /**
   * A counter bumped by EVERY write of the quarantine marker (`quarantinedAt` / `quarantineReason`), in the same
   * update as the write. Absent on a row written before this field existed — read as 0. It lets a writer that acts
   * on an OBSERVATION prove nobody changed the marker since that observation was taken, without comparing clocks
   * across writers (see `markQuarantinedIfUnchanged`).
   */
  quarantineVersion?: number;
  /** Internal pass fence; a newer observation invalidates an older one even when no marker changes. */
  quarantineObservationId?: string;
  // Set ONLY by the create-box saga (never by the mirror): arms the per-org partial-unique {name} index so two
  // CONCURRENT same-name creates collide atomically inside the reservation txn (create-box codex R3-B2).
  createNameLock?: boolean;
  /**
   * REQ-BOX-TEMPLATE (design §3.2/§3.1; build decision 3): the create-attempt journal rides on THIS row — the pending row is
   * the attempt record. All optional; an id-less create carries none of them (its behaviour is pinned to today's).
   * `createRequestId` + `payloadHash` identify the request (unique partial index `one_row_per_create_request_id`),
   * `createProgress` is the expected-outcome manifest plus what the provisioner intended / verified / was accepted,
   * `fromTemplate` the template version the form was filled from, `createHoldId` the kept-disk hold this create holds,
   * `createState` / `createLeftovers` a create that did not end cleanly (compensation-unresolved | landed-incomplete).
   */
  createRequestId?: string | null;
  payloadHash?: string | null;
  fromTemplate?: { templateId: string; versionId: string } | null;
  createProgress?: Document | null;
  createHoldId?: string | null;
  createState?: 'compensation-unresolved' | 'landed-incomplete' | null;
  createLeftovers?: Array<{ kind: string; id: string; name: string; status: 'removed' | 'failed' | 'unknown' }> | null;
  // W3 SSH-key visibility (design 2026-07-19 rev 6). `assignedSshKeys` is an IMMUTABLE create-time snapshot
  // (raw pasted keys get a fingerprint too; deleting a SAVED key later never mutates it) — the authoritative
  // "what should be on the box" list. `sshKeyObservation` is the last ACCEPTED agent observation (observedAt =
  // SERVER receive time; an invalid report field leaves it completely untouched). Both ADVISORY only.
  assignedSshKeys?: Array<{ fingerprint: string; label?: string; savedKeyId?: string }> | null;
  sshKeyObservation?: { status: 'ok' | 'unavailable' | 'permission-denied' | 'too-many' | 'truncated'; fingerprints?: string[]; observedAt: Date } | null;
}

@Injectable()
export class MongoVmsRepo extends OrgScopedRepo<VmDoc> {
  constructor(orgStore: OrgStore) { super(orgStore); } // explicit ctor so NestJS DI sees the param
  protected readonly collectionName: TenantCollection = 'vms';

  /** Find by Azure resource id within the caller's org (the worker/mirror lookup) — never cross-org (codex B2). */
  async getByAzureId(ctx: OrgContext, azureId: string): Promise<VmDoc | null> {
    return this.coll(ctx).findOne({ azureId } as never) as Promise<VmDoc | null>;
  }

  /**
   * The box row for an ARM id given in ANY casing (ARM ids are case-insensitive; a row keeps the casing Azure listed
   * it with). Used where the id came from a caller rather than from our own list (adopt/repair's delete fence).
   */
  async getByAzureIdAnyCase(ctx: OrgContext, azureId: string): Promise<VmDoc | null> {
    const escaped = azureId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return this.coll(ctx).findOne({ azureId: { $regex: `^${escaped}$`, $options: 'i' } } as never) as Promise<VmDoc | null>;
  }

  /** Current-incarnation CAS; a correction may replace a marker at the SAME occurrence instant. */
  async applyStopProjection(ctx: OrgContext, expected: VmDoc, marker: { version: number; publicationId: string;
    classification: string; evictedAt: Date | null; interruptedAt: Date | null; occurredAt: Date | null;
    coverage?: { horizon: string; status: 'retained' | 'limited'; reason?: 'retention-horizon' } },
    session: ClientSession): Promise<boolean> {
    this.assertOrgStamp(ctx, expected);
    if (!session.inTransaction() || !expected.vmId || !expected.vmIdSeenAt ||
      !Number.isSafeInteger(expected.observedPowerVersion) || !Number.isSafeInteger(marker.version) || marker.version < 1 ||
      (marker.evictedAt !== null && marker.interruptedAt !== null)) throw new Error('Invalid stop marker transaction');
    const result = await this.coll(ctx).updateOne({ _id: expected._id, orgId: ctx.orgId, accountId: expected.accountId,
      azureId: expected.azureId, vmId: expected.vmId, vmIdSeenAt: expected.vmIdSeenAt,
      observedPowerVersion: expected.observedPowerVersion, powerObservedAt: expected.powerObservedAt ?? null,
      observedPowerState: expected.observedPowerState ?? null, deleting: expected.deleting ?? null,
      quarantineVersion: this.versionFilter(expected.quarantineVersion ?? 0),
      $or: [{ stopMarkerVersion: { $exists: false } }, { stopMarkerVersion: { $lt: marker.version } }],
    } as never, { $set: { stopMarkerVersion: marker.version, stopPublicationId: marker.publicationId,
      stopClass: marker.classification, evictedAt: marker.evictedAt, interruptedAt: marker.interruptedAt,
      stopCoverage: marker.coverage ?? null, evictionObservedAt: marker.occurredAt } } as never, { session });
    return result.matchedCount === 1;
  }

  /** History hooks refuse ambiguous legacy case aliases rather than selecting one incarnation. */
  async uniqueStopHistoryMirror(ctx: OrgContext, azureId: string): Promise<VmDoc | null> {
    const escaped = azureId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rows = await this.coll(ctx).find({ azureId: { $regex: `^${escaped}$`, $options: 'i' } } as never).limit(2).toArray();
    return rows.length === 1 ? rows[0] : null;
  }

  /**
   * The mirror fields of a VM document, ready to write. The quarantine marker is owned by the marker writers
   * (markQuarantinedIfUnchanged / clearQuarantineIfUnchanged — both version-checked), each of which bumps
   * `quarantineVersion` in the same update. A whole-VmDoc `$set` that carried these fields would move the marker
   * WITHOUT that bump, so a worker holding an older observation could not tell it moved. They are dropped here: an
   * existing row keeps its marker and version, and an inserted row starts with none of them (an unmarked row reads
   * version 0).
   */
  private mirrorFields(ctx: OrgContext, doc: Omit<VmDoc, 'orgId'>) {
    const { _id, quarantinedAt: _qa, quarantineReason: _qr, quarantineVersion: _qv, quarantineObservationId: _qo, ...rest } = this.orgStore.for(ctx.orgId).stamp(doc);
    return { _id, rest };
  }

  /**
   * Upsert the mirror for an Azure VM (by azureId) within the caller's org.
   *
   * NOT the worker's path any more (design §13.7): an upsert recreates a row a release removed between the worker's read
   * and its write. The worker uses `updateByAzureId` for an existing row and `insertMirrorFenced` for a new one. What
   * still calls this is fixture seeding in tests and the legacy `MtVmsService.syncFromAzure` wrapper.
   */
  async upsertByAzureId(ctx: OrgContext, azureId: string, doc: Omit<VmDoc, 'orgId'>): Promise<void> {
    await this.ensureProvisioned(ctx); // self-healing index provisioning before a write (codex)
    const { _id, rest } = this.mirrorFields(ctx, doc);
    // `_id` is IMMUTABLE in Mongo: a VM first created via the pending-create saga already has an _id (v…) before
    // its real azureId is confirmed, so this azureId-keyed upsert must NEVER $set _id on the existing row (codex —
    // it would error). _id is set ONLY on insert ($setOnInsert); $set carries the mutable mirror fields and so
    // never clobbers the power-control state (lastAction/At) that recordAction writes between syncs (no thrash).
    await this.coll(ctx).updateOne(
      { azureId } as never,
      { $set: rest as never, $setOnInsert: { _id } as never },
      { upsert: true },
    );
  }

  /**
   * Update the mirror row of an Azure VM that EXISTS (§13.7). Matched nothing → `false` and nothing is written: the row
   * was removed (a release, a delete) after the caller read it, and it must not come back from an older observation.
   * The same `$set` as the upsert, never an insert and never an `_id` write.
   */
  async updateByAzureId(ctx: OrgContext, azureId: string, doc: Omit<VmDoc, 'orgId'>): Promise<boolean> {
    await this.ensureProvisioned(ctx);
    const { rest } = this.mirrorFields(ctx, doc);
    const r = await this.coll(ctx).updateOne({ azureId } as never, { $set: rest as never });
    return r.matchedCount === 1;
  }

  /**
   * Existing-row callback for StopPowerObservationStore's transaction. Never upserts. The cloud read's
   * earliest time fences instance replacement, including a delete acceptance that has already recorded
   * a newer instance. Missing cloud identity does not erase the known mirror identity. The evidence
   * head independently records that identity gap, so it cannot invent a cross-gap transition.
   * Discovery requires its ownership-registry transaction and is deliberately a separate seam.
   */
  async mirrorPowerObservation(ctx: OrgContext, doc: Omit<VmDoc, 'orgId'>, token: PowerWriteToken, session: ClientSession,
    onReplacement?: () => Promise<void>): Promise<boolean> {
    const current = await this.coll(ctx).findOne({ azureId: doc.azureId, accountId: doc.accountId } as never, { session });
    if (!current) return false;
    this.assertOrgStamp(ctx, current);
    // A newly confirmed create may reuse a retained resource stream without ever
    // having a mirror observation. Admit only its first *fresh trusted read*, tied
    // to the recorded created instance or an unambiguous live create tag. The
    // surrounding power-store transaction advances the retained head and mirror
    // together; its incarnation check prevents a cross-instance transition.
    const firstCreatedObservation = current.observedPowerVersion === undefined && !current.deleting &&
      (!current.vmId || current.vmId === token.vmId) && !!token.vmId &&
      ((current.createId === current._id && current.createdVmId === token.vmId) ||
        (!current.createdVmId && current.createNameLock === true &&
          markedCreateId(doc.tagsJson) === current._id));
    if ((current.observedPowerVersion ?? 0) !== token.powerVersion - 1 && !firstCreatedObservation) return false;
    const replacement = !!token.vmId && !!current.vmId && token.vmId !== current.vmId;
    if (replacement && current.vmIdSeenAt && new Date(current.vmIdSeenAt) >= token.readStartedAt) return false;
    // Explicit allowlist: a mirror input cannot smuggle marker/intent/cost bookkeeping into this write.
    const set = this.powerObservationFields(ctx, doc, token);
    if (token.vmId) {
      set.vmId = token.vmId;
      set.vmIdSeenAt = current.vmIdSeenAt && new Date(current.vmIdSeenAt) > token.readStartedAt ? current.vmIdSeenAt : token.readStartedAt;
    }
    const result = await this.coll(ctx).updateOne({ _id: current._id, orgId: ctx.orgId, accountId: doc.accountId } as never,
      { $set: set, ...(replacement ? { $unset: { deleting: '' } } : {}) } as never, { session });
    if (result.matchedCount === 1 && replacement && onReplacement) await onReplacement();
    return result.matchedCount === 1;
  }

  /** A history-only write fence; it never changes observed power, mirror identity or management state. */
  async fenceStopHistory(ctx: OrgContext, observed: VmDoc, readStartedAt: Date, session: ClientSession): Promise<boolean> {
    this.assertOrgStamp(ctx, observed);
    if (!observed.vmId || !observed.vmIdSeenAt || new Date(observed.vmIdSeenAt) > readStartedAt ||
      (observed.powerObservedAt && new Date(observed.powerObservedAt) > readStartedAt)) return false;
    const result = await this.coll(ctx).updateOne({ _id: observed._id, orgId: ctx.orgId,
      accountId: observed.accountId, azureId: observed.azureId, vmId: observed.vmId, vmIdSeenAt: observed.vmIdSeenAt,
      observedPowerVersion: observed.observedPowerVersion ?? null, deleting: observed.deleting ?? null,
      quarantineVersion: this.versionFilter(observed.quarantineVersion ?? 0),
    } as never, { $inc: { stopHistoryChecks: 1 } } as never, { session });
    return result.matchedCount === 1;
  }

  /** Insert only inside the caller's ownership fence AND power-observation transaction. No upsert. */
  async insertPowerObservation(ctx: OrgContext, doc: Omit<VmDoc, 'orgId'>, token: PowerWriteToken, session: ClientSession): Promise<boolean> {
    const escaped = doc.azureId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (await this.coll(ctx).findOne({ azureId: { $regex: `^${escaped}$`, $options: 'i' } } as never, { session })) return false;
    await this.coll(ctx).insertOne({ _id: doc._id, azureId: doc.azureId, accountId: doc.accountId,
      ...this.powerObservationFields(ctx, doc, token),
      ...(token.vmId ? { vmId: token.vmId, vmIdSeenAt: token.readStartedAt } : {}),
    } as never, { session });
    return true;
  }

  private powerObservationFields(ctx: OrgContext, doc: Omit<VmDoc, 'orgId'>, token: PowerWriteToken): Record<string, unknown> {
    const set: Record<string, unknown> = { orgId: ctx.orgId, observedPowerState: doc.powerState,
      observedPowerVersion: token.powerVersion, powerObservedAt: token.observedAt, observedVmId: token.vmId };
    for (const key of ['name', 'resourceGroup', 'region', 'size', 'priority', 'maxPrice', 'evictionPolicy',
      'powerState', 'desiredState', 'project', 'tagsJson', 'zones', 'cloudCreatedAt', 'lastSeenAt'] as const) {
      if (doc[key] !== undefined) set[key] = doc[key];
    }
    return set;
  }

  /**
   * Create the mirror row of a VM the worker found without one (§13.7), fenced against the VM's registry document.
   * `observed` is what the worker read of that document BEFORE its fresh Azure read (`claim: null` = absent). The row
   * and the registry write commit together or not at all; the outcome says which. Only the worker calls this.
   */
  async insertMirrorFenced(
    ctx: OrgContext,
    doc: Omit<VmDoc, 'orgId'>,
    registry: { fenceObservation(f: ObservationFence, protectedWrite: (session: ClientSession) => Promise<void>): Promise<ObservationOutcome> },
    observed: { claim: ClaimView | null; readAt: Date },
  ): Promise<ObservationOutcome> {
    await this.ensureProvisioned(ctx); // collections and indexes exist BEFORE the transaction opens (§13.5)
    const { _id, rest } = this.mirrorFields(ctx, doc);
    const azure: AzureRef = azureRefFromId(doc.azureId) ?? {
      // not a canonical VM ARM id (cannot happen for a listed VM): keep the id and what the row says
      resourceId: doc.azureId.toLowerCase(), subscriptionId: '', resourceGroup: doc.resourceGroup, name: doc.name,
    };
    return registry.fenceObservation(
      { orgId: ctx.orgId, accountId: doc.accountId, azure, observed: observed.claim, readAt: observed.readAt },
      async (session) => { await this.coll(ctx).insertOne({ _id, ...rest } as never, { session }); },
    );
  }

  /**
   * Record the live VM's instance id on its row (LIFE-1 Part 2 A4). First sighting: set it. A DIFFERENT id at the same
   * address is a REPLACEMENT VM: the id is updated and any delete fence cleared IN THE SAME UPDATE — the fenced VM is
   * gone, and the new one must not stay locked by an operation that was never about it. Never writes `deleting`
   * otherwise. Both writes are single conditional updates, so a concurrent writer cannot be overwritten blindly.
   */
  async recordInstanceId(ctx: OrgContext, azureId: string, vmId: string, readStartedAt: Date): Promise<'first' | 'replaced' | 'unchanged'> {
    const first = await this.coll(ctx).updateOne(
      { azureId, $or: [{ vmId: { $exists: false } }, { vmId: null }] } as never,
      { $set: { vmId, vmIdSeenAt: readStartedAt } } as never,
    );
    if (first.modifiedCount === 1) return 'first';
    // A replacement only when THIS observation is provably newer than the one recorded (review W4B-C3): its read began
    // after the recorded one was made. Otherwise a read taken just before a replacement — or before a delete accepted
    // the new instance and wrote its id here — could write the OLD id back and lift the NEW instance's fence.
    const replaced = await this.coll(ctx).updateOne(
      {
        azureId, vmId: { $nin: [null, vmId], $exists: true },
        $or: [{ vmIdSeenAt: { $exists: false } }, { vmIdSeenAt: null }, { vmIdSeenAt: { $lt: readStartedAt } }],
      } as never,
      { $set: { vmId, vmIdSeenAt: readStartedAt }, $unset: { deleting: '' } } as never,
    );
    return replaced.modifiedCount === 1 ? 'replaced' : 'unchanged';
  }

  /** Record the action the worker just issued (powers the cooldown guard) — a targeted update, never a full doc. */
  async recordAction(ctx: OrgContext, azureId: string, action: 'deallocate', at: Date): Promise<void> {
    // A deallocate means the start is no longer wanted: an accepted-start marker left behind would make the box read
    // 'start accepted, waiting' (and be counted as a failed start) for a box the operator or schedule just stopped.
    // An accepted START goes through recordStartAccepted, which stamps the marker.
    await this.coll(ctx).updateOne({ azureId } as never, { $set: { lastAction: action, lastActionAt: at, startAcceptedAt: null } } as never);
  }

  /** Optimistically mirror a MANUAL power/override action so the UI reflects it before the next reconcile. Targeted
   *  $set by `_id` (never a full doc) — updates powerState/desiredState + the merged tags, and (when a power action
   *  was issued) the cooldown guard. The Azure tags remain the source of truth; this is the fast-UI mirror. */
  async applyManualIntent(
    ctx: OrgContext,
    id: string,
    patch: { powerState?: string; desiredState?: string | null; tagsJson?: Record<string, unknown> | null; action?: 'start' | 'deallocate'; at?: Date },
  ): Promise<void> {
    const set: Record<string, unknown> = { lastSeenAt: new Date() };
    if (patch.powerState !== undefined) set.powerState = patch.powerState;
    if (patch.desiredState !== undefined) set.desiredState = patch.desiredState;
    if (patch.tagsJson !== undefined) set.tagsJson = patch.tagsJson;
    if (patch.action) { set.lastAction = patch.action; set.lastActionAt = patch.at ?? new Date(); }
    // A manual stop ends any pending accepted start (see recordAction): the start is no longer wanted.
    if (patch.action === 'deallocate') set.startAcceptedAt = null;
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set } as never);
  }

  /** Mirror a VM's storage/network cost metadata (the cost storage-sync). Targeted $set by _id — never a full doc,
   *  so it won't clobber power/eviction state the worker maintains between syncs. */
  async setStorageMeta(ctx: OrgContext, id: string, meta: { osDiskSku: string | null; osDiskGiB: number | null; dataDiskSku: string | null; dataDiskGiB: number | null; dataDiskMixedSku: boolean; dataDiskTierUnknown: boolean; dataDiskSizeUnknown: boolean; hasStaticIp: boolean | null }): Promise<void> {
    // `dataDiskMixedSku` is REQUIRED, deliberately, not optional (2026-08-29). It was read by the billing
    // partiality marker and written by nothing, so a mixed-tier box reported a confident under-priced figure. An
    // optional field would let the next caller reintroduce exactly that silence; a required one cannot be forgotten.
    // stamp storageSyncedAt as the synced flag (decoupled from osDiskSku so ephemeral-OS VMs aren't "forever unsynced")
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: { ...meta, storageSyncedAt: new Date() } as never });
  }

  /** Stamp the DISPLAY-ONLY workload + $/hr mirror (the worker's best-effort projection pass, design Decision A).
   *  Targeted $set by _id — never a full doc, so it won't clobber the power/eviction/cost-metadata state other
   *  writers maintain between syncs. Each field is set INDEPENDENTLY: a `workload` miss leaves the rates alone and
   *  vice-versa (a hung source for one must not blank the other). `undefined` fields are NOT written (left at their
   *  prior value — the design's "leave at prior value on a miss"); pass `null` to explicitly clear to "unknown". */
  async setProjectionMirror(
    ctx: OrgContext,
    id: string,
    patch: {
      workload?: 'interactive' | 'serving' | 'k8s' | null;
      workloadMirroredAt?: Date;
      computeRatePerHr?: number | null;
      idleRatePerHr?: number | null;
      rateCurrency?: string | null;
      rateStatus?: 'ok' | 'partial' | 'unknown' | null;
      ratesMirroredAt?: Date;
    },
  ): Promise<void> {
    const set: Record<string, unknown> = {};
    if (patch.workload !== undefined) set.workload = patch.workload;
    if (patch.workloadMirroredAt !== undefined) set.workloadMirroredAt = patch.workloadMirroredAt;
    if (patch.computeRatePerHr !== undefined) set.computeRatePerHr = patch.computeRatePerHr;
    if (patch.idleRatePerHr !== undefined) set.idleRatePerHr = patch.idleRatePerHr;
    if (patch.rateCurrency !== undefined) set.rateCurrency = patch.rateCurrency;
    if (patch.rateStatus !== undefined) set.rateStatus = patch.rateStatus;
    if (patch.ratesMirroredAt !== undefined) set.ratesMirroredAt = patch.ratesMirroredAt;
    if (Object.keys(set).length === 0) return; // nothing to mirror this pass — never issue an empty $set
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set as never });
  }

  /** Set/clear the `project` cost-allocation SCALAR on the mirror (the cut-over `setProject` twin) — a targeted $set
   *  by _id, never a full doc, so it won't clobber the power/eviction state other writers maintain between syncs.
   *  The `tagsJson[project]` key is synced separately by the caller (applyManualIntent) — this keeps the scalar
   *  column (used by a project=X per-project budget) in step immediately, not only after the next reconcile heals it. */
  async setProjectScalar(ctx: OrgContext, id: string, project: string | null): Promise<void> {
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: { project } as never });
  }

  /**
   * Set/clear the eviction marker (the worker's spot eviction tracking — preempted while desired-running,
   * recovered), REFUSING a write that describes an earlier moment than the one already recorded.
   *
   * The marker has two writers on different clocks: the event drain applies a provider event's `occurredAt`,
   * which can arrive late or be replayed, and the reconcile worker applies a live observation. Whoever wrote
   * last used to win, so an old `started` could clear an eviction that happened after it and an old eviction
   * could reinstate a marker already cleared — the mirror ending up describing a moment that had been
   * superseded, with nothing in the row to notice it.
   *
   * `observedAt` is what the write CLAIMS to describe, and the filter refuses anything not strictly newer. The
   * reconcile worker passes the instant it READ the box, not the instant it got round to writing — those differ by
   * however long the pass takes, and a fact recorded in between would otherwise be overwritten by a snapshot
   * older than itself.
   */
  async setEvicted(ctx: OrgContext, azureId: string, at: Date | null, observedAt: Date = new Date()): Promise<void> {
    await this.coll(ctx).updateOne(
      {
        azureId,
        // Absent matches a row written before this field existed: it has no claim on any instant, so it yields.
        //
        // STRICTLY earlier, not "earlier or equal". `$lte` was chosen so an idempotent replay could re-write the
        // same fact, but it also let a CONFLICTING fact bearing the identical instant through — an eviction and a
        // recovery stamped the same second are genuinely unorderable, and admitting the second means the later
        // ARRIVAL wins, which is the very thing this guard exists to stop. Refusing it costs nothing for the
        // replay case: a repeat of the same fact leaves the row already holding that value, so the refused write
        // had nothing to change.
        $or: [{ evictionObservedAt: null }, { evictionObservedAt: { $lt: observedAt } }],
      } as never,
      { $set: { evictedAt: at, evictionObservedAt: observedAt } } as never,
    );
  }

  /**
   * INVARIANT for the three methods below (used ONLY by the reconcile worker): a quarantine decision is applied only
   * if no one changed the marker since the observation it rests on.
   *
   * The worker decides from a LIST it took earlier in the pass, but an admin can re-adopt a box (clearing the marker)
   * between that list and the write. Acting on the stale list would re-quarantine a box that was just repaired.
   * The guard is a per-row VERSION, not a timestamp: every marker write bumps `quarantineVersion`, and the worker's
   * write carries the version it saw BEFORE it listed. Equality is a fact about this one row; a timestamp comparison
   * would compare the clocks of different writers (this process, another API instance, Mongo's), which can disagree.
   */

  /** `{azureId → quarantineVersion}` for one account's rows; a row with no field reads 0. Taken BEFORE the
   *  observation (the provider list) the worker later compares it with, so the version predates what was observed. */
  async snapshotQuarantineVersions(ctx: OrgContext, accountId: string): Promise<Map<string, number>> {
    const rows = (await this.coll(ctx).find({ accountId } as never).project({ azureId: 1, quarantineVersion: 1 }).toArray()) as Array<{ azureId: string; quarantineVersion?: number | null }>;
    return new Map(rows.map((r) => [r.azureId, r.quarantineVersion ?? 0]));
  }

  /** Claim this account's existing rows BEFORE reading Azure. A newer pass always supersedes the old token,
   * including a pass that observes a healthy VM and has no marker to clear. A failed newer read conservatively
   * suppresses the older observation; the next successful pass observes again. Marker episodes are unchanged.
   */
  async beginQuarantineObservation(ctx: OrgContext, accountId: string): Promise<{ token: string; versions: Map<string, number> }> {
    const token = randomBytes(16).toString('hex');
    await this.coll(ctx).updateMany({ accountId } as never, { $set: { quarantineObservationId: token } });
    // Another instance may already have replaced the token: never borrow its baseline.
    const rows = await this.coll(ctx).find({ accountId, quarantineObservationId: token } as never)
      .project({ azureId: 1, quarantineVersion: 1 }).toArray();
    return { token, versions: new Map(rows.map(row => [String(row.azureId), Number(row.quarantineVersion ?? 0)])) };
  }

  /** Mark a box quarantined only if it is still unmarked AND its marker version still equals `baseline`.
   *  Baseline 0 also matches a row with no `quarantineVersion` field (an existing row). Returns whether it applied. */
  async markQuarantinedIfUnchanged(ctx: OrgContext, azureId: string, reason: string, baseline: number, observationId?: string): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { azureId, quarantinedAt: null, quarantineVersion: this.versionFilter(baseline), ...(observationId ? { quarantineObservationId: observationId } : {}) } as never,
      // `$set`, not `$inc`: the filter pins the value to `baseline`, and for baseline 0 it also matches an explicit
      // null, on which `$inc` throws. The new version is therefore always exactly baseline + 1.
      { $set: { quarantinedAt: new Date(), quarantineReason: reason, quarantineVersion: baseline + 1 } } as never,
    );
    return r.matchedCount === 1;
  }

  /** Clear the quarantine marker only if it is still set AND its marker version still equals `baseline`.
   *  Returns whether it applied. */
  async clearQuarantineIfUnchanged(ctx: OrgContext, azureId: string, baseline: number, session?: ClientSession, observationId?: string): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { azureId, quarantinedAt: { $ne: null }, quarantineVersion: this.versionFilter(baseline), ...(observationId ? { quarantineObservationId: observationId } : {}) } as never,
      // `$set`, not `$inc` — see markQuarantinedIfUnchanged: an explicit null version matches baseline 0 and `$inc` would throw.
      { $set: { quarantinedAt: null, quarantineReason: null, quarantineVersion: baseline + 1 } } as never,
      session ? { session } : undefined,
    );
    return r.matchedCount === 1;
  }

  /** `get` inside a transaction: the re-adopt finalization reads the row it just tried to clear, in the same snapshot (§13.6.4). */
  async getInSession(ctx: OrgContext, id: string, session: ClientSession): Promise<VmDoc | null> {
    const doc = await this.coll(ctx).findOne({ _id: id } as never, { session }) as VmDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc as never) as VmDoc : null;
  }

  /** `remove` inside a transaction: the release's mirror-row removal commits with its phase and audit fact (§13.6.3). */
  async removeInSession(ctx: OrgContext, id: string, session: ClientSession): Promise<boolean> {
    return (await this.coll(ctx).deleteOne({ _id: id } as never, { session })).deletedCount === 1;
  }

  /** Baseline 0 must also match a MISSING field (rows written before `quarantineVersion` existed); `null` in `$in`
   *  matches an absent field AND an explicit null value. Any other baseline is an exact match. Because the filter pins
   *  the value, the CAS writers `$set` baseline + 1 rather than `$inc` (which throws on an explicit null). */
  private versionFilter(baseline: number): number | { $in: Array<number | null> } {
    return baseline === 0 ? { $in: [0, null] } : baseline;
  }

  /** Record a failed spot start (the DISTINCT block class — capacity/quota/price-too-low/sku-region) + the attempt
   *  time the backoff window measures from. The class is the operator's diagnosis; capacity uses the counter. */
  async recordStartFailure(ctx: OrgContext, azureId: string, cls: 'capacity' | 'quota' | 'spot_price_too_low' | 'sku_region_unavailable' | 'transient' | StartOperatorAction, failures: number, at: Date): Promise<void> {
    // clear lastAction so a prior 'start' can't make the cooldown pre-empt the backoff gate (parity with single-tenant)
    await this.coll(ctx).updateOne({ azureId } as never, { $set: { spotStartFailures: failures, lastStartError: cls, lastActionAt: at, lastAction: null, startAcceptedAt: null } } as never);
  }

  /** Azure ACCEPTED a start command (the seam does not wait for the operation). Arms the cooldown like recordAction
   *  and stamps `startAcceptedAt`, but deliberately leaves spotStartFailures / lastStartError alone: the prior failure
   *  stays on record as "pending" until the box is observed running (clearStartFailures) or fails again
   *  (recordStartFailure nulls startAcceptedAt). */
  async recordStartAccepted(ctx: OrgContext, azureId: string, at: Date): Promise<void> {
    await this.coll(ctx).updateOne({ azureId } as never, { $set: { lastAction: 'start', lastActionAt: at, startAcceptedAt: at } } as never);
  }

  /** Drop a pending accepted-start marker only (the start is no longer wanted while the box is still down) — the
   *  failure class/count and the cooldown stamps are left alone. */
  async clearStartAccepted(ctx: OrgContext, azureId: string): Promise<void> {
    await this.coll(ctx).updateOne({ azureId } as never, { $set: { startAcceptedAt: null } } as never);
  }

  /** Clear the spot-failure streak (a VM observed running / a successful start — no stale backoff on a later restart). */
  async clearStartFailures(ctx: OrgContext, azureId: string): Promise<void> {
    await this.coll(ctx).updateOne({ azureId } as never, { $set: { spotStartFailures: 0, lastStartError: null, startAcceptedAt: null } } as never);
  }

  /** All mirror rows for one account (the quarantine sweep: rows no longer in the org's live managed set). */
  async listByAccount(ctx: OrgContext, accountId: string): Promise<VmDoc[]> {
    return this.coll(ctx).find({ accountId } as never).toArray() as Promise<VmDoc[]>;
  }

  /** Confirm a reserved (pending) server once Azure provisioning returns its real id (the create saga, step 3).
   *  Throws if the reservation vanished (codex) — confirm failure must be explicit, never a silent no-op. */
  /** Store the last ACCEPTED sshKeyObservation (W3) — called ONLY with an already-sanitized value. */
  async setSshObservation(ctx: OrgContext, vmId: string, obs: NonNullable<VmDoc['sshKeyObservation']>): Promise<void> {
    await this.coll(ctx).updateOne({ _id: vmId } as never, { $set: { sshKeyObservation: obs } } as never);
  }

  /**
   * Confirm the client-held reservation without discarding an earlier worker observation.
   * Its version, incarnation and stop/quarantine markers belong to the durable evidence
   * head and cannot be reconstructed merely by observing the VM again. The worker's
   * discovered row yields atomically with its state transferred onto the reservation.
   * A concurrent worker write conflicts with this transaction and is re-read on retry.
   */
  async markProvisioned(ctx: OrgContext, id: string, azureId: string): Promise<void> {
    const workerFields = ['name', 'resourceGroup', 'region', 'size', 'priority', 'maxPrice',
      'evictionPolicy', 'powerState', 'desiredState', 'project', 'tagsJson', 'zones', 'cloudCreatedAt', 'lastSeenAt',
      'observedPowerVersion', 'observedPowerState', 'powerObservedAt', 'observedVmId', 'vmId', 'vmIdSeenAt',
      'lastAction', 'lastActionAt', 'spotStartFailures', 'lastStartError', 'startAcceptedAt',
      'interruptedAt', 'evictedAt', 'evictionObservedAt', 'stopMarkerVersion', 'stopPublicationId',
      'stopClass', 'stopCoverage', 'quarantinedAt', 'quarantineReason', 'quarantineVersion',
      'quarantineObservationId', 'stopHistoryChecks', 'sshKeyObservation', 'workload',
      'computeRatePerHr', 'idleRatePerHr', 'rateCurrency', 'rateStatus', 'workloadMirroredAt', 'ratesMirroredAt'] as const;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.orgStore.withTransaction(async session => {
          const coll = this.coll(ctx);
          const reservation = await coll.findOne({ _id: id } as never, { session });
          if (!reservation) throw new Error(`server reservation ${id} vanished before confirm`);
          this.assertOrgStamp(ctx, reservation);
          if (reservation.deleting) throw new Error('reservation is being deleted; confirmation refused');
          // An HTTP retry must not reset a confirmed row's newer worker observations.
          if (reservation.azureId === azureId) return;
          const discovered = await coll.findOne({ azureId } as never, { session });
          const set: Record<string, unknown> = { azureId, powerState: 'starting', lastSeenAt: new Date(), lastActionAt: null };
          if (discovered) {
            this.assertOrgStamp(ctx, discovered);
            if (discovered._id !== azureId || discovered.accountId !== reservation.accountId || discovered.deleting ||
              (reservation.createdVmId && discovered.vmId && reservation.createdVmId !== discovered.vmId) ||
              (discovered.vmId && !reservation.createdVmId && markedCreateId(discovered.tagsJson) !== id)) {
              throw new Error(`server ${id} could not be confirmed: ${azureId} is held by a row this confirm must not remove`);
            }
            // Transfer observation identity/version and complete marker/version pairs together.
            // Immutable creation identity, SSH assignments and create journal stay on the reservation.
            for (const key of workerFields) if (discovered[key] !== undefined) set[key] = discovered[key];
            const removed = await coll.deleteOne({ _id: discovered._id, orgId: ctx.orgId,
              accountId: reservation.accountId, azureId } as never, { session });
            if (removed.deletedCount !== 1) throw new Error('discovered row changed during confirmation');
          }
          const updated = await coll.updateOne({ _id: id, orgId: ctx.orgId,
            accountId: reservation.accountId } as never, { $set: set } as never, { session });
          if (updated.matchedCount !== 1) throw new Error(`server reservation ${id} vanished before confirm`);
        }, { timeoutMS: 10_000 });
        return;
      } catch (err) {
        // A discovery committed after this transaction's snapshot can still win
        // the unique azureId key. Start a fresh snapshot; never delete outside it.
        if ((err as { code?: number })?.code !== 11000 || attempt === 2) throw err;
      }
    }
  }

  /** A same-name row anywhere in the org (any state, pending included) — the create saga's duplicate-name gate
   *  (codex create-box R2-B2: deterministic per-box Azure resource names collide on a name reuse). */
  async findByName(ctx: OrgContext, name: string): Promise<VmDoc | null> {
    return this.coll(ctx).findOne({ name } as never) as Promise<VmDoc | null>;
  }

  /**
   * Delete a pending-create reservation ONLY IF IT IS STILL ONE (F04-B, 2026-09-08).
   *
   * WHY THIS EXISTS BESIDE `remove`. The reaper decided from a SNAPSHOT and then deleted by `_id` unconditionally.
   * Between those two moments the create saga can call `markProvisioned`, which updates the SAME `_id` to
   * `powerState: 'starting'` with a real `azureId` — and the delete then removes the customer's just-provisioned
   * VM row while the VM exists in Azure and BILLS. That is F04's exact symptom through a narrower window: F04
   * corrected the DECISION, and this closes the gap between the decision and the write.
   *
   * The eligible states are passed in rather than hard-coded so the domain rule stays in the domain module
   * (`PENDING_CREATE_STATES`) — a repository should not own what counts as a reservation.
   *
   * @returns true when a row was actually deleted; false means its owner reclaimed it and NOTHING was removed.
   */
  async removeIfStillPendingCreate(ctx: OrgContext, id: string, eligibleStates: readonly string[], session?: ClientSession, snapshot?: VmDoc): Promise<boolean> {
    const r = await this.coll(ctx).deleteOne({ _id: id, powerState: { $in: eligibleStates },
      ...(snapshot ? { $expr: { $eq: ['$$ROOT', { $literal: snapshot }] } } : {}) } as never, session ? { session } : undefined);
    return r.deletedCount === 1;
  }

  /**
   * LIFE-1 Part P1 — the create flow's record of the VM instance and OS disk it made, on the reservation row (whose
   * `_id` is the create id the VM carries as `spotCreateId`). Written once; the worker records `vmId` separately.
   */
  async recordCreationIdentity(ctx: OrgContext, id: string, identity: { createdVmId: string; createdOsDiskId: string | null }): Promise<void> {
    await this.coll(ctx).updateOne(
      { _id: id } as never,
      { $set: { createId: id, createdVmId: identity.createdVmId, createdOsDiskId: identity.createdOsDiskId } } as never,
    );
  }

  /**
   * LIFE-1 Part P1 — a create that timed out landed as a row the worker discovered (keyed by its ARM id). Before the
   * stale reservation goes, its create id moves onto that row — always, since the VM's `spotCreateId` named this
   * reservation — and the recorded OS-disk identity moves too, but ONLY when it was captured and the discovered row's
   * instance id is the one the create recorded (a different instance is a different VM, whose disk the app did not
   * make). Run in the SAME transaction as the reservation's removal, so neither happens without the other.
   */
  async transferCreateIdentity(ctx: OrgContext, reservation: VmDoc, landed: VmDoc, session?: ClientSession, journal?: Record<string, unknown>): Promise<boolean> {
    // REQ-BOX-TEMPLATE (build decision 3): the attempt's journal fields (`createRequestId`, `payloadHash`, `fromTemplate`,
    // `createProgress`, and `createState`/`createLeftovers` when a requested resource is unverified) travel in the SAME
    // `$set`, i.e. in the same transaction that removes the reservation, so the id is never on neither row nor on both.
    const set: Record<string, unknown> = { ...(journal ?? {}), createId: reservation._id };
    if (reservation.createdVmId && landed.vmId && landed.vmId === reservation.createdVmId) {
      set.createdVmId = reservation.createdVmId;
      set.createdOsDiskId = reservation.createdOsDiskId ?? null;
    }
    // the decision above was made on a SNAPSHOT (review W4B-C2): the write applies only while the destination row still
    // is what was judged — the same instance id and still naming this reservation as its create — otherwise nothing
    const r = await this.coll(ctx).updateOne(
      { _id: landed._id, vmId: landed.vmId ?? null, $or: NAME_GENERATIONS.map((g) => ({ [`tagsJson.${OWNERSHIP_NAMES[g].createId}`]: reservation._id })) } as never,
      { $set: set } as never,
      session ? { session } : undefined,
    );
    return r.matchedCount === 1;
  }

  /**
   * REQ-BOX-TEMPLATE (AC16): a box DISCOVERED after its attempt was reaped (the reservation row is long gone) takes the attempt's
   * journal — request id, hash, template, progress, and `landed-incomplete` when a requested resource is unverified — so a replay
   * of that id finds THIS box instead of starting a second machine. Only a row that carries no request id yet is touched.
   */
  async adoptCreateJournal(ctx: OrgContext, landedId: string, journal: Record<string, unknown>): Promise<boolean> {
    const r = await this.coll(ctx).updateOne(
      { _id: landedId, createRequestId: { $exists: false } } as never,
      { $set: journal } as never,
    );
    return r.matchedCount === 1;
  }

  /** Mark a reservation whose create orchestration TIMED OUT (codex R2-B1): the Azure LRO may still land, so the
   *  row is marked (it keeps consuming cap — honest) instead of deleted; the worker-side reaper resolves it. */
  async markCreateTimedOut(ctx: OrgContext, id: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: { powerState: 'create-timeout', lastSeenAt: new Date() } } as never);
  }
}
