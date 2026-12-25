import { stopCauseProvenance, type StopCauseProvenance } from '../../../../contracts/src';
import { isStartOperatorAction } from '../../../../contracts/src/start-operator-action';
import { KeptDisksService } from './kept-disks.service';
import { DateTime } from 'luxon';
import { nextScheduleTransition } from '../../reconcile-shared/schedule-time';
import { parseHolidays } from '../../reconcile-shared/now';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, Optional, RequestTimeoutException, ServiceUnavailableException } from '@nestjs/common';
import { capabilityEvidenceFromAccount } from '../capabilities/capability-evidence';
import { workerPowerGate } from '../capabilities/worker-power-gate';
import { MongoSettingsRepo } from '../mt-settings/mt-settings.module';
import { RetailPricesService } from '../../pricing/retail-prices.service';
import { VmSizeCatalogService } from '../../pricing/vm-size-catalog.service';
import { RegionCatalogService } from '../../pricing/region-catalog.service';
import { randomBytes } from 'node:crypto';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import type { ObservationOutcome } from '../ownership/ownership.repo';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { CreateTimeoutError, MtVmProvisioner } from './mt-vm-provisioner';
import { liveVmCreateAllowed } from '../../azure/live-vm-create-gate';
import { MongoAuditRepo } from '../repos/audit.repo';
import { EntitlementService } from '../../billing/entitlement.service';
import { AzureOperationError, startBlockReason, onDemandStartBlockReason, ON_DEMAND_START_BLOCKS } from '../../azure/azure-error';
import { pricingKind } from '../vm-priority';
import { maxPriceError } from '../../spot/spot-maxprice';
// BEYOND-SPOT C1 value imports via the relative contract files (repo convention).
import { boxPriorityError, onDemandGuardrailDecision, COST_ESTIMATE_HOURS_PER_MONTH, CREATE_BOX_REGIONS, type BoxEnvironmentV1, type CreateBoxResponseExtrasV1, type CreateBoxIdleV1, type CreateBoxAddressRequestV1 } from '../../../../contracts/src/m12-create-box';
import type { WorkloadType } from '../../../../contracts/src/m9-idle-autostop';
import { SIZE_CATALOG } from '../../../../contracts/src/m15-size-pricing';
import { parseSchedule, scheduleView, TAG, type ScheduleView } from '../../azure/vm-tags';
import { effectiveDesired } from '../../reconcile-shared/desired-state';
import { nowInZone } from '../../reconcile-shared/now';
import { deploymentScheduleTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import { explainPlan, type PlanInput } from '../../reconcile-shared/reconcile-plan';
import { isCapacityBlocked, isQuotaBlocked } from '../../spot/spot-block';
import { backoffWindowEndsAt, type FailureClass } from '../../reconcile-shared/reconcile-backoff';
import { isStartPending } from '../../reconcile-shared/pending-start';
// The CONTRACT's ScheduleInput — the request shape, with optional times and a tz. Aliased at the import so the
// distinction from schedule-validate's NormalizedScheduleInput is visible at every use site.
import type { VmPlan, ScheduleInput as CreateScheduleInput } from '@idlezero/contracts';
import { validateScheduleInput } from './schedule-validate';
import { sshFingerprint } from '../mt-ssh-keys/ssh-fingerprint';
import { MtSshKeysService } from '../mt-ssh-keys/mt-ssh-keys.service';
import { projectBoxSshKeys } from '../mt-ssh-keys/ssh-observation';
import { SSH_OBSERVATION_FRESH_MS } from '../../../../contracts/src/m9-idle-autostop';
import type { BoxSshKeysV1 } from '../../../../contracts/src/m13-ssh-keys';
import type { OrgContext } from '../org.service';
import { UserStore } from '../../users/user-store.service';
import { actorLookupId } from '../actor-name';
import { OwnershipRepo } from '../ownership/ownership.repo';
import { operationView } from '../ownership/ownership-operations.service';
import type { OwnershipOperationViewV1, CreateFromTemplateV1 } from '@idlezero/contracts';
import { CreateJourneyService, createPayloadHash, requestedManifestOf, type CreateProgressPort } from '../mt-box-templates/create-journey.service';
import { MtIdleService } from '../mt-idle/mt-idle.service';
import { BOX_ADDRESS_PORT, type BoxAddressPort } from '../mt-domains/box-address.port';
import { withNoAttempt } from '../mt-box-templates/attempt-marker';
import type { KeptDiskHoldDoc } from '../mt-box-templates/box-template.types';

/** One row of the per-VM audit slice (the mt twin of legacy `GET /vms/:id/audit`). Actor is the org USER id. */
export interface MtVmAuditEntry {
  stopCause?: StopCauseProvenance;
  id: string;
  actorUserId: string;
  /**
   * The actor's display name where one can be resolved, else null — ADDITIVE and optional, so every existing
   * consumer that reads `actorUserId` is unaffected.
   *
   * Why it exists: a timeline whose every row says `68f1c0a2…` tells a reader nothing about who did anything, and
   * the org activity feed already resolves the same ids the same way. Null is a real answer, not a failure: an
   * actor may be a removed user, or may never have been a user at all — `system:reconcile` and `system:access-watch`
   * are the platform acting, and inventing a name for them would be worse than showing the id.
   */
  actorName: string | null;
  action: string;
  detail: string | null;
  createdAt: string; // ISO
}

/** The org-scoped per-VM schedule view (Wave 2): the mirrored schedule tags + the tz the window is expressed in.
 *  Mirrors the web `MtVmSchedule` contract so the SaaS box-detail schedule card swaps mock→real as a seam flip. */
export interface MtVmSchedule extends ScheduleView {
  tz: string;
  /**
   * The schedule's next open or close, strictly after now, as an instant (2026-09-22) — the "next: opens Mon 08:00
   * (in 14h)" preview the legacy screen had and the SaaS rewrite dropped. Wall-clock in `tz`, holidays skipped. It is the
   * SCHEDULE's next transition, not a power promise: an active manual override, capacity or an admin switch-off can keep
   * the box where it is. null when the schedule is off. Optional: additive.
   */
  nextTransition?: { kind: 'open' | 'close'; atIso: string } | null;
}

/** ONE builder for the schedule response (read and write), so the two cannot disagree about the preview. */
export function scheduleResponse(tags: Record<string, string>, tz: string, now: Date = new Date(), holidays: ReadonlySet<string> = parseHolidays()): MtVmSchedule {
  const view = scheduleView(tags);
  const parsed = parseSchedule(tags);
  const next = parsed.enabled ? nextScheduleTransition(parsed, DateTime.fromJSDate(now, { zone: tz }), holidays) : null;
  return { ...view, tz, nextTransition: next ? { kind: next.kind, atIso: next.at.toUTC().toISO() as string } : null };
}

export interface CreateServerSpec {
  accountId: string;
  name: string;
  region: string;
  size: string;
  maxPrice?: number;
  priority?: 'spot' | 'on-demand'; // BEYOND-SPOT C1 — default 'spot'; on-demand rejects maxPrice, allows B-series
  confirmOnDemand?: boolean; // §5.5 guardrail: acknowledges an over-threshold on-demand spend
  project?: string | null;
  // Create-box live fields (design/CREATE-BOX-LIVE-DESIGN.md §3.1 — the @idlezero/contracts CreateBoxRequestV1 shape;
  // ALL optional = additive). Enforced by the DTO grammar + the provisioner's live-path gates.
  sshPublicKey?: string;
  osDiskGb?: number;
  dataDiskGb?: number;
  existingDataDiskId?: string; // LIFE-1 Part D5: attach this kept disk instead of creating a data disk
  // SERVER-SET (never from the client — the DTO whitelist rejects it): the instance the pre-spend check approved
  existingDataDiskInstanceId?: string;
  publicIp?: boolean; // default true (a public box also REQUIRES sshSourceCidr — never internet-open)
  sshSourceCidr?: string;
  schedule?: CreateScheduleInput; // optional active-hours window set at birth (TZ-3); tz is the box's own zone
  /** SERVER-SET (never from the client — the DTO whitelist rejects it): the zone the worker will read this box's window
   *  in — the box's own tz → the org default → SCHEDULE_TZ (`scheduleTzFor`). The provisioner uses it to bound the
   *  birth override at the schedule's next close; it is NOT written to the box's `scheduleTz` tag (the org default is
   *  resolved live by the worker, so a later change of it must still take effect). Set only when a schedule is enabled.
   *  Lives on this service-owned type, not in @idlezero/contracts, so the wire contract is unchanged. */
  scheduleTz?: string;
  provisionMode?: 'mock' | 'live'; // DEV per-box mock-vs-real choice; 'live' honoured ONLY when IDLEZERO_ALLOW_LIVE_CREATE
  // is on (else 400), 'mock' always mocks, omitted follows the gate (see MtVmProvisioner.resolveLiveDecision).
  /** REQ-BOX-TEMPLATE: the journaled create id (UUID). Present ⇒ the attempt is recorded on the reservation row and a retry finds it. */
  requestId?: string;
  /** REQ-BOX-TEMPLATE: the template version this create was prefilled from (requires `requestId`). */
  fromTemplate?: CreateFromTemplateV1;
  /** UI-P1-003 wave 6: the wizard's purpose — stored on the row and written as the `environment` tag at a live create. */
  environment?: BoxEnvironmentV1;
  /** UI-P1-003 wave 6: the workload the wizard's answers describe — recorded on the row and applied as the M9 workload (settleAndAudit). */
  workloadType?: WorkloadType;
  /** UI-F-005: the wizard's idle choice — applied as the box's per-VM M9 idle policy after it exists (settleAndAudit); absent = org default. */
  idle?: CreateBoxIdleV1;
  /** UI-F-008: the wake address — map `<name>.<domain>` on this verified domain after the box exists (ensureAddress); never fails the create. */
  address?: CreateBoxAddressRequestV1;
}

/** UI-F-008: the two response fields the wake address answers with (at most one is set). */
type AddressAnswer = Pick<CreateBoxResponseExtrasV1, 'address' | 'addressNotMapped'>;

export interface SafeVm {
  id: string;
  azureId: string;
  /** The org account this box is reached through — the caller's own id, never another org's (2026-09-19). */
  accountId: string;
  name: string;
  region: string;
  size: string;
  priority: string;
  powerState: string;
  desiredState: string | null;
  project: string | null;
  // SPOT health (operator observability — the dashboard's aggregate "N blocked" needs to resolve to WHICH box, why).
  // The four spot blocks stay DISTINCT (DOMAIN §4 — capacity ≠ quota ≠ price-too-low ≠ sku-unavailable).
  maxPrice: number | null; // the spot bid ceiling (-1 = up to on-demand)
  lastStartError: string | null; // the DISTINCT block class: capacity | quota | spot_price_too_low | sku_region_unavailable
  startBlockReason: string | null; // the operator-facing action for that class (raise quota / raise max-price / change SKU…)
  capacityBlocked: boolean; // derived: lastStartError === 'capacity' (no capacity NOW — wait/retry)
  quotaBlocked: boolean; // derived: lastStartError === 'quota' (raise the subscription quota)
  startAcceptedAt?: string | null; // Azure accepted the last start and the box has not been observed running yet (absent otherwise; stamped on every accepted start, not only after a failure)
  priorStartError?: string | null; // the failure class still on record while startAcceptedAt is set — shown as 'previous failure', not as a current block
  spotStartFailures: number; // consecutive failed spot starts (the capacity streak)
  evictedAt: string | null; // ISO — set when Azure preempted a running spot VM; cleared on recovery
  stopCauseMarker?: import('../../../../contracts/src/stop-causes').StopCauseMarker;
  quarantinedAt: string | null; // ISO — set when the mirror left the org's live managed set
  quarantineReason?: string | null; // WHY the VM was quarantined (tag-drift | not-found | unknown — see MtReconcileService.determineQuarantineReason)
  // Backoff state (S6 safety, operator visibility): whether the VM is in exponential backoff and when to retry.
  backoffActive: boolean; // true when inside the backoff window (start should be skipped this tick)
  nextRetryAt: string | null; // ISO — when the backoff window expires; null when not in backoff
  retryCount: number; // the number of consecutive failed starts (mirrors spotStartFailures for API clarity)
  // DISPLAY-ONLY mirror (design/track-b/saas-backend-wiring Decision A) — the SaaS Boxes "Type" + "$/hr" columns. All
  // OPTIONAL: a not-yet-mirrored row simply omits them and the UI degrades to `—` (the behavior it already shows).
  // COST-HONESTY (DOMAIN §3): an unknown rate is null (UI shows `—`, never $0); a PARTIAL idle component → rateStatus
  // 'partial' + idleRatePerHr null (a partial disk+IP figure must never present as a complete idle rate).
  workload?: 'interactive' | 'serving' | 'k8s'; // the EFFECTIVE workload (M9 authoritative; this is the display mirror)
  computeRatePerHr?: number | null; // running compute $/hr; null = unknown → `—`, NEVER $0
  idleRatePerHr?: number | null; // disk + public-IP $/hr that keeps billing while asleep; null when partial/unknown (§3)
  rateCurrency?: string; // currency of the $/hr figures (omitted when no rate is known)
  rateStatus?: 'ok' | 'partial' | 'unknown'; // so the UI never reads a partial figure as the whole truth
  workloadMirroredAt?: string; // ISO — distinguishes "unknown" vs "not yet mirrored" vs "stale" (diagnosability §3.7)
  ratesMirroredAt?: string; // ISO — ditto for the rates
  // W3 (design 2026-07-19 rev 6): per-assigned-key installed verdicts (advisory; evidence-fresh; comparison only).
  sshKeys?: BoxSshKeysV1;
  /** LIFE-1 W6: a delete of this box is in flight (the row carries the delete fence). Absent = no fence on the row. */
  deleting?: true;
  /** LIFE-1 W6: the zones the box is pinned to ([] = regional). Absent = not read yet — never guessed regional. */
  zones?: string[];
  /** Ownership operations (design §13, AC12): an UNFINISHED adopt / repair / release / re-adopt of this box. Absent = none. Detail projection only. */
  ownershipOperation?: OwnershipOperationViewV1;
  // REQ-BOX-TEMPLATE (design §3.1, additive, all optional): the identity of the create that made this row, and a create that did
  // not end cleanly. Absent on a row made without a request id.
  createRequestId?: string;
  fromTemplate?: CreateFromTemplateV1;
  createState?: 'compensation-unresolved' | 'landed-incomplete';
  createLeftovers?: Array<{ kind: string; id: string; name: string; status: 'removed' | 'failed' | 'unknown' }>;
  /** UI-P1-003 wave 6 (additive): the purpose chosen at create. Absent on a box created without one (or before the field). */
  environment?: BoxEnvironmentV1;
}
/** The backoff fields of SafeVm, from the worker's one window calculation (`backoffWindowEndsAt`). */
function backoffProjection(failures: number, lastAttemptAt: Date | null, cls: FailureClass, nowMs: number): { backoffActive: boolean; nextRetryAt: string | null } {
  const ends = backoffWindowEndsAt(failures, lastAttemptAt, cls);
  const active = ends !== null && nowMs < ends.getTime();
  return { backoffActive: active, nextRetryAt: active && ends ? ends.toISOString() : null };
}

export function toSafe(v: VmDoc, nowMs = Date.now()): SafeVm {
  // An on-demand box can carry only the classes that exist without a bid; anything else on its row (a spot class
  // left from before, or a misfiled value) is not shown as its reason (2026-09-19).
  const raw = v.lastStartError ?? null;
  const recordedStartError = v.priority === 'spot' || raw === null || ON_DEMAND_START_BLOCKS.includes(raw) || isStartOperatorAction(raw) ? raw : null;
  // A start Azure ACCEPTED while a failure is still on record, and the box not yet observed running: the old failure
  // is a "previous failure", not a current block — so no block reason, no capacity/quota flag, no backoff countdown
  // (the worker treats that state the same way: no backoff skip — its next converge records the accepted-but-not-running
  // start as a failure and only then backs off).
  // Only a real instant counts (a string or an invalid Date from a damaged row is not pending), and only while a
  // start is still wanted: a box that wants to be stopped is not 'waiting' for anything.
  const pending = isStartPending(v);
  const lastStartError = pending ? null : recordedStartError;
  const safe: SafeVm = {
    id: v._id, azureId: v.azureId, accountId: v.accountId, name: v.name, region: v.region, size: v.size, priority: v.priority,
    powerState: v.powerState, desiredState: v.desiredState, project: v.project,
    maxPrice: v.maxPrice ?? null,
    lastStartError,
    // The SPOT booleans below stay spot-only (they drive the spot counters and alerts — codex C1-major: no spot-block
    // leak). The REASON is per kind (2026-09-19): an on-demand box gets its own wording for the three classes that
    // can stop it, and never a spot one such as "raise the max-price" — it has no bid to raise.
    startBlockReason: v.priority === 'spot' ? startBlockReason(lastStartError) : onDemandStartBlockReason(lastStartError),
    capacityBlocked: v.priority === 'spot' && lastStartError === 'capacity',
    quotaBlocked: v.priority === 'spot' && lastStartError === 'quota',
    spotStartFailures: v.spotStartFailures ?? 0,
    evictedAt: v.evictedAt ? v.evictedAt.toISOString() : null,
    stopCauseMarker: v.stopPublicationId ? { provenance: 'durable', classification: v.stopClass ?? 'unresolved', coverage: v.stopCoverage ?? undefined }
      : v.evictedAt ? { provenance: 'legacy' } : undefined,
    quarantinedAt: v.quarantinedAt ? v.quarantinedAt.toISOString() : null,
    // Backoff state (S6): ONE window from the worker's own policy, so "in backoff" and "next attempt at" agree; the
    // deadline is reported only while the window is open (null otherwise, as the field's contract says).
    ...(pending
      ? { backoffActive: false, nextRetryAt: null }
      : backoffProjection(v.spotStartFailures ?? 0, v.lastActionAt ?? null, (lastStartError ?? 'capacity') as FailureClass, nowMs)),
    retryCount: v.spotStartFailures ?? 0,
  };
  if (pending && v.startAcceptedAt) {
    safe.startAcceptedAt = v.startAcceptedAt.toISOString();
    safe.priorStartError = recordedStartError;
  }
  // PURE projection of the worker's mirror fields — only present when actually mirrored (an un-mirrored row stays
  // bare → the UI's `—` degrade). null is a DISTINCT "known-unknown" rate and is projected as-is (never coerced to 0).
  if (v.workload != null) safe.workload = v.workload;
  if (v.computeRatePerHr !== undefined) safe.computeRatePerHr = v.computeRatePerHr;
  if (v.idleRatePerHr !== undefined) safe.idleRatePerHr = v.idleRatePerHr;
  if (v.rateCurrency != null) safe.rateCurrency = v.rateCurrency;
  if (v.rateStatus != null) safe.rateStatus = v.rateStatus;
  if (v.workloadMirroredAt != null) safe.workloadMirroredAt = v.workloadMirroredAt.toISOString();
  if (v.ratesMirroredAt != null) safe.ratesMirroredAt = v.ratesMirroredAt.toISOString();
  // W3 SSH-key verdicts (design rev 6): comparison verdicts only — raw observed fingerprints never leave the
  // server; freshness over SERVER receive time (an old ✓ never renders fresh). Absent snapshot → field omitted.
  const sshKeys = projectBoxSshKeys(v.assignedSshKeys, v.sshKeyObservation ?? null, nowMs, SSH_OBSERVATION_FRESH_MS);
  if (sshKeys) safe.sshKeys = sshKeys;
  if (v.deleting) safe.deleting = true;
  if (Array.isArray(v.zones)) safe.zones = v.zones;
  if (v.quarantineReason != null) safe.quarantineReason = v.quarantineReason;
  if (typeof v.createRequestId === 'string') safe.createRequestId = v.createRequestId;
  if (v.fromTemplate) safe.fromTemplate = v.fromTemplate;
  if (v.createState) safe.createState = v.createState;
  if (v.createState && Array.isArray(v.createLeftovers)) safe.createLeftovers = v.createLeftovers;
  if (v.environment) safe.environment = v.environment;
  return safe;
}

/**
 * Org-scoped VM mirror (the vms cut-over). Reads are bound to the caller's org collection via MongoVmsRepo
 * (physical isolation, like accounts). The mirror is POPULATED by the reconcile worker per-org (the worker
 * cut-over writes through `syncFromAzure`); the read API exposes only the org's own VMs. VMs are not secret —
 * the safe view is just a clean projection.
 */
@Injectable()
export class MtVmsService {
  private readonly log = new Logger(MtVmsService.name);
  constructor(
    private readonly repo: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly entitlement: EntitlementService,
    private readonly auditRepo: MongoAuditRepo,
    private readonly provisioner: MtVmProvisioner,
    // TZ-4: @Optional so the 3 direct test constructions keep working (they fall back to the env tz, their existing
    // assertion); production DI supplies it so the schedule VIEW shows the same org-default tz the worker converges on.
    @Optional() private readonly settingsRepo?: MongoSettingsRepo,
    @Optional() private readonly rates?: RetailPricesService,
    // M16: validate create sizes against the account/region's LIVE Azure catalog. @Optional so the direct test
    // constructions (which don't wire it) fall back to the static SIZE_CATALOG.
    @Optional() private readonly sizeCatalog?: VmSizeCatalogService,
    // W3: enrich the create-time assignedSshKeys snapshot with the matching saved key's label/id. @Optional so
    // direct test constructions keep working; enrichment is best-effort and never blocks a create.
    @Optional() private readonly sshKeys?: MtSshKeysService,
    // M17: validate the create REGION against the account's LIVE region catalog. @Optional (fallback to CREATE_BOX_REGIONS).
    @Optional() private readonly regionCatalog?: RegionCatalogService,
    /**
     * Resolves actor ids to display names for the per-VM timeline. `UsersModule` is @Global, so production DI
     * always supplies this; it is @Optional only because the many hand-built unit tests construct this service
     * positionally and must keep compiling. It is APPENDED LAST on purpose: inserting it mid-list silently shifts
     * every positional argument after it, so a caller passing `regionCatalog` would have been passing it as `users`
     * — a break that type-checks in tests using `as never` and would have surfaced as an inexplicable runtime null. Absent, the timeline degrades to bare ids rather than failing —
     * and because a silent degradation that 'reads healthy while measuring nothing' is the exact hazard this
     * repo has hit four times, an e2e over the REAL module graph asserts a name actually resolves.
     */
    @Optional() private readonly users?: UserStore,
    // LIFE-1 Part D5: checks a kept disk before a create spends anything. APPENDED LAST for the positional reason above;
    // without it a create that names a kept disk is refused, never guessed.
    @Optional() private readonly keptDisks?: KeptDisksService,
    // Ownership operations (design §13): the box page shows "a change to this VM's tags is not yet confirmed" from the
    // registry document. APPENDED LAST for the positional reason above; absent, the view is simply not projected.
    @Optional() private readonly ownership?: OwnershipRepo,
    // REQ-BOX-TEMPLATE: the create journal (request id, replay, the kept-disk hold, the outcome). @Optional and LAST for the same
    // positional reason; production DI always supplies it — pinned by test/box-templates-wired-adversarial.e2e-spec.ts, because an
    // absent one would silently run every create as an id-less create (and read as healthy while journaling nothing).
    @Optional() @Inject(CreateJourneyService) private readonly journey?: CreateJourneyService,
    // UI-P1-003 W6: a create that names `workloadType` applies it as the box's M9 workload through the SAME service call the
    // box page's "Workload type" card uses (PUT /mt/idle/vms/:id/workload → MtIdleService.putWorkload). @Optional and LAST for
    // the positional reason above; a create that names a workload while it is absent is refused before anything is reserved.
    // UI-F-005: the same service applies a named `idle` choice through the Idle auto-sleep card's call (MtIdleService.putVmPolicy).
    @Optional() private readonly idle?: MtIdleService,
    // UI-F-008: the wake-address port (the @Global MtBoxAddressModule's adapter over MtDomainsService.ensureBoxAddress — a token,
    // because MtVmsModule → MtDomainsModule would close an import loop). @Optional and LAST for the positional reason above; absent,
    // a create that names `address` is still created and answered `addressNotMapped: unavailable`. Its resolution in the booted
    // app is pinned by test/mt-create-box.e2e-spec.ts.
    @Optional() @Inject(BOX_ADDRESS_PORT) private readonly boxAddress?: BoxAddressPort,
  ) {}

  /** The org-default schedule tz (TZ-4) for the schedule VIEW — mirrors the worker's middle fallback so the display
   *  never disagrees with the power the worker will apply. Env fallback when settings are absent/unavailable. */
  private async orgScheduleTz(ctx: OrgContext): Promise<string> {
    const env = deploymentScheduleTz();
    try {
      return (await this.settingsRepo?.load(ctx))?.scheduleTzDefault || env;
    } catch {
      return env; // a settings blip must not break a read; the worker degrades the same way
    }
  }

  /**
   * The ONE rule for the zone a box's schedule window is expressed in: the box's own `scheduleTz` tag → the org default
   * → the deployment default (SCHEDULE_TZ). The read, the plan preview and the schedule write all call this, so what the
   * owner sees and validates is the zone the reconcile worker enforces.
   */
  async scheduleTzFor(ctx: OrgContext, tags: Record<string, string> | undefined): Promise<string> {
    return resolveScheduleTz(tags, await this.orgScheduleTz(ctx), deploymentScheduleTz());
  }

  async list(ctx: OrgContext): Promise<SafeVm[]> {
    // ONE clock for the whole list, passed explicitly: `.map(toSafe)` would hand the array INDEX to `toSafe` as its `nowMs`
    // argument, so every backoff / freshness computation in the box list ran against the wrong clock (T6 list bug).
    const nowMs = Date.now();
    const boxes = (await this.repo.list(ctx)).map((v) => toSafe(v, nowMs));
    // REQ-BOX-TEMPLATE (AC16): a reaped create that is not yet resolved is listed with its intended identities until it is
    if (this.journey) boxes.push(...(await this.journey.reapedRows(ctx)).map((v) => toSafe(v, nowMs)));
    return boxes;
  }

  /**
   * Create a SPOT server in the caller's org, ENFORCING the plan's server cap atomically (reserve → provision →
   * confirm saga). The reservation (a pending vms doc) counts toward the cap inside a transaction, so two
   * concurrent creates can't exceed it (402 PLAN_LIMIT otherwise — no Azure call). SPOT-ONLY (never on-demand).
   *
   * ⚠️ The Azure provisioning step is MOCKED here. The LIVE create (real @azure/arm-compute spot VM = real money +
   * irreversible) is GATE-D — owner sign-off, NEVER autonomous (the no-azure-vm-mutations rule). Swapping in the
   * real provisioner is a deploy-time change behind this seam; the cap/saga is unchanged.
   */
  async createServer(ctx: OrgContext, spec: CreateServerSpec): Promise<SafeVm & { deduplicated?: true } & CreateBoxResponseExtrasV1> {
    // REQ-BOX-TEMPLATE (design §3.2 (1)–(3)): a journaled create is looked up BEFORE anything else, so a retry whose first attempt
    // already created the box (name now taken) finds it instead of failing the name gate. The answers carry NO `attempt: 'none'`
    // marker — a replay is about an attempt that exists. An id-less create skips all of this: exactly today's behaviour.
    const journey = this.journey;
    const requestId = journey ? (spec.requestId ?? null) : null;
    if (spec.fromTemplate && !spec.requestId) {
      throw new BadRequestException('a create from a template must carry a requestId'); // no id ⇒ no attempt to mark
    }
    const hash = requestId ? createPayloadHash(spec) : null;
    if (journey && requestId && hash) {
      const dup = await journey.replay(ctx, requestId, hash);
      if (dup) {
        const existing = await this.repo.get(ctx, dup.boxId);
        if (existing) return this.replayAnswer(ctx, spec, existing);
        // the row vanished between the lookup and this read: the next replay answers from its tombstone
        throw new HttpException({ statusCode: HttpStatus.CONFLICT, code: 'CREATE_DELETED', message: 'the machine this create made is gone — create another with a new id (a new id is a new machine)' }, HttpStatus.CONFLICT);
      }
    }
    // Everything up to the reservation is a rejection that left NO attempt behind: when the request is journaled, it carries
    // `attempt: 'none'` — the only signal (besides `failed-safely`) that ends the client's journal. After the reservation, or
    // once an earlier attempt is known to exist, the exception goes out as it is.
    const st = { reserved: false, attemptExists: false };
    try {
      return await this.createServerBody(ctx, spec, { requestId, hash, journey, st });
    } catch (err) {
      if (requestId && hash && journey && !st.reserved && !st.attemptExists && err instanceof HttpException) {
        // "No attempt exists" is a claim, so it is checked ONCE MORE at the moment it is made: a concurrent submit of this very id
        // can have created its row after the replay look at the top and before this rejection (e.g. the name gate seeing ITS box).
        // Marking that rejection `attempt: 'none'` would end the client's journal while the attempt is alive. If an attempt exists
        // now, the caller gets the replay answer (unmarked) instead.
        const now = await journey.replay(ctx, requestId, hash);
        const existing = now ? await this.repo.get(ctx, now.boxId) : null;
        if (existing) return this.replayAnswer(ctx, spec, existing);
        throw withNoAttempt(err);
      }
      throw err;
    }
  }

  private async createServerBody(
    ctx: OrgContext, spec: CreateServerSpec,
    j: { requestId: string | null; hash: string | null; journey: CreateJourneyService | undefined; st: { reserved: boolean; attemptExists: boolean } },
  ): Promise<SafeVm & { deduplicated?: true } & CreateBoxResponseExtrasV1> {
    const { requestId, hash, journey, st } = j;
    // 0) the account MUST belong to THIS org (codex BLOCKER) — never consume cap / provision under a foreign account
    const account = await this.accounts.get(ctx, spec.accountId);
    if (!account) throw new BadRequestException('no such account in this organization');
    // UI-P1-003 W6: a workload type that could not be applied is never silently dropped — refused before any reservation.
    if (spec.workloadType && !this.idle) throw new ServiceUnavailableException('the workload type cannot be applied right now — create without it, or try again later');
    // UI-F-005: the same for an idle choice — refused before any reservation rather than created without it.
    if (spec.idle !== undefined && !this.idle) throw new ServiceUnavailableException('the idle choice cannot be applied right now — create with the organisation default, or try again later');

    // CAPABILITY ENFORCEMENT (design/CAPABILITY-MANAGEMENT-DESIGN.md §6): if an org-admin DISABLED create for this
    // account → 403 capability-disabled BEFORE any slot reservation or Azure call (no side effect). The GRANT side
    // (scopeRg / roles) stays the provisioner's own typed `no-granted-scope` refusal — this is only the intent gate.
    // `account` is the raw AccountDoc here, so the resolved create intent is read directly (no extra DB round-trip).
    if (capabilityEvidenceFromAccount(account).capabilityIntent?.create === false) {
      throw new ForbiddenException('capability-disabled: create is disabled for this account by an org-admin');
    }

    // M17 — validate the region against the account's LIVE region catalog (not the hardcoded 5). Falls back to the
    // static CREATE_BOX_REGIONS when the catalog isn't wired (direct test construction). In this env the catalog is
    // the static-fallback subset, so only those regions create here; the owner's Azure exposes the full live list.
    if (this.regionCatalog) {
      const rc = await this.regionCatalog.list(ctx, spec.accountId);
      if (!rc.regions.some((r) => r.name === spec.region)) throw new BadRequestException(`region ${spec.region} is not available for this subscription`);
    } else if (!(CREATE_BOX_REGIONS as readonly string[]).includes(spec.region)) {
      throw new BadRequestException('region must be a valid Azure region');
    }

    // BEYOND-SPOT C1: validate the priority/size/maxPrice combination (on-demand rejects maxPrice; spot needs a
    // spot-capable size; on-demand may use a B-series). SAME pure validator the wizard assists with.
    const priority: 'spot' | 'on-demand' = spec.priority ?? 'spot';
    // DEV provision-mode DOUBLE-GATE (owner rule 2026-07-25): fail FAST — refuse a 'live' request before reserving any
    // cap slot / touching Azure when the deployment gate is off. `dec.live` then drives the on-demand guard below so a
    // 'mock' box is never blocked by the "on-demand live not wired" rule. The provisioner re-checks (defense-in-depth).
    const liveOff = MtVmProvisioner.liveGateOffReason(); // BOTH switches (BOX-GATE-01): deployment gate + per-run consent
    const dec = MtVmProvisioner.resolveLiveDecision(spec.provisionMode, liveOff === null, liveOff);
    if (dec.refuse) throw new BadRequestException(dec.refuse);
    // M16 — validate the size against the account/region's LIVE Azure catalog (not the hardcoded list): it must
    // EXIST there, not be restricted for this subscription, and (for spot) be spot-capable. Falls back to the static
    // SIZE_CATALOG only when the catalog service isn't wired (direct test construction).
    let isKnownSize: (sz: string) => boolean;
    let isSpotCapable: (sz: string) => boolean;
    if (this.sizeCatalog) {
      const cat = await this.sizeCatalog.catalog(ctx, spec.accountId, spec.region);
      const catSize = cat.sizes.find((s) => s.name === spec.size);
      if (catSize?.restricted) throw new BadRequestException(`${spec.size} is restricted in ${spec.region} for this subscription — choose another size`);
      isKnownSize = (sz) => cat.sizes.some((s) => s.name === sz && !s.restricted);
      isSpotCapable = (sz) => cat.sizes.find((s) => s.name === sz)?.spotCapable === true;
    } else {
      isKnownSize = (sz) => SIZE_CATALOG.some((e) => e.size === sz);
      isSpotCapable = (sz) => SIZE_CATALOG.find((e) => e.size === sz)?.spotCapable === true;
    }
    const pErr = boxPriorityError(priority, spec.size, spec.maxPrice, isKnownSize, isSpotCapable);
    if (pErr) throw new BadRequestException(pErr);
    // on-demand LIVE create FAILS CLOSED (codex C1-blocker): the regular-VM ARM path (createRegularVm, priority=Regular,
    // no maxPrice) is NOT wired — the provisioner would call createSpotVm (a SPOT VM with maxPrice) for an on-demand
    // request. So whenever live create is on, an on-demand attempt is refused (the mock path still works). The distinct
    // IDLEZERO_ALLOW_LIVE_ON_DEMAND_CREATE flag only becomes meaningful once createRegularVm dispatches by priority.
    if (priority === 'on-demand' && dec.live) {
      throw new BadRequestException('on-demand LIVE create is not wired yet (the regular-VM ARM path is a future GATE-D step) — the mock path still works');
    }
    // spot max-price domain rule (shared, §3.6): reject 0 / sub-$0.001 caps that guarantee instant eviction (SPOT only —
    // boxPriorityError already refused maxPrice on on-demand). Fractional bids ($0.50) are valid.
    if (priority === 'spot' && spec.maxPrice != null) {
      const invalid = maxPriceError(spec.maxPrice);
      if (invalid) throw new BadRequestException(invalid);
    }
    // LIFE-1 Part D5: a kept disk instead of a new one — checked HERE, before any cap slot or Azure write
    if (spec.existingDataDiskId) {
      if ((spec.dataDiskGb ?? 0) > 0) throw new BadRequestException('choose a new data disk OR a kept disk, not both');
      if (!dec.live) throw new BadRequestException('a kept disk can only be attached to a real box (live create)');
      if (!this.keptDisks) throw new BadRequestException('using a kept disk is not available on this server');
      const { instanceId } = await this.keptDisks.assertUsableForNewBox(ctx, account, spec.existingDataDiskId, spec.region);
      spec = { ...spec, existingDataDiskInstanceId: instanceId };
    }
    // REQ-BOX-TEMPLATE (design §3.2 "Template check", R3-05/F1-05): the template version must exist in this org and be the one the
    // form was filled from; with a kept disk, the single-use reference must be `available` and the disk the very instance the
    // template saved (DISK_REPLACED / TEMPLATE_REFERENCE_CONSUMED) — all before the hold, the cap slot or any Azure write.
    if (spec.fromTemplate && journey) {
      await journey.checkTemplate(ctx, spec.fromTemplate, spec.existingDataDiskId && spec.existingDataDiskInstanceId
        ? { diskId: spec.existingDataDiskId, instanceId: spec.existingDataDiskInstanceId } : null);
    }

    // C1 §5.5 on-demand spend guardrail (owner GATE-A answer 5). Compute this box's 24/7 compute-only monthly + the
    // org's existing on-demand monthly; a confirm-over-threshold needs an explicit ack, a hard cap BLOCKS. Cost is
    // null-not-$0: an unknown estimate can never PROVE a breach → it never blocks (honest degrade).
    if (priority === 'on-demand') {
      const settings = await this.settingsRepo?.load(ctx);
      const thisMonthlyUsd = await this.onDemandMonthly(spec.size, spec.region);
      const existingOnDemandMonthlyUsd = await this.orgOnDemandMonthly(ctx);
      const decision = onDemandGuardrailDecision({
        thisMonthlyUsd,
        existingOnDemandMonthlyUsd,
        confirmThresholdUsd: settings?.onDemandConfirmThresholdUsd ?? null,
        monthlyCapUsd: settings?.onDemandMonthlyCapUsd ?? null,
        confirmed: spec.confirmOnDemand === true,
      });
      if (decision.kind === 'over-cap') {
        throw new BadRequestException(`this on-demand box would push the org's on-demand spend to ~$${Math.round(decision.totalMonthlyUsd)}/mo, over the $${decision.capUsd}/mo cap — raise the cap in Settings or pick a smaller size/spot`);
      }
      if (decision.kind === 'confirm-required') {
        throw new BadRequestException(`ON_DEMAND_CONFIRM_REQUIRED: this box costs ~$${Math.round(decision.thisMonthlyUsd)}/mo running 24/7 (compute only) — confirm to create an on-demand VM`);
      }
    }

    // active-hours schedule (TZ-3): reject a bad window BEFORE reserving a cap slot / provisioning — the SAME
    // pure validator the schedule-PUT path uses (§3.6, consistency), against the box's OWN tz (per-box → env;
    // the org-default layer inserts here in TZ-4). A disabled/absent schedule is a no-op (box keeps scale-to-zero).
    // The zone the schedule is read in (box tz -> org default -> SCHEDULE_TZ), resolved ONCE and used for BOTH the
    // validation below and the provisioner handoff, so they cannot disagree (P-18: they were two separate calls).
    // An EXPLICIT tz is passed through as given so validateScheduleInput can refuse a bad one (a 400, never a silent
    // fallback); only an ABSENT tz resolves through `scheduleTzFor`.
    const scheduleTz = spec.schedule?.enabled ? (spec.schedule.tz ?? (await this.scheduleTzFor(ctx, {}))) : undefined;
    if (spec.schedule?.enabled) {
      // INPUT validation is strict (§5.1): if the user EXPLICITLY picked a tz it must be a real zone — a typo is a
      // 400, not a silent run in the wrong timezone. Only an ABSENT tz falls back — to the org default, then the
      // deployment default (the same chain the worker and the birth-override bound use; until 2026-10-27 this step
      // skipped the org default and validated in the deployment zone). This differs from resolveScheduleTz's lenient
      // RUNTIME fallback (which defends the worker against a bad STORED tag; it never validates fresh user input).
      const serr = validateScheduleInput(
        { enabled: true, openUk: spec.schedule.openUk ?? null, closeUk: spec.schedule.closeUk ?? null, days: spec.schedule.days ?? [] },
        scheduleTz as string,
      );
      if (serr) throw new BadRequestException(serr);
    }

    // duplicate-name gate (codex create-box R2-B2): per-box Azure resource names are deterministic (<name>-nic/-ip/
    // -nsg/-osdisk), so a same-name row ANYWHERE in the org — pending, timed-out, or live — refuses the create.
    if (await this.repo.findByName(ctx, spec.name)) {
      throw new ConflictException(`a box named "${spec.name}" already exists in this organization — pick another name`);
    }

    // Hand the SAME zone to the provisioner so it bounds the birth override at the close the worker will actually enforce
    // (review P-3: it used to fall back to the deployment zone, skipping the org default).
    if (scheduleTz !== undefined) spec = { ...spec, scheduleTz };

    const id = 'v' + randomBytes(12).toString('hex');
    // REQ-BOX-TEMPLATE (design §3.2 "Kept-disk reservation"): a create that re-attaches a kept disk HOLDS that disk instance from
    // here until its outcome is settled by a read-back — acquired after tenant/account ownership was validated and BEFORE any
    // Azure write, so a competing start, attach or delete of the same disk gets 409 DISK_HELD. With `fromTemplate` the single-use
    // reference flips `available → reserved` in the SAME transaction. The holder is the pending row id, known before the row exists.
    let hold: KeptDiskHoldDoc | null = null;
    if (journey && spec.existingDataDiskId && spec.existingDataDiskInstanceId) {
      hold = await journey.acquireDiskHold(ctx, {
        diskId: spec.existingDataDiskId, instanceId: spec.existingDataDiskInstanceId, accountId: spec.accountId, holder: id,
        targetVm: `/subscriptions/${account.subscriptionId}/resourceGroups/${account.scopeRg}/providers/Microsoft.Compute/virtualMachines/${spec.name}`,
        from: spec.fromTemplate ?? null,
      });
    }
    // W3: IMMUTABLE assigned-key snapshot (design rev 6) — the authoritative "what should be on the box" list.
    // Raw pasted keys get a fingerprint too; a later saved-key delete never mutates this. Enrichment (label /
    // savedKeyId via fingerprint match) is best-effort — a lookup failure never blocks the create.
    let assignedSshKeys: VmDoc['assignedSshKeys'] = null;
    if (spec.sshPublicKey?.trim()) {
      const fingerprint = sshFingerprint(spec.sshPublicKey.trim());
      let label: string | undefined;
      let savedKeyId: string | undefined;
      try {
        const saved = await this.sshKeys?.list(ctx);
        const match = [...(saved?.personal ?? []), ...(saved?.org ?? [])].find((k) => k.fingerprint === fingerprint);
        if (match) { label = match.label; savedKeyId = match.id; }
      } catch { /* enrichment only */ }
      assignedSshKeys = [{ fingerprint, ...(label ? { label } : {}), ...(savedKeyId ? { savedKeyId } : {}) }];
    }
    const pending: Omit<VmDoc, 'orgId'> = {
      assignedSshKeys,
      // resourceGroup = the account's granted scope when present (codex create-box R1-M5) — the live provisioner
      // places every resource there; 'spot-rg' remains the mock-path display value.
      _id: id, accountId: spec.accountId, azureId: `pending:${id}`, name: spec.name, resourceGroup: account.scopeRg ?? 'spot-rg',
      region: spec.region, size: spec.size, priority, maxPrice: priority === 'on-demand' ? null : (spec.maxPrice ?? -1),
      powerState: 'creating', desiredState: 'running', project: spec.project ?? null, tagsJson: null, lastSeenAt: new Date(),
      // UI-P1-003 wave 6: the wizard's purpose and recorded workload ride on the reservation row, so the box carries them from
      // its first read (validated at the DTO; absent when the request had none)
      ...(spec.environment ? { environment: spec.environment } : {}),
      ...(spec.workloadType ? { workloadType: spec.workloadType } : {}),
      createNameLock: true, // arms the atomic per-org duplicate-name index (codex R3-B2)
      // pendingAt lets the STALE-PENDING REAPER (mt-reconcile `reapStalePendingCreates`) clean a row orphaned by
      // a crash between reserve and confirm — it consumes cap until reaped. The reaper discriminates by
      // `azureId: /^pending:/` AND powerState ('creating' stale / 'create-timeout') (NOT lastActionAt alone —
      // recordAction reuses it for the worker cooldown, codex round-2).
      lastActionAt: new Date(),
      // REQ-BOX-TEMPLATE (design §3.2): the reservation row IS the attempt record. The request id, the payload hash, the template and
      // the expected-outcome manifest are written ATOMICALLY with the reservation, before any Azure write (F1-02); the unique
      // partial index `one_row_per_create_request_id` makes a concurrent second submit of the same id fail the insert.
      ...(requestId && hash && journey
        ? {
            createRequestId: requestId, payloadHash: hash, ...(spec.fromTemplate ? { fromTemplate: spec.fromTemplate } : {}),
            createProgress: journey.newProgress(requestedManifestOf({
              publicIp: spec.publicIp, dataDiskGb: spec.dataDiskGb, osDiskGb: spec.osDiskGb, existingDataDiskId: spec.existingDataDiskId,
              existingDataDiskInstanceId: spec.existingDataDiskInstanceId, schedule: spec.schedule, size: spec.size, region: spec.region,
            })),
          }
        : {}),
      ...(hold ? { createHoldId: hold._id } : {}),
    };

    // 1) atomically reserve a slot under the cap (the pending doc counts; throws 402/403 if over/read-only).
    //    A DUPLICATE-KEY here is the atomic name gate firing (two concurrent same-name creates — the partial
    //    unique {name, createNameLock} index): translate to the same 409 as the pre-check (codex R3-B2).
    try {
      await this.entitlement.reserveServerSlot(ctx.orgId, pending as never);
      st.reserved = true;
    } catch (err) {
      // nothing was reserved, so nothing was sent: the hold goes and a template's reference returns to `available`
      if (hold && journey) {
        await journey.abandonUnreserved(ctx, hold).catch((e: unknown) => this.log.error(`create ${id}: the kept-disk hold ${hold!._id} could not be released after the reservation was refused (${(e as Error).message}) — the sweeper settles it`));
      }
      const dup = (err as { code?: number }).code === 11000 || /E11000/.test((err as Error).message ?? '');
      if (dup && requestId && hash && journey) {
        // Mongo names only the first unique index it hit (the id's or the name's). If a row already carries OUR id, a concurrent
        // submit of the same request won the insert and this one is a replay of that attempt — answered as such (a thrown 409
        // from `replay` is unmarked: the attempt exists). Only when no row carries the id was it the name gate.
        st.attemptExists = true;
        const again = await journey.replay(ctx, requestId, hash);
        const existing = again ? await this.repo.get(ctx, again.boxId) : null;
        if (existing) return this.replayAnswer(ctx, spec, existing);
        st.attemptExists = false;
      }
      if (dup) {
        throw new ConflictException(`a box named "${spec.name}" already exists in this organization — pick another name`);
      }
      throw err;
    }

    // 2) provision Azure (LIVE only behind IDLEZERO_ALLOW_LIVE_CREATE — GATE-D; else mock). On failure, compensate the
    //    reservation — EXCEPT on timeout (codex R2-B1): the LRO may still land, so the row is MARKED (keeps its cap
    //    slot honestly) and the worker-side reaper resolves it by the spotCreateId tag either way.
    let azureId: string;
    try {
      // the provisioning may attach the kept disk from its first write on: the hold is marked submitted BEFORE it starts
      if (hold && journey) await journey.markSubmitted(ctx, hold);
      azureId = await this.provisionSpotVm(ctx, account, spec, id, requestId && journey ? journey.progressPort(ctx, id) : undefined);
    } catch (err) {
      if (err instanceof CreateTimeoutError) {
        // 408 keeps the reservation (design §3.2): the row, the hold and the reference stay until a VM read settles them
        await this.repo.markCreateTimedOut(ctx, id);
        throw new RequestTimeoutException(err.message);
      }
      const mapped = this.mapProvisionFailure(err);
      if (requestId && journey) {
        // REQ-BOX-TEMPLATE (§5 rows 3–5): settle BY EVIDENCE. Rejected before the first Azure write, or every intended resource
        // proven absent-or-removed ⇒ `failed-safely` (row removed, tombstone written, hold released, reference back to
        // `available`, admission closed). Anything unproven keeps the row `compensation-unresolved` with its leftovers, the hold
        // HELD and the admission kept — the cap slot is not freed on a guess.
        try {
          const settled = await journey.settleFailure(ctx, {
            rowId: id, accountId: spec.accountId, requestId, hold,
            error: mapped instanceof HttpException ? { status: mapped.getStatus(), body: mapped.getResponse() } : { status: HttpStatus.INTERNAL_SERVER_ERROR, body: { message: 'the create failed' } },
          });
          if (settled.closeAdmission) await this.entitlement.finishServerAdmission(ctx.orgId, id, 'definitely-not-created');
        } catch (settleErr) {
          // The row is left exactly as it was (a pending reservation): the reaper settles it. The original failure is what the caller sees.
          this.log.error(`create ${id} (request ${requestId}): settling the failed attempt failed (${(settleErr as Error).message}) — the row stays reserved for the reaper`);
        }
        throw mapped;
      }
      await this.repo.remove(ctx, id);
      // A non-timeout provision failure may still have a failed compensation. Preserve the admission until
      // recovery proves absence; only a preflight 400 guarantees no VM write began.
      if (err instanceof BadRequestException) {
        await this.entitlement.finishServerAdmission(ctx.orgId, id, 'definitely-not-created');
        // an id-less create that re-attached a kept disk: a preflight 400 means nothing was sent, so the hold goes
        if (hold && journey) await journey.abandonPreflight(ctx, hold).catch((e: unknown) => this.log.error(`create ${id}: the kept-disk hold ${hold!._id} could not be released (${(e as Error).message}) — the sweeper settles it`));
      }
      throw mapped;
    }
    const extras: CreateBoxResponseExtrasV1 = {};
    const created = toSafe(await this.settleAndAudit(ctx, spec, account, azureId, id, { requestId, journey, hold, live: dec.live, extras }));
    return {
      ...created,
      ...(extras.workloadNotApplied ? { workloadNotApplied: extras.workloadNotApplied } : {}),
      ...(extras.idleNotApplied ? { idleNotApplied: extras.idleNotApplied } : {}),
      ...(extras.address ? { address: extras.address } : {}),
      ...(extras.addressNotMapped ? { addressNotMapped: extras.addressNotMapped } : {}),
    };
  }

  /**
   * UI-F-008 — the answer to a deduplicated replay of a journaled create: the same box, and — when the request names `address` —
   * the SAME `ensureAddress` the first attempt ran. A first attempt that crashed between `markProvisioned` and the mapping is
   * completed here; a completed one is only re-read (no second mapping, no false `host-taken` for its own host). A box still being
   * created (its Azure id is the reservation's `pending:` placeholder) answers no address: its own attempt maps it.
   */
  private async replayAnswer(ctx: OrgContext, spec: CreateServerSpec, existing: VmDoc): Promise<SafeVm & { deduplicated: true } & CreateBoxResponseExtrasV1> {
    const out = { ...toSafe(existing), deduplicated: true as const };
    if (!spec.address) return out;
    if (!existing.azureId || existing.azureId.startsWith('pending:')) {
      this.log.debug(`create replay ${existing._id}: the box is still being created — its wake address is left to that attempt`);
      return out;
    }
    return { ...out, ...(await this.ensureAddress(ctx, spec.address.domainId, spec.name, existing.azureId, existing._id)) };
  }

  /**
   * UI-F-008 — map the new box's wake address `<name>.<domain>` through the port, with the CALLER's ctx (create is org-admin; the
   * mapping route allows org-admin/operator, so the caller's rights already cover it). The box exists in Azure by now, so nothing
   * here fails the create: an outcome that is not a mapping is logged and answered as `addressNotMapped`.
   */
  private async ensureAddress(ctx: OrgContext, domainId: string, sub: string, boxAzureId: string, rowId: string): Promise<AddressAnswer> {
    if (!this.boxAddress) {
      this.log.error(`create ${rowId}: the wake address on domain ${domainId} cannot be mapped — the address port is not wired on this server`);
      return { addressNotMapped: { domainId, reason: 'unavailable' } };
    }
    const t0 = Date.now();
    this.log.debug(`create ${rowId}: mapping the wake address sub=${sub} domain=${domainId}`);
    try {
      const r = await this.boxAddress.ensure(ctx, domainId, sub, boxAzureId);
      if (r.ok) {
        this.log.debug(`create ${rowId}: wake address ${r.host} maps the box (${Date.now() - t0} ms)`);
        return { address: { host: r.host } };
      }
      this.log.error(`create ${rowId}: wake address on domain ${domainId} not mapped — ${r.reason} (${Date.now() - t0} ms); the box was created`);
      return { addressNotMapped: { domainId, reason: r.reason } };
    } catch (err) {
      // the port answers every known outcome; an unexpected throw still must not fail a create that already exists in Azure
      this.log.error(`create ${rowId}: mapping the wake address on domain ${domainId} failed (${(err as Error).message}) (${Date.now() - t0} ms); the box was created`);
      return { addressNotMapped: { domainId, reason: 'failed' } };
    }
  }

  /**
   * SAY WHICH AZURE STEP FAILED, AND WHY (test-box readiness F3, 2026-10-07). This used to rethrow the step's error as-is: a
   * plain Error, which the global filter turns into "Internal server error" — so a missing role, a subscription without the
   * network service, a full spot quota and a bid below the market all looked identical. The message is already safe (built
   * from the category text, never the raw Azure body); 502 because the refusal came from Azure, not from this request. Mapped
   * AFTER the admission handling, so the accounting for a write that may have begun is unchanged.
   */
  private mapProvisionFailure(err: unknown): unknown {
    if (err instanceof AzureOperationError) {
      return new HttpException(
        { statusCode: HttpStatus.BAD_GATEWAY, message: `Creating the box failed: ${err.message}`, code: `azure-${err.category}`, category: err.category, step: err.step },
        HttpStatus.BAD_GATEWAY,
      );
    }
    return err;
  }

  /** Step 3 of `createServer`: confirm the reservation, stamp the capability proof, settle the journal, audit. */
  private async settleAndAudit(
    ctx: OrgContext, spec: CreateServerSpec, account: AccountDoc, azureId: string, id: string,
    j: { requestId: string | null; journey: CreateJourneyService | undefined; hold: KeptDiskHoldDoc | null; live: boolean; extras?: CreateBoxResponseExtrasV1 },
  ): Promise<VmDoc> {
    const { requestId, journey, hold, live } = j;
    // 3) confirm: stamp the real azure id + the spotOrg claim, mark provisioned
    await this.repo.markProvisioned(ctx, id, azureId);
    await this.entitlement.finishServerAdmission(ctx.orgId, id, 'managed');
    // UI-P1-003 W6: the workload type named at create becomes the box's M9 workload from birth — the SAME write the box page's
    // "Workload type" card makes (MtIdleService.putWorkload: idle_state.workload, audited; no tag, no Azure call). The worker
    // only MIRRORS it into VmDoc.workload. The box exists in Azure by now, so a failure here does not fail the create: it is
    // logged loudly AND answered (`workloadNotApplied`), so the person learns the box keeps the default (serving) and sets it.
    if (spec.workloadType && this.idle) {
      const requested = spec.workloadType;
      await this.idle.putWorkload(ctx, id, requested).catch((err: unknown) => {
        this.log.error(`create ${id}: applying workload type ${requested} failed (${(err as Error).message}) — the box keeps the default workload until it is set on its page`);
        if (j.extras) j.extras.workloadNotApplied = { requested, reason: 'the workload type could not be saved' };
      });
    }
    // UI-F-005: the idle choice named at create becomes the box's per-VM idle policy from birth — the SAME write the box page's
    // "Idle auto-sleep" card makes (MtIdleService.putVmPolicy with the CALLER's ctx: its org-admin check stands, audited, no tag,
    // no Azure call). 30/60 → sleep when idle after that many minutes; 'never' → idle sleep off for this box. Applied AFTER the
    // workload above, so the policy lands on the box as the person configured it. Like the workload, a failure here (including a
    // caller without the policy role) does not fail the create that already exists in Azure: it is logged loudly and answered
    // (`idleNotApplied`), so the person learns the box keeps following the organisation default and can set it on its page.
    if (spec.idle !== undefined && this.idle) {
      const requested = spec.idle;
      const patch = requested === 'never' ? { enabled: false } : { enabled: true, idleThresholdMin: requested };
      this.log.debug(`create ${id}: applying idle choice ${requested} as the box's idle policy`);
      await this.idle.putVmPolicy(ctx, id, patch).catch((err: unknown) => {
        this.log.error(`create ${id}: applying idle choice ${requested} failed (${(err as Error).message}) — the box follows the organisation idle default until it is set on its page`);
        if (j.extras) j.extras.idleNotApplied = { requested, reason: 'the idle choice could not be saved' };
      });
    }
    // UI-F-008: the wake address named at create — `<name>.<the chosen verified domain>` mapped to this box through the SAME mapping
    // the Domains screen makes, after the box exists and after the workload and idle steps above. Never fails the create: an
    // outcome that is not a mapping is answered as `addressNotMapped` (ensureAddress).
    if (spec.address) {
      const answer = await this.ensureAddress(ctx, spec.address.domainId, spec.name, azureId, id);
      if (j.extras) Object.assign(j.extras, answer);
    }
    // Runtime demotion (design §6): ONLY a LIVE create proves the write grant. A MOCK (dry-run) create mutates NOTHING
    // in Azure, so it must NEVER stamp provenAt — else `create` would falsely show GRANTED off a dry run (the exact
    // read≠write dishonesty the capability model forbids). `declared` honestly stays `declared` until a REAL create
    // succeeds. Best-effort: a marker-stamp failure never fails the create the operator just made. `live` (the live
    // decision) is computed once at the top of createServer.
    if (live) {
      await this.accounts.stampCapability(ctx, spec.accountId, 'provenAt', 'create', new Date(), {
        generation: account.credentialGeneration ?? null, scopeRg: account.scopeRg ?? null,
        scope: azureId, actions: ['Microsoft.Compute/virtualMachines/write'],
      });
    }
    // REQ-BOX-TEMPLATE (§5 "success" / "hand-over" rows): every resource the request asked for read back ⇒ the kept-disk reference
    // moves `reserved → consumed` and the hold is released; one missing ⇒ the box is usable but `landed-incomplete`, the reference
    // stays reserved and the hold stays held until a VM read settles it. The box exists in Azure by now, so a failure of this
    // bookkeeping is logged loudly and left for the sweeper (state is recoverable: the hold and the reference are still held) — it
    // never fails the create the operator just made.
    if (journey && (requestId || hold)) {
      await journey.settleCreated(ctx, {
        rowId: id, boxName: spec.name, boxAzureId: azureId, requestId, fromTemplate: spec.fromTemplate ?? null, hold, live,
      }).catch((err: unknown) => {
        this.log.error(`create ${id} (request ${requestId ?? 'none'}): settling the journal after the box was created failed (${(err as Error).message}) — the hold and the reference stay held for the sweeper`);
      });
    }
    const v = await this.repo.get(ctx, id);
    if (!v) throw new NotFoundException('vm vanished after create'); // defensive
    /**
     * A CREATED BOX LEAVES AN AUDIT ROW NAMING IT (cross-model review, 2026-09-25, finding 7).
     *
     * It did not, and creating a box is the most consequential thing an operator does here. Start, stop, delete,
     * observe and release all append a row carrying `vmAzureId`; create — the action that brings the box into
     * existence — appended nothing, so the per-VM timeline began mid-story.
     *
     * The money consequence is what made it urgent rather than untidy. The refund rule (D17) asks whether the
     * workspace EVER had a managed box, and it answers from the live `vms` rows plus any audit row naming a box —
     * the audit half existing precisely so that deleting a box cannot erase the evidence. Removing the ACCOUNT
     * deletes its VM rows, and with no create row anywhere the answer flipped from "used" back to "never used":
     * create a box, remove the account, claim a refund. The reviewer reproduced exactly that.
     *
     * Best-effort ON PURPOSE, and this is a deliberate trade rather than an oversight: the box exists in Azure by
     * now, so failing the operator's create over a bookkeeping write would be worse than the gap it closes. A
     * failure is logged. The durable managed-use fact was committed above before this best-effort audit, so
     * later account deletion cannot erase refund eligibility evidence even if this append fails.
     */
    await this.auditRepo.append(ctx, {
      actorUserId: ctx.userId,
      action: 'vm.create',
      detail: `${spec.name} (${spec.size ?? 'default size'}) in ${spec.region ?? 'default region'}`,
      vmAzureId: v.azureId,
    } as never).catch((err: unknown) => {
      this.log.warn(`vm.create audit row failed for ${v.azureId}: ${(err as Error).message}`);
    });
    return v;
  }

  /**
   * The provisioning seam (design/CREATE-BOX-LIVE-DESIGN.md): delegates to MtVmProvisioner — MOCK unless
   * IDLEZERO_ALLOW_LIVE_CREATE=1 (GATE-D, owner-flipped). Kept as a protected method so tests can still override the seam.
   */
  protected async provisionSpotVm(ctx: OrgContext, account: AccountDoc, spec: CreateServerSpec, id: string, progress?: CreateProgressPort): Promise<string> {
    // LIFE-1 Part P1: the create flow reports the VM/OS-disk identity it made onto THIS reservation row
    // `progress` is passed only when the create is journaled, so an id-less create calls the provisioner exactly as it always did
    return this.provisioner.provision(ctx, account, spec, id, (identity) => this.repo.recordCreationIdentity(ctx, id, identity), ...(progress ? [progress] as const : []));
  }

  async get(ctx: OrgContext, id: string): Promise<SafeVm> {
    const v = await this.repo.get(ctx, id);
    if (!v) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection
    const safe = toSafe(v);
    // OPERATION VIEW (design §13, AC12): an unfinished adopt / repair / release / re-adopt of THIS organization's own
    // registry document, in plain terms. Never another organization's document: `operationView` checks the owner.
    const view = this.ownership ? operationView(await this.ownership.get(v.azureId).catch((e: unknown) => { this.log.warn(`ownership view of ${v._id} unavailable: ${(e as Error).message}`); return null; }), ctx.orgId) : null;
    return view ? { ...safe, ownershipOperation: view } : safe;
  }

  /** DEV provision-mode config for the create wizard: can a live create run? BOTH IDLEZERO_ALLOW_LIVE_CREATE and the
   *  per-run ALLOW_LIVE_VM_CREATE must be on — the wizard never offers "Live" on a server that would refuse it. */
  provisionConfig(): { liveCreateEnabled: boolean; spendEnabled: boolean } {
    // spendEnabled: the money switch alone — box actions that create or enlarge a billed resource need it (Part G)
    return { liveCreateEnabled: MtVmProvisioner.liveEnabled(), spendEnabled: liveVmCreateAllowed() };
  }

  /**
   * The org-scoped per-VM SCHEDULE (Wave 2 — READ). `scheduleView` over the schedule TAGS the reconcile worker already
   * mirrored onto the VmDoc (the Azure tags are the source of truth; this reads the fast-UI mirror), plus the `tz` the
   * window is expressed in (SCHEDULE_TZ, default Europe/London — the worker uses the SAME). Cross-org-safe (a foreign
   * id is not in this org's collection → 404). The schedule WRITE (PUT) is Wave 3 — it writes a tag → ⛔ GATE-D live.
   */
  async getSchedule(ctx: OrgContext, id: string): Promise<MtVmSchedule> {
    const v = await this.repo.get(ctx, id);
    if (!v) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection
    const tags = (v.tagsJson ?? {}) as Record<string, string>;
    // the box's OWN schedule tz (per-box tag → org default → env) — a box scheduled in another country reads back
    // in its own local time, not the deployment default (owner decision 2026-07-11).
    return scheduleResponse(tags, await this.scheduleTzFor(ctx, tags));
  }

  /**
   * The per-VM AUDIT slice (the mt twin of legacy `GET /vms/:id/audit`) — the most recent activity rows for THIS
   * VM from the org's OWN audit collection, newest-first (bounded 50). Mirror-only (no Azure): resolve the VM in
   * the caller's org collection (a cross-org id → 404), then read its `azureId`-keyed audit rows in the same org.
   * No live re-gate is needed — both the VM lookup and the audit read are PHYSICALLY org-scoped, so nothing from
   * another org can be reached (parity with the isolation the read API already relies on).
   */
  async audit(ctx: OrgContext, id: string, limit = 50): Promise<MtVmAuditEntry[]> {
    const v = await this.repo.get(ctx, id);
    if (!v) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection
    const rows = await this.auditRepo.listByVmAzureId(ctx, v.azureId, limit);
    // ONE query for every actor on the page, never one per row — the same shape the org activity feed uses.
    // `actorLookupId` strips the stored `user:` prefix; a `system:` actor has no user row and stays unresolved.
    const names = this.users
      ? await this.users.usernamesByIds(rows.map((r) => actorLookupId(r.actorUserId)))
      : new Map<string, string>();
    return rows.map((r) => ({
      id: r._id,
      actorUserId: r.actorUserId,
      actorName: names.get(actorLookupId(r.actorUserId)) ?? null,
      ...(stopCauseProvenance(r) ? { stopCause: stopCauseProvenance(r) } : {}),
      action: r.action,
      detail: r.detail ?? null,
      createdAt: (r.occurredAt ?? r.createdAt).toISOString(), // order/display by the fact time when present (M5)
    }));
  }

  /**
   * DRY-RUN reconcile plan (the mt twin of legacy `GET /vms/:id/plan`) — what the org worker WOULD do for this VM
   * on the next tick, purely from the mirror (NO Azure call, no mutation). Reuses the SAME pure `explainPlan` the
   * single-tenant plan uses. Mirror-only + physically org-scoped (a cross-org id → 404), so no live re-gate.
   *
   * CODEX FIX (design review): derive `desiredState` from the worker's TRUE effective intent
   * `effectiveDesired(tagsJson, now)` (override > schedule > default-stopped, DST-aware in SCHEDULE_TZ) — NOT the
   * stale mirrored `desiredState` scalar — so the dry-run matches what the worker actually decides next tick. The
   * manual-override + schedule-enabled context also comes from the intent tags (the source of truth), never the mirror.
   */
  async getPlan(ctx: OrgContext, id: string): Promise<VmPlan> {
    const v = await this.repo.get(ctx, id);
    if (!v) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection
    const tags = (v.tagsJson ?? {}) as Record<string, string>;
    const tz = await this.scheduleTzFor(ctx, tags); // box tag → org default → env
    const eff = effectiveDesired(tags, nowInZone(tz)); // override > schedule > default (the worker's real intent)
    const spot = { priority: v.priority, spotStartFailures: v.spotStartFailures ?? 0, lastStartError: v.lastStartError ?? null };
    // The worker's power gate for this box's account, evaluated exactly as it does after a successful list (DA4).
    // The worker's own reach first (F3), then its power gate — the ONE shared rule (F4: this used to discard the
    // stored sign-in / role failure the worker would run into and answer "on").
    let powerGate: PlanInput['powerGate'];
    if (v.azureId.startsWith('pending:')) powerGate = 'creating';
    else if (v.quarantinedAt) powerGate = 'quarantined';
    else {
      try {
        powerGate = workerPowerGate((await this.accounts.get(ctx, v.accountId)) ?? null);
      } catch {
        powerGate = 'unknown'; // an unreadable account is UNKNOWN in the dry-run, never "will act"
      }
    }
    return explainPlan(
      {
        desiredState: eff.desired,
        powerState: v.powerState,
        manualOverride: tags[TAG.manualOverride] ?? null,
        manualOverrideUntil: tags[TAG.manualOverrideUntil] ?? null,
        scheduleEnabled: (tags[TAG.scheduleEnabled] ?? '').toLowerCase() === 'true',
        capacityBlocked: isCapacityBlocked(spot),
        quotaBlocked: isQuotaBlocked(spot),
        spotStartFailures: v.spotStartFailures ?? 0,
        lastStartError: v.lastStartError ?? null,
        lastAction: v.lastAction ?? null,
        lastActionAt: v.lastActionAt ?? null,
        startAcceptedAt: v.startAcceptedAt ?? null,
        evictedAt: v.evictedAt ?? null,
        lastSeenAt: v.lastSeenAt,
        priority: v.priority,
        powerGate,
      },
      new Date(),
    );
  }

  /**
   * The per-org write path the reconcile worker uses to mirror an Azure VM into the org's collection.
   * ⚠️ WORKER CUT-OVER REQUIREMENT (codex): `ctx.orgId` MUST be derived from the VM's OWNING ACCOUNT/org —
   * NEVER from a request/session context. The worker iterates accounts → each account belongs to one org →
   * mirror into THAT org. Passing a request ctx here would let one org's VM be written into another's collection.
   */
  async syncFromAzure(ctx: OrgContext, azureId: string, doc: Omit<VmDoc, 'orgId'>): Promise<void> {
    await this.repo.upsertByAzureId(ctx, azureId, doc);
  }

  /**
   * The worker's path for a VM that already HAS a mirror row (design §13.7): an update that never inserts. `false` =
   * the row is gone (a release or a delete removed it after the worker read it) and nothing was written. Same
   * `ctx.orgId` requirement as `syncFromAzure`.
   */
  async updateFromAzure(ctx: OrgContext, azureId: string, doc: Omit<VmDoc, 'orgId'>): Promise<boolean> {
    return this.repo.updateByAzureId(ctx, azureId, doc);
  }

  /**
   * The worker's path for a VM with NO mirror row (design §13.7): the row is created in one transaction with a write to
   * the VM's registry document, pinned to the generation the worker read before its fresh Azure read. See
   * `MongoVmsRepo.insertMirrorFenced` for the outcomes. `azureId` is `doc.azureId`; it is a parameter only so this
   * method reads like `syncFromAzure`.
   */
  async insertDiscoveredFromAzure(
    ctx: OrgContext, azureId: string, doc: Omit<VmDoc, 'orgId'>,
    registry: Parameters<MongoVmsRepo['insertMirrorFenced']>[2], observed: Parameters<MongoVmsRepo['insertMirrorFenced']>[3],
  ): Promise<ObservationOutcome> {
    if (doc.azureId !== azureId) throw new Error('insertDiscoveredFromAzure: azureId does not match the document');
    return this.repo.insertMirrorFenced(ctx, doc, registry, observed);
  }

  /** This box's on-demand 24/7 compute-only monthly (rate×730), or null when the rate is unknown (never $0). */
  private async onDemandMonthly(size: string, region: string): Promise<number | null> {
    const r = await this.rates?.getHourlyRate(size, region, 'ondemand');
    return r ? Math.round(r.rate * COST_ESTIMATE_HOURS_PER_MONTH * 100) / 100 : null;
  }

  /** Sum of the org's already-running ON-DEMAND boxes' compute-only monthly (rate×730). Null if ANY row's rate is
   *  unknown (an unknown component makes the total unknown — the cap can't be enforced on a partial sum). */
  private async orgOnDemandMonthly(ctx: OrgContext): Promise<number | null> {
    const vms = await this.repo.list(ctx);
    // Through the shared reading (2026-09-19): a legacy row with NO priority is the spot era and is not counted; a row
    // whose priority is UNREADABLE is counted as on-demand — for a SPENDING CAP the safe error is to over-count, never
    // to let an unknown box's cost slip under the limit.
    const onDemand = vms.filter((v) => pricingKind(v.priority) !== 'spot');
    let total = 0;
    for (const v of onDemand) {
      const m = await this.onDemandMonthly(v.size, v.region);
      if (m === null) return null; // unknown component → whole sum unknown (honest)
      total += m;
    }
    return Math.round(total * 100) / 100;
  }
}
