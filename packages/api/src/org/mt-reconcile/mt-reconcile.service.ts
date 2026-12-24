import { isStartOperatorAction } from '../../../../contracts/src/start-operator-action';
import { AzureConnectionMetricsRepo } from '../repos/azure-connection-metrics.repo';
import { WorkerHeartbeatRepo } from '../worker-heartbeat/worker-heartbeat.repo';
import { Inject, Injectable, Logger, Optional, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MongoService } from '../../mongo/mongo.service';
import { BillingAdmissionService } from '../../billing/billing-admission.service';
import { OrgService, type OrgContext } from '../org.service';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { BoxActivityRegistry } from '../mt-vms/box-activity-registry';
import { MongoBoxOperationsRepo } from '../repos/box-operations.repo';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { OwnershipRepo } from '../ownership/ownership.repo';
import type { ClaimView } from '../ownership/ownership-record';
import { quarantineReasonWords } from '../quarantine-reason';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoSettingsRepo } from '../mt-settings/mt-settings.module';
import { powerEffectiveAfterSuccessfulList } from '../capabilities/worker-power-gate';
import { MtVmsService } from '../mt-vms/mt-vms.service';
import { MtIdleService } from '../mt-idle/mt-idle.service';
import { RetailPricesService } from '../../pricing/retail-prices.service';
import { perVmHourlyProjection, type PerVmCostFacts } from '../mt-cost/per-vm-hourly-projection';

/** What one organization's accounts listed in one pass (the registry retention sweep's "still listed" set). */
interface OrgListing {
  ids: Set<string>;
  /** Accounts whose list succeeded this pass. */
  accounts: number;
}

/** The per-VM facts the worker carries from the converge loop into the best-effort projection pass. */
type ProjectionFacts = PerVmCostFacts;

/**
 * One queued display-only projection (codex MAJOR-5 / re-review BLOCKER): accumulated across EVERY org+account
 * DURING the converge phase, then drained by ONE `runProjectionPass` at the VERY END of the tick — so no account's
 * best-effort projection can ever delay any account's power-converge. Carries its OWN org `ctx` (the queue spans
 * orgs) and the MIRROR ROW's `_id` (NOT the ARM `azureId`): `mt-idle.getEffectiveWorkloadForMirror` resolves by the
 * org-local `_id` and rejects an id containing `/`, and `setProjectionMirror` matches `{_id}` — a SaaS-created VM has
 * `_id='v…'` ≠ its ARM `azureId`, so keying on `azureId` would error the workload read and match ZERO rows (re-review MAJOR).
 */
interface QueuedProjection {
  ctx: OrgContext;
  id: string; // the VmDoc `_id` (the mirror row identity), NOT the ARM azureId
  facts: ProjectionFacts;
}
import { selectOrgVms, tagHoldsExactly, unambiguousTagValue } from '../../azure/spot-org-gate';
import { ManagedVm, ObservedPriority, PowerState, TAG } from '../../azure/vm-tags';
import { SafeAzureError, safeAzureMessage, isOnDemandStartBlock } from '../../azure/azure-error';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
import { classifyProviderError } from '../../providers/provider-error';
import type {
  AccountRefV1,
  IdentityModelV1,
  ManagedBoxV1,
  VmLocatorV1,
  WorkerPowerPort,
  WorkerSeamFactory,
} from '../../providers/provider-seam';
import { ACTION_COOLDOWN_MS, keptStartClassOnTransient, startBackoffActive, type FailureClass } from '../../reconcile-shared/reconcile-backoff';
import { assessStall } from '../../reconcile-shared/reconcile-heartbeat';
import { nowInZone } from '../../reconcile-shared/now';
import { deploymentScheduleTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import { planVmReconcile } from './org-reconcile-plan';
import { decidePendingCreateReap, PENDING_CREATE_STATES } from './pending-create-reap';
import { CreateJourneyService } from '../mt-box-templates/create-journey.service';
import { envNumber } from '../../common/env-number';
import { WorkerStopObservation, StopObservationFailure, type WorkerObservationRead } from '../../mt-events/stop-runtime/worker-observation';

/** The DI token for the per-context provider seam factory the worker reads inventory/power through (Step 5). */
export const RECONCILE_SEAMS = Symbol('RECONCILE_SEAMS');

export interface MtReconcileStatus {
  lastRunAt: string | null;
  lastRunOk: boolean;
  lastSuccessAt: string | null; // last ERROR-FREE pass — "alive but failing" vs "alive and converging" (§3.7)
  stalled: boolean; // no pass completed in ~3 intervals → the loop is hung/stopped, not just "last run not ok"
  running: boolean;
  orgs: number;
  accounts: number;
  vms: number; // claimed (mirrored) VMs this pass
  errors: string[]; // safe per-account messages (never raw Azure/credential detail, §5.3)
}

/** A single org's slice of the worker's last pass — what a TENANT may see (no other org's data, §5.2). */
export interface OrgWorkerStatus {
  lastRunAt: string | null;
  ok: boolean; // the org's accounts reconciled error-free this pass
  accounts: number;
  vms: number; // the org's mirrored VMs this pass
  errors: string[]; // this org's own account errors only (no cross-org prefixes)
  consecutiveFailures: number; // consecutive non-ok passes for this org (drives M11's 'degraded' liveness, §3.7)
}

/** The per-org reconcile-liveness slice M11 reads (design §1/§4.1) — `OrgWorkerStatus` has no stalled/streak today,
 *  so this is the explicit seam: the pure `assessStall` over the worker timestamps + this org's ok streak. */
export interface OrgWorkerLiveness {
  stalled: boolean;
  ok: boolean;
  consecutiveFailures: number;
  lastRunAt: string | null;
  anchored: boolean; // false before the first pass / boot anchor → verdict 'unknown' (no false healthy)
}

/**
 * Internal per-org status with lastSuccessAt tracking for heartbeat persistence.
 * The public OrgWorkerStatus interface remains unchanged — this is an internal extension.
 */
interface InternalOrgWorkerStatus extends OrgWorkerStatus {
  lastSuccessAt?: string | null;
}

const INTERVAL_NAME = 'mt-reconcile-loop';
const HEARTBEAT_HYDRATION_TIMEOUT_MS = 5000;
const TAG_MAX = 256;
const cap = (v: string | undefined | null, max = TAG_MAX): string => (v ?? '').slice(0, max);

/**
 * A worker-internal typed error carrying an explicit `auth_failed` category so the per-VM catch's
 * `classifyProviderError` reads it DIRECTLY (never a re-parse of a sanitized message) and re-throws to ABORT the
 * account — exactly as a typed seam `*PowerError(forbidden|auth_failed)` does. Used when a mid-pass AUTHORIZED re-list
 * probe confirms an account-wide auth/AUTHZ loss behind a null read (see reconcileAccount). It is `Error & {category}`,
 * the structural shape `classifyProviderError` recognizes; the message is a SAFE string (§5.3). */
class SessionRevokedError extends Error {
  readonly category = 'auth_failed' as const;
}

/**
 * Map the cloud-agnostic rich `ManagedBoxV1` (the seam read) → the `ManagedVm` shape the worker's PURE functions
 * (planVmReconcile / mirror / trackEviction / detectExternalResize) consume — a behavior-preserving RE-SHAPE of the
 * SAME live read the Azure adapter already performed (NO new live call, seam-rewire-DESIGN open-question 10). Field
 * mapping (kept byte-identical to what the direct `getManagedVm` returned):
 *  - `azureId` ← `box.resourceId` — the LIVE box's own canonical id (BLOCKER #1: never the echoed request id).
 *  - `priority` ← `'spot'`/`'regular'` mapped to the `ManagedVm` taxonomy `'spot'`/`'ondemand'` (the spot-only gate
 *    keys on `=== 'spot'`, so `'regular'` → `'ondemand'` preserves "managed non-spot is mirrored, never powered").
 *  - `powerState` passes through (the box never carries `'deallocating'` — the adapter already collapsed it to
 *    `'stopping'`, exactly as the canonical seam state). `region`/`size`/`name`/`resourceGroup` mirror the direct
 *    read's `'' `-for-missing convention; `maxPrice`/`evictionPolicy` stay DISTINCT (spot taxonomy not collapsed).
 */
function toManagedVm(box: ManagedBoxV1): ManagedVm {
  // `unknown` passes THROUGH (2026-09-19): collapsing it to 'ondemand' here made the "unknown priority → mirrored,
  // NOT powered" guard in the converge loop unreachable, and powered a box whose type nobody could read.
  const priority: ObservedPriority = box.priority === 'spot' ? 'spot' : box.priority === 'regular' ? 'ondemand' : 'unknown';
  return {
    azureId: box.resourceId,
    name: box.name ?? '',
    resourceGroup: box.resourceGroup ?? '',
    region: box.region ?? '',
    size: box.size ?? '',
    priority,
    powerState: box.powerState as PowerState,
    maxPrice: box.maxPrice,
    evictionPolicy: box.evictionPolicy,
    tags: box.tags,
    vmId: box.instanceId ?? null,
    ...(box.zones ? { zones: box.zones } : {}),
    ...(box.createdAt ? { createdAt: box.createdAt } : {}),
  };
}

/**
 * The MULTI-TENANT reconcile worker (the worker cut-over). Structurally parallel to the single-tenant
 * ReconcileService, but org-scoped on Mongo: it enumerates every non-suspended org, reads that org's accounts
 * (per-org collection via OrgStore), builds a per-account Azure credential, lists the account's managed VMs, and
 * — gated by the per-org `spotOrg` isolation nonce (spot-org-gate.ts) — mirrors and converges power for ONLY the
 * VMs that org owns. In a shared subscription the nonce gate is the sole boundary between one org's worker and
 * another's VM; it FAILS CLOSED (a missing/foreign nonce ⇒ leave the VM alone).
 *
 * COEXISTENCE (§9.1): this worker runs ONLY when Mongo is connected. It iterates ORG accounts (Mongo), never the
 * single-tenant host account (Postgres), and host VMs carry no `spotOrg` tag → rejected. So it can never touch a
 * single-tenant VM. The intent contract is unchanged: it READS override/schedule tags and converges power; it
 * NEVER writes intent tags. It now carries the full single-tenant reconcile semantics: the org-isolated mirror +
 * power converge (settle cooldown), spot EVICTION tracking (preempted while desired-running → recovered),
 * capacity/quota failure-class BACKOFF, and QUARANTINE detection (a mirrored VM that left the org's managed set) —
 * all org-scoped, with the spot bookkeeping kept in the org's Mongo mirror (not Azure tags, to avoid an extra
 * mutation per failure). Eviction/capacity/quota stay DISTINCT (spot gate, DOMAIN §4). Audit rows go to the org's
 * own o_<orgId>_audit collection.
 *
 * LIVE Azure power ops (start/deallocate) are the owner's to run on a real subscription — built + mock-tested
 * here, never executed live by the agent ([[no-azure-vm-mutations]]).
 */
@Injectable()
export class MtReconcileService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MtReconcileService.name);
  private readonly tz = deploymentScheduleTz();
  private readonly namePrefix = process.env.MANAGED_NAME_PREFIX ?? '';
  private readonly intervalMs = envNumber(['MT_RECONCILE_INTERVAL_MS', 'RECONCILE_INTERVAL_MS'], 60_000, { min: 1000, integer: true }); // same set the boot schema admits (config/configuration.spec)
  private readonly spotThreshold = envNumber('SPOT_FALLBACK_THRESHOLD', 5, { integer: true });
  private running = false;
  private stopping = false; // set by onModuleDestroy to signal the loop to stop accepting new passes
  private heartbeatHydration?: Promise<void>;
  private loopStarted = false;
  private currentRun?: Promise<void>; // the in-flight runOnce() promise, awaited during shutdown
  private lastRunAtMs: number | null = null; // for the stall check (kept as ms alongside the ISO string)
  private lastSuccessAtMs: number | null = null; // last ERROR-FREE pass
  private bootedAtMs: number | null = null; // when the loop started — anchors the stall check before the first pass
  private runTimestamps: number[] = []; // completed-pass epochs for the rolling runsLastHour() progress signal (§3.7)
  private status: MtReconcileStatus = { lastRunAt: null, lastRunOk: false, lastSuccessAt: null, stalled: false, running: false, orgs: 0, accounts: 0, vms: 0, errors: [] };
  // Each org's own last-pass slice (tenant-safe view). Bounded by ACTIVE tenant count: every pass prunes slices whose
  // org is no longer in `listActiveOrgIds()` (U6-MEM-2 — before that a deleted org's slice was kept forever).
  private readonly perOrg = new Map<string, InternalOrgWorkerStatus>();

  /**
   * SEAM REWIRE (seam-rewire-DESIGN Step 5 — the RISKIEST, last): the worker's IN-SCOPE Azure surface — the
   * account-wide managed-box LIST (`listManagedVmRefsWithTags` → `InventoryV1.listManagedBoxes`), the fresh per-box
   * READ (`getManagedVm` → `WorkerPowerPort.getManagedBox`), the power CONVERGE (`start`/`deallocate` →
   * `WorkerPowerPort.start`/`stop`), the session probe (`checkSession` → `IdentityModelV1.checkSession`), and the
   * credential decrypt (`MtAzureCredentialFactory.toAccountRef` → the secretless `accountRefFromAccountDoc` minted
   * INSIDE the adapter) — all route through the multi-cloud provider seam. The seam's Azure adapter DELEGATES to the
   * SAME unchanged `AzureComputeService`, so every live SDK call is byte-identical (a pure refactor, no functional
   * gain until multi-cloud goes live). Invariants preserved:
   *  - READ-ONLY ON INTENT (settled): the worker is injected with the NARROW `WorkerPowerPort` (list + read + start +
   *    stop). It STRUCTURALLY LACKS `casOverrideTag` — the worker physically cannot write an intent tag, a future edit
   *    that tried fails `tsc`. There is no `desiredPowerState` tag (settled); the seam adds none.
   *  - LIST-LEVEL ORG GATE (no cross-org fresh read): `selectOrgVms` still runs on the tag-bearing list rows BEFORE
   *    any per-box read, so a foreign-org box on a shared subscription is dropped at the list and never fresh-read.
   *  - NAME-REUSE / IDOR + spot taxonomy: the fresh re-gate reads the LIVE box's own id + tags + size/region/maxPrice/
   *    evictionPolicy from the rich `ManagedBoxV1` (BLOCKER #1 / open-question 10); eviction/capacity/quota/price/sku
   *    stay DISTINCT via `classifyProviderError` (the typed adapter category, NOT a re-parse of the sanitized message).
   *  - SECRETLESS CREDENTIAL ROUTING (§5.3): the worker hands the seam ONLY a secretless `AccountRefV1` via the one
   *    sanctioned producer `accountRefFromAccountDoc(ctx, account)`; the credential is minted+attached INSIDE the
   *    adapter. The seam factory is obtained PER-CONTEXT (`forContext(this.workerContext(orgId))`) so its resolver is
   *    bound to the server-resolved worker `OrgContext`, never a caller-supplied `orgScopeId` (the IDOR defense).
   */
  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly accountsRepo: MongoAccountsRepo,
    private readonly vmsRepo: MongoVmsRepo,
    private readonly auditRepo: MongoAuditRepo,
    private readonly vms: MtVmsService,
    // T4+T7 durable gate (codex): the worker is injected the WORKER-NARROWED seam factory — its `forContext(ctx).power`
    // is a `WorkerPowerPort` (no intent writes, no delegated `*-AsUser`), so the worker cannot even NAME a user-delegated
    // op or an intent write through its seam. The concrete AzureSeamFactory (full) is assignable to this narrowed type.
    @Inject(RECONCILE_SEAMS) private readonly seams: WorkerSeamFactory<OrgContext>,
    private readonly scheduler: SchedulerRegistry,
    // DISPLAY-ONLY projection sources (design/track-b/saas-backend-wiring Decision A). Read in the BEST-EFFORT
    // projection pass AFTER power converges — never on the safety path. `idle` owns the effective-workload fact
    // (the Wave-0 port; the worker never duplicates raw-store/default logic); `rates` is the Retail-Prices source
    // the shared `perVmHourlyProjection` helper reads (the SAME source the cost estimate uses → they can't disagree).
    private readonly idle: MtIdleService,
    private readonly rates: RetailPricesService,
    // TZ-4: the org-default schedule tz (per-box tag → THIS → env). Read ONCE per org per pass (not per VM).
    private readonly settingsRepo: MongoSettingsRepo,
    private readonly admissions: BillingAdmissionService,
    // LIFE-1 (design/BOX-LIFECYCLE-PLAN.md Part 2 A2/A4/B6): the SAME in-process registry the box actions and the
    // delete use (one provider, BoxOperationsModule), and the delete journal for the discovery tombstone.
    private readonly registry: BoxActivityRegistry,
    private readonly boxOps: MongoBoxOperationsRepo,
    // Worker liveness persistence (M11 observability seam): persists per-org heartbeat state across restarts.
    private readonly heartbeatRepo: WorkerHeartbeatRepo,
    // The ownership registry (design §13.7): read for a VM that has no mirror row, written by the fenced insert, and
    // swept once per organization per pass. Required, not optional — a worker without it would create rows unfenced.
    private readonly ownership: OwnershipRepo,
    @Optional() private readonly connectionMetrics?: AzureConnectionMetricsRepo,
    // REQ-BOX-TEMPLATE: the create journal the reaper keeps (tombstones, unresolved attempts, the hand-over, held kept disks).
    // @Optional in its existing positional slot for the hand-built tests; production DI always supplies it (it is the SAME
    // instance the create path uses — MtVmsModule re-exports the module) and test/box-templates-wired-adversarial.e2e-spec.ts pins that.
    @Optional() @Inject(CreateJourneyService) private readonly journey?: CreateJourneyService,
    // Incremental local composition. No production provider until the complete runtime/consumer cutover passes.
    @Optional() private readonly stopObservations?: WorkerStopObservation,
  ) {}

  /** Best-effort projection bounds (codex MAJOR-5): a hung/failed pricing or idle source must NEVER delay or block
   *  start/stop, so the projection pass runs AFTER converge with bounded concurrency + a per-call timeout. */
  private readonly projectionConcurrency = envNumber('MT_PROJECTION_CONCURRENCY', 4, { integer: true });
  private readonly projectionTimeoutMs = envNumber('MT_PROJECTION_TIMEOUT_MS', 5000);

  async onApplicationBootstrap(): Promise<void> {
    // Tests drive runOnce() explicitly (a background loop against un-mocked Azure flakes unrelated suites, §1.1).
    if (process.env.NODE_ENV === 'test') return;
    // Inert during coexistence when Mongo is off — the single-tenant Postgres worker is the active path then (§9.1).
    if (!this.mongo.isConnected()) {
      this.logger.log('Mongo not connected — multi-tenant reconcile worker idle (single-tenant path active)');
      return;
    }
    // Hydration and manual passes share one gate: a late database read cannot replace a newer pass.
    this.bootedAtMs ??= Date.now(); // retain the existing first-pass stall anchor and180-second minimum
    await this.ensureHeartbeatHydration();
    if (this.stopping || this.loopStarted) return;
    this.loopStarted = true;
    const handle = setInterval(() => void this.runOnce(), this.intervalMs);
    this.scheduler.addInterval(INTERVAL_NAME, handle);
    void this.runOnce(); // immediate catch-up for schedule transitions missed while offline
    this.logger.log(`Multi-tenant reconcile loop started (every ${this.intervalMs}ms, tz=${this.tz})`);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) this.scheduler.deleteInterval(INTERVAL_NAME);
    // Wait for the in-flight pass to finish, so a shutdown never cuts a converge off between its Azure call and its
    // mirror write. Nest awaits this hook; main.ts bounds the whole shutdown (SHUTDOWN_TIMEOUT_MS). A pass that failed
    // has already been logged and counted by runOnce's own handling — its rejection must not abort the other hooks.
    if (this.currentRun) await this.currentRun.catch(() => undefined);
  }

  getStatus(): MtReconcileStatus {
    // stalled is computed LIVE (not cached) so a loop that STOPPED firing is detected without a fresh run (§3.7).
    return { ...this.status, running: this.running, stalled: assessStall(Date.now(), this.lastRunAtMs, this.intervalMs, this.bootedAtMs) };
  }

  /** OBSERVED completed reconcile passes in the trailing hour (prunes older) — the real progress signal the platform
   *  SystemHealth twin reads, not an estimate. Parity with the single-tenant worker's runsLastHour(). */
  runsLastHour(nowMs = Date.now()): number {
    const cutoff = nowMs - 3_600_000;
    this.runTimestamps = this.runTimestamps.filter((t) => t >= cutoff);
    return this.runTimestamps.length;
  }

  /** The interval-derived EXPECTATION (runs/hour) — for contrast against runsLastHour (observed << expected ⇒ lagging). */
  expectedRunsPerHour(): number {
    return Math.round(3600 / (this.intervalMs / 1000));
  }

  /**
   * M11's per-org reconcile-liveness seam (design §1/§4.1). The TENANT-safe slice: did THIS org's accounts
   * reconcile error-free recently, and is the loop ADVANCING (not just "last run ok")? `stalled` is the pure
   * `assessStall` over the worker's own timestamps (the loop is system-wide; if it stalls, it stalls for every
   * org); `ok`/`consecutiveFailures` are this org's own slice; `anchored` is false before the first pass / boot
   * anchor so M11 reports `unknown`, never a false `healthy`. No cross-org data — a tenant sees only its own slice.
   */
  getOrgStatus(orgId: string, nowMs = Date.now()): OrgWorkerLiveness {
    const slice = this.perOrg.get(orgId);
    const anchored = this.lastRunAtMs != null || this.bootedAtMs != null;
    return {
      stalled: assessStall(nowMs, this.lastRunAtMs, this.intervalMs, this.bootedAtMs),
      ok: slice?.ok ?? true,
      consecutiveFailures: slice?.consecutiveFailures ?? 0,
      lastRunAt: slice?.lastRunAt ?? null,
      anchored: anchored && slice != null && slice.lastRunAt != null,
    };
  }

  /**
   * Load persisted heartbeats on bootstrap so per-org state survives restarts.
   * Seeds the `perOrg` map with the recovered state from the `worker_heartbeats` collection.
   * Graceful degradation: if the read fails, logs and continues with empty state.
   */
  private ensureHeartbeatHydration(): Promise<void> {
    return this.heartbeatHydration ??= this.loadPersistedHeartbeats();
  }

  private async loadPersistedHeartbeats(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bound startup without applying a late result: only the winning read reaches the map mutation below.
      const heartbeats = await Promise.race([
        this.heartbeatRepo.getAll(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('Worker heartbeat hydration timed out')), HEARTBEAT_HYDRATION_TIMEOUT_MS);
        }),
      ]);
      if (this.stopping) return;
      for (const hb of heartbeats) {
        if (this.perOrg.has(hb.orgId)) continue; // preserve an already-observed newer slice
        this.perOrg.set(hb.orgId, {
          lastRunAt: hb.lastRunAt,
          ok: hb.lastRunAt !== null && hb.consecutiveFailures === 0, // restore the recorded result, never invent a clean pass
          accounts: 0,
          vms: 0,
          errors: hb.consecutiveFailures > 0 ? ['Previous worker pass failed; details are not persisted'] : [],
          consecutiveFailures: hb.consecutiveFailures,
          lastSuccessAt: hb.lastSuccessAt,
        });
      }
      if (heartbeats.length > 0) {
        this.logger.log(`MT reconcile — loaded ${heartbeats.length} persisted heartbeats`);
      }
    } catch (err) {
      this.logger.warn(`MT reconcile — failed to load persisted heartbeats: ${safeAzureMessage(err)}`);
      // Continue with unknown state until a fresh pass supplies an observation.
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  /**
   * Persist the heartbeat state for a single org after each org's pass completes.
   * Graceful degradation: if the write fails, logs and continues — never aborts a reconcile pass.
   */
  private async persistHeartbeat(orgId: string): Promise<void> {
    const slice = this.perOrg.get(orgId);
    if (!slice) return;

    try {
      await this.heartbeatRepo.upsert(orgId, {
        lastRunAt: slice.lastRunAt,
        lastSuccessAt: slice.lastSuccessAt ?? null,
        consecutiveFailures: slice.consecutiveFailures,
      });
    } catch (err) {
      this.logger.warn(`MT reconcile — failed to persist heartbeat for org ${orgId}: ${safeAzureMessage(err)}`);
      // Continue — heartbeat write failure must not abort the reconcile pass
    }
  }

  /**
   * The worker is not request-scoped, so it carries a system OrgContext for the org it is iterating. Only
   * `orgId` is consumed by the repos (the collection name IS the tenant boundary); the system identity makes
   * any debug/log line unambiguous. ctx.orgId is ALWAYS the org that owns the account being reconciled — never
   * a request context (codex worker-cut-over requirement, mt-vms.service.ts).
   */
  private workerContext(orgId: string): OrgContext {
    return { userId: 'system:reconcile', orgId, role: 'system:reconcile', subtreeIds: [orgId] };
  }

  /** One full pass over every non-suspended org. Non-overlapping. */
  async runOnce(): Promise<void> {
    if (this.running || this.stopping) return;
    // Idle cleanly if Mongo dropped after bootstrap (coexistence) — don't churn errors against a dead connection (codex).
    if (!this.mongo.isConnected()) return;
    this.running = true;
    this.currentRun = (async () => {
      await this.ensureHeartbeatHydration();
      if (this.stopping || !this.mongo.isConnected()) return;
      await this._runOnce();
    })();
    try {
      await this.currentRun;
    } finally {
      this.running = false;
      this.currentRun = undefined;
    }
  }

  /** Internal implementation of runOnce — separated to enable tracking the in-flight promise for graceful shutdown. */
  private async _runOnce(): Promise<void> {
    const errors: string[] = [];
    let accountCount = 0;
    let vmCount = 0;
    let orgIds: string[] = [];
    // TICK-WIDE projection queue (re-review BLOCKER): every org+account appends its display-only projection work
    // here DURING converge; it is drained by ONE `runProjectionPass` AFTER the whole convergence phase, so account
    // A's (possibly slow, bounded) projection can never block account B's start/stop.
    const projectionQueue: QueuedProjection[] = [];
    try {
      orgIds = await this.orgs.listActiveOrgIds();
      /**
       * Drop status slices for orgs that are no longer active (U6-MEM-2). `perOrg` is written per pass and was never
       * pruned, so a deleted org left its slice behind for the life of the process — small, and bounded by tenant
       * count rather than by anything an attacker drives, which is why it was ranked low rather than ignored.
       *
       * The prune is SELF-HEALING and derived from the pass's own authoritative list: no extra query, no separate
       * delete path to keep in step with org deletion, and no way for the two to disagree. It also runs BEFORE the
       * loop, so a slice for a deleted org can never be read back as current status.
       */
      const active = new Set(orgIds);
      for (const known of [...this.perOrg.keys()]) if (!active.has(known)) this.perOrg.delete(known);

      for (const orgId of orgIds) {
        const ctx = this.workerContext(orgId);
        // TZ-4: this org's default schedule tz, read ONCE per pass (a per-box scheduleTz tag still overrides it). A
        // settings-read blip must never stall power convergence → fall back to the deployment tz (§3.7 degrade).
        let orgTz = this.tz;
        try {
          orgTz = (await this.settingsRepo.load(ctx)).scheduleTzDefault || this.tz;
        } catch (err) {
          this.logger.warn(`MT reconcile — settings load failed for org ${orgId}, using deployment tz: ${safeAzureMessage(err)}`);
        }
        // Track THIS org's own errors/counts separately so each tenant can see only its own worker health (§5.2 —
        // the global status aggregates cross-org data and is platform-operator-only; per-org is tenant-safe).
        const orgErrors: string[] = [];
        let orgVms = 0;
        let accounts: AccountDoc[] = [];
        let accountsRead = false;
        // every VM id the org's accounts listed this pass, and how many accounts listed successfully (registry retention)
        const listing: OrgListing = { ids: new Set<string>(), accounts: 0 };
        try {
          accounts = await this.accountsRepo.list(ctx);
          accountsRead = true;
        } catch (err) {
          orgErrors.push(`accounts: ${safeAzureMessage(err)}`); // per-org error never names another org
          this.logger.warn(`MT reconcile — failed to list accounts for org ${orgId}: ${safeAzureMessage(err)}`);
        }
        for (const account of accounts) {
          accountCount += 1;
          try {
            // reconcileAccount converges power for every claimed VM and APPENDS its display-only projection work to
            // the tick-wide queue (it does NOT run the projection itself — that is one pass at the end of the tick).
            orgVms += await this.reconcileAccount(ctx, account, orgTz, projectionQueue, listing);
          } catch (err) {
            const safe = err instanceof SafeAzureError ? err.message : safeAzureMessage(err);
            orgErrors.push(`${account.name}: ${safe}`);
            this.logger.warn(`MT reconcile — account failed ${orgId}/${account.name}: ${safe}`);
          }
        }
        // Registry retention (design §13.3): only when EVERY account of the org listed this pass — a VM on an account that
        // failed to list would look unlisted and lose a document it still needs.
        if (accountsRead && listing.accounts === accounts.length) await this.sweepRegistry(ctx.orgId, listing.ids);
        vmCount += orgVms;
        errors.push(...orgErrors.map((e) => `${orgId}/${e}`)); // the global (platform) view keeps the org prefix
        const orgOk = orgErrors.length === 0;
        const priorFailures = this.perOrg.get(orgId)?.consecutiveFailures ?? 0;
        const priorLastSuccessAt = this.perOrg.get(orgId)?.lastSuccessAt ?? null;
        const lastRunAt = new Date().toISOString();
        this.perOrg.set(orgId, {
          lastRunAt,
          ok: orgOk,
          accounts: accounts.length,
          vms: orgVms,
          errors: orgErrors,
          consecutiveFailures: orgOk ? 0 : priorFailures + 1, // reset on a clean pass; bump on a failing one (M11 'degraded')
          lastSuccessAt: orgOk ? lastRunAt : priorLastSuccessAt,
        });
        // Persist heartbeat after each org pass (graceful degradation on failure)
        await this.persistHeartbeat(orgId);
      }
      // SAFETY ORDERING (re-review BLOCKER): EVERY org+account has now converged power above. ONLY NOW do we run the
      // single best-effort projection pass over the whole tick's queue — so no account's projection (bounded but
      // possibly slow) could have delayed any account's start/stop. Best-effort: a hung/failed source is logged, the
      // field left at its prior value (§3.7); a thrown projection-pass error must never fail the converge tick.
      try {
        await this.runProjectionPass(projectionQueue);
      } catch (err) {
        this.logger.warn(`MT reconcile — projection pass failed (display-only, power already converged): ${safeAzureMessage(err)}`);
      }
    } catch (err) {
      errors.push('Multi-tenant reconcile pass failed');
      this.logger.error(`MT reconcile pass failed: ${safeAzureMessage(err)}`); // sanitize — a Mongo error can echo a connection URI
    } finally {
      const now = Date.now();
      this.runTimestamps.push(now); // record this completed pass for the rolling runsLastHour() progress signal (§3.7)
      this.lastRunAtMs = now;
      const ok = errors.length === 0;
      if (ok) this.lastSuccessAtMs = now; // last ERROR-FREE pass — the "actually converging" signal (§3.7)
      this.status = {
        lastRunAt: new Date(now).toISOString(),
        lastRunOk: ok,
        lastSuccessAt: this.lastSuccessAtMs == null ? null : new Date(this.lastSuccessAtMs).toISOString(),
        stalled: false, // a pass just completed → not stalled (getStatus recomputes live thereafter)
        running: false,
        orgs: orgIds.length,
        accounts: accountCount,
        vms: vmCount,
        errors,
      };
    }
  }

  /**
   * Reconcile one org account: list → org-isolation gate → fresh read + re-gate → mirror + converge power. The
   * display-only workload+$/hr projection for each mirrored VM is APPENDED to the tick-wide `projectionQueue` (NOT
   * run here) so it executes strictly AFTER every org+account has converged (re-review BLOCKER — no projection may
   * delay any account's start/stop).
   */
  private async reconcileAccount(ctx: OrgContext, account: AccountDoc, orgTz: string, projectionQueue: QueuedProjection[], listing: OrgListing): Promise<number> {
    const stopObservations = (account.cloud ?? 'azure') === 'azure' ? this.stopObservations : undefined;
    // Defense-in-depth (codex): the collection boundary already guarantees this, but refuse to reconcile an account
    // whose stored orgId stamp disagrees with the iterated org — a misrouted doc must never have its VMs mirrored here.
    if (account.orgId !== ctx.orgId) throw new SafeAzureError('account org-stamp mismatch — refusing to reconcile');

    // PER-CONTEXT seam: the credential mint/resolver is closed over THIS worker `OrgContext` (IDOR defense) — a
    // forged/stale orgScopeId on the secretless ref can never select a foreign org's accounts collection (§1.1.1).
    // READ-ONLY ON INTENT + T4/T7 (the DURABLE TYPE gate, codex-hardened): `this.seams` is a `WorkerSeamFactory`, so
    // `seams.power` is a `WorkerPowerPort` — `casOverrideTag`/`setScheduleTag` (intent writes) AND the W4 delegated
    // `startAsUser`/`stopAsUser`/`casOverrideTagAsUser` (user ops) are STRUCTURALLY ABSENT from its TYPE. The worker
    // cannot even NAME them (not just "chooses not to call them"); `seams.power.startAsUser` fails `tsc`. The full
    // `PowerControlV1` is never bound to a worker-reachable name — the compile-time boundary, not a convention.
    const seams = this.seams.forContext(ctx);
    const power: WorkerPowerPort = {
      getManagedBox: (acct, loc) => seams.power.getManagedBox(acct, loc),
      start: (acct, loc) => seams.power.start(acct, loc),
      stop: (acct, loc) => seams.power.stop(acct, loc),
      listManagedBoxes: (acct) => seams.inventory.listManagedBoxes(acct),
    };
    const identity: IdentityModelV1 = seams.identity;
    // the SECRETLESS seam ref (the one sanctioned producer): non-secret identity only — the credential is decrypted
    // and minted INSIDE the adapter via the ctx-bound resolver, never carried on the ref or logged (§5.3).
    const ref = accountRefFromAccountDoc(ctx, account);

    const session = await identity.checkSession(ref);
    if (!session.ok) throw new SafeAzureError(session.reason ?? 'session invalid'); // already a safe category

    // Claim a durable observation token BEFORE listing. Even a newer healthy/no-change pass invalidates
    // this token; marker versions separately protect re-adopt/clear episodes without comparing writer clocks.
    const quarantineObservation = await this.vmsRepo.beginQuarantineObservation(ctx, account._id);

    const listReadStartedAt = new Date();
    let listed: Array<{ loc: VmLocatorV1; name: string; tags: Record<string, string> }>;
    try {
      listed = await power.listManagedBoxes(ref);
      await this.connectionMetrics?.recordExpressInventory(ctx, account);
    } catch (err) {
      throw new SafeAzureError(safeAzureMessage(err)); // raw SDK errors can echo request/credential detail
    }
    const listObservedAt = new Date();
    for (const row of listed) listing.ids.add(row.loc.resourceId.toLowerCase());
    listing.accounts += 1;

    // CAPABILITY ENFORCEMENT (design/CAPABILITY-MANAGEMENT-DESIGN.md §6, impl-review hardened): the worker still
    // MIRRORS every VM (visibility, eviction/resize tracking, projection — all below) but must NOT converge power
    // when `power` is not effective. The list ABOVE just succeeded → it PROVES read access THIS pass, so we augment
    // the evidence with a fresh `lastRoleOkAt` (power resolves to `declared`/effective rather than `missing` from a
    // stale marker) and evaluate the FULL `effective` predicate — which still honors an admin disable (intent=off),
    // a CONFIRMED `denied` (deniedAt), and freshness. NOT intent-only (a read probe never proves a write, and a
    // confirmed denial must fail closed). Re-evaluated every pass; a mid-pass admin disable is caught next pass.
    // A successful list this pass supersedes any STALE stored role-rejection category — clear it in the augmented
    // evidence (a real current revoke would have failed the list/checkSession above and aborted the account).
    const powerEnabled = powerEffectiveAfterSuccessfulList(account); // the ONE rule the dry-run and the forecast share
    if (!powerEnabled) {
      this.logger.log(`MT reconcile — power capability NOT effective for org ${ctx.orgId} account ${account.name}: mirroring only, NOT converging power`);
    }

    // List-level isolation gate (cheap): only VMs claimed by THIS account's nonce survive — foreign-org VMs in a
    // shared subscription are dropped here, so we never even fresh-read them. The gate reads {name, tags}; the row
    // carries its `loc` through so the per-box fresh read uses the canonical id (the prefix gate matches `name`, the
    // box's DISPLAY name, NOT loc.name — identical to the direct path where they coincide on Azure).
    const { claimed, rejected } = selectOrgVms(listed, account.spOrgNonce, this.namePrefix || undefined);
    if (stopObservations) for (const rejection of rejected) {
      if (!['no-org-tag', 'other-org'].includes(rejection.reason)) continue;
      // Do not read or retain a foreign discovery. Only this org's prior identity-bound mirror admits
      // a history-only loss from the authorized list. Head/mirror timestamps fence newer observations.
      const prior = await this.vmsRepo.getByAzureId(ctx, rejection.vm.loc.resourceId);
      if (!prior || prior.accountId !== account._id) continue;
      const read = await stopObservations.prepare(ctx, account._id, rejection.vm.loc.resourceId);
      await stopObservations.lost(ctx, { ...read, readStartedAt: listReadStartedAt }, account, prior,
        'nonce-mismatch', listObservedAt);
    }
    // The org's live managed set (the LIST snapshot's canonical ids) — drives quarantine. Built from the list, NOT
    // the fresh read, so a box claimed-at-list but transiently unreadable this pass is NOT falsely quarantined
    // (byte-identical to the direct path, which built this from `claimed.map((r) => r.azureId)`). `loc.resourceId`
    // IS the canonical azureId the inventory adapter carries (= the mirror's `vm.azureId`).
    const claimedIds = new Set(claimed.map((r) => r.loc.resourceId));

    let count = 0;
    for (const r of claimed) {
      // One VM's failure (fresh-read, mirror, or a transient power error) must NOT skip the rest of the account —
      // parity with the single-tenant worker's per-VM tryPower resilience (codex). Logged SAFE, never the raw error.
      try {
        // Fresh read right before acting (never reconcile a stale tag/power snapshot). Through the seam the locator
        // is the canonical id (the adapter re-parses {rg,name}); the rich `ManagedBoxV1` carries the mirror columns.
        // DESIGN §13.7 (observation generation). The mirror row is read FIRST; only when none exists is the VM's registry
        // document read, and BEFORE the fresh Azure read below — so an existing row costs no registry read, and a
        // release that completes after this point is seen by the fence when the new row is created.
        let prior = await this.vmsRepo.getByAzureId(ctx, r.loc.resourceId);
        let registryRead = prior ? null : await this.readRegistry(r.loc.resourceId);
        const stopRead = stopObservations ? await stopObservations.prepare(ctx, account._id, r.loc.resourceId) : null;
        const readStartedAt = stopRead?.readStartedAt ?? new Date(); // earliest possible cloud-read time
        const box = await power.getManagedBox(ref, r.loc);
        /**
         * WHEN we looked, not when we get round to writing. The pass does real work between this read and the
         * mirror writes below — more reads, power operations, database round trips — and stamping those writes
         * with `now` claims the observation is fresher than it is. A lifecycle event recorded in that gap would
         * then be overwritten by a snapshot taken BEFORE it (independent review, 2026-09-10).
         */
        const observedAt = new Date();
        if (!box) {
          // ACCOUNT-ABORT ON MID-PASS RBAC LOSS (behavior-preservation parity with the direct path). The seam's
          // Azure adapter maps a forbidden/auth_failed scoped read → null (the per-request-consumer "not managed
          // here" contract, shared by mt-vms/mt-cost — NOT changed here). But for the WORKER a null read of a box
          // that was JUST claimed-with-valid-org-tags in this pass's list is AMBIGUOUS: a genuine vanish/unmanage
          // vs an account-wide auth/AUTHZ loss in the window after the list (the SP revoked OR the role removed). The
          // direct path (single-tenant getManagedVm threw the raw 403 → account abort) distinguished these; the
          // swallowing adapter does not. Re-probe with an AUTHORIZED account-level read — `listManagedBoxes` does NOT
          // swallow forbidden (it throws the raw 403/401), so it exercises real RBAC, not just credential mint (a
          // `checkSession` mint-probe would pass on a pure role removal and miss it — codex review). A throw ⇒ the
          // same account-wide auth/authz failure the direct path aborted on ⇒ surfaced ONCE per account via the catch.
          // A clean re-list ⇒ the box genuinely left the managed set between list and read ⇒ continue (unchanged).
          try {
            const verified = await power.listManagedBoxes(ref);
            if (prior && stopRead && stopObservations && !verified.some(row =>
              row.loc.resourceId.toLowerCase() === r.loc.resourceId.toLowerCase())) {
              await stopObservations.lost(ctx, stopRead, account, prior, 'source-gone', new Date());
            }
          } catch (probeErr) {
            if (probeErr instanceof StopObservationFailure) throw probeErr;
            const probeCat = classifyProviderError(probeErr);
            if (probeCat === 'forbidden' || probeCat === 'auth_failed') {
              // Throw a TYPED auth_failed so the per-VM catch's classifyProviderError reads the category directly and
              // re-throws to abort the account — never a per-VM `unknown` from re-parsing a sanitized message.
              throw new SessionRevokedError(safeAzureMessage(probeErr));
            }
            // a transient/non-auth probe error is not an authorization signal — treat the box as a per-VM skip.
          }
          continue; // creds+role still valid (or a transient probe blip) ⇒ a genuine vanish, not an account-wide loss
        }
        // Map the rich cloud-agnostic box → the `ManagedVm` shape the PURE functions (planVmReconcile / mirror /
        // trackEviction / detectExternalResize) consume — a behavior-preserving re-shape of the SAME live read.
        // `box.resourceId` is the LIVE box's own id (BLOCKER #1: never the echoed request id) → the mirror identity.
        const vm = toManagedVm(box);
        // The locator for the POWER op is built from the FRESH box (its LIVE canonical id + parsed coordinates), NOT
        // the stale list row — so we converge on exactly what we just read. This matches the direct path (which called
        // `azure.start(ref, vm.resourceGroup, vm.name)` on the FRESH `getManagedVm` result) AND strengthens the
        // name-reuse defense: a delete+recreate at the same RG+name has a DIFFERENT live id, and we act on that live
        // id, never the stale list id (codex review MAJOR). Coordinates fall back to the list row only when absent.
        const freshLoc: VmLocatorV1 = {
          resourceId: box.resourceId,
          region: box.region ?? r.loc.region,
          groupOrName: box.coordinates?.group ?? box.resourceGroup ?? r.loc.groupOrName,
          name: box.coordinates?.name ?? box.name ?? r.loc.name,
        };

        // Authoritative re-gate on the FRESH tags + decide the action (defense: the spotOrg tag could have changed
        // since the list snapshot — fail closed if it no longer belongs to this org).
        // Resolve power in the BOX'S OWN timezone (per-box scheduleTz tag → deployment default), so a box scheduled
        // 09:00–17:00 in America/New_York converges on NY local time, not the deployment's Europe/London (owner
        // decision 2026-07-11: org default + per-box override). Priority: per-box scheduleTz tag → org default (orgTz,
        // loaded once per pass) → deployment SCHEDULE_TZ.
        const plan = planVmReconcile(vm, account.spOrgNonce, this.namePrefix || undefined, nowInZone(resolveScheduleTz(vm.tags, orgTz, this.tz)));
        if (!plan.gate.ok) {
          if (prior && stopRead && stopObservations && ['no-org-tag', 'other-org'].includes(plan.gate.reason) &&
            vm.azureId.toLowerCase() === stopRead.resourceId) {
            await stopObservations.lost(ctx, stopRead, account, prior, 'nonce-mismatch', observedAt);
          }
          continue;
        }

        // Capture the previously-mirrored power state BEFORE the mirror overwrites it — so we can distinguish an
        // Azure EVICTION (prior running, now down, still desired-running) from a stop we issued ourselves.
        // (the row was read above by the LISTED id; the live id can differ from it only in spelling — look it up again)
        if (vm.azureId !== r.loc.resourceId) {
          prior = await this.vmsRepo.getByAzureId(ctx, vm.azureId);
          if (!prior && !registryRead) registryRead = await this.readRegistry(vm.azureId);
        }
        // DISCOVERY TOMBSTONE (plan B6): a list read taken just before a box was deleted can still name it. A NEW row
        // is never created for a VM instance a delete operation of this org already saw removed.
        if (!prior && vm.vmId && (await this.boxOps.vmWasDeletedByApp(ctx, vm.vmId))) {
          this.logger.log(`MT reconcile — ${vm.name} (${ctx.orgId}) was deleted by the app; not re-discovered`);
          continue;
        }
        // The discovery path is an admission too: acquire the same durable fence as create/clone/adopt BEFORE
        // recording the VM as managed or issuing its first power mutation. A retained root fact survives removal.
        await this.admissions.discovered(ctx.orgId, vm.azureId, unambiguousTagValue(vm.tags, TAG.spotCreateId)); // a conflicted create id links to no create
        // An existing row is UPDATED, never recreated; a missing row is created by the generation-fenced insert. Either
        // may write nothing (§13.7): then this VM is left alone for the pass — no instance id, power or projection on a
        // row that is not there — and the next pass reads again.
        if (!(await this.mirror(ctx, account, vm, plan.eff!.desired, prior ? null : registryRead, stopRead, observedAt))) continue;
        if (!stopRead && vm.vmId && (await this.vmsRepo.recordInstanceId(ctx, vm.azureId, vm.vmId, readStartedAt)) === 'replaced') {
          // a different VM now lives at this address: its row was re-pointed and any delete fence of the old one lifted
          await this.auditVm(ctx, vm.azureId, 'box-replaced', 'a different VM instance now exists at this address; the record follows it');
        }
        count += 1; // a mirrored, org-owned VM
        // Queue the DISPLAY-ONLY projection onto the TICK-WIDE queue for AFTER every account converges (re-review
        // BLOCKER — never block start/stop on pricing). Key on the MIRROR ROW's `_id` (re-review MAJOR): a
        // SaaS-created VM has `_id='v…'` ≠ its ARM `azureId`, and BOTH `getEffectiveWorkloadForMirror` (rejects an id
        // with `/`, resolves by `_id`) and `setProjectionMirror` (matches `{_id}`) need the row id, never the azureId.
        // `prior._id` is the row id when it exists; for a brand-new worker-discovered row the upsert sets
        // `_id = azureId` ($setOnInsert), so `vm.azureId` IS that row's `_id`. FRESH live core facts + the prior
        // row's storage/IP metadata (the cost job syncs those on its own cadence; the worker never touches them here).
        projectionQueue.push({
          ctx,
          id: prior?._id ?? vm.azureId,
          facts: {
            size: vm.size, region: vm.region, priority: vm.priority,
            storageSyncedAt: prior?.storageSyncedAt ?? null,
            osDiskSku: prior?.osDiskSku ?? null, osDiskGiB: prior?.osDiskGiB ?? null,
            dataDiskSku: prior?.dataDiskSku ?? null, dataDiskGiB: prior?.dataDiskGiB ?? null,
            // ALL THREE markers, not just the first (review, 2026-08-30). Carrying `dataDiskMixedSku` alone let the
            // projection see the two newer ones as ABSENT, so a VM with an unreadable tier or size still persisted a
            // confident idle rate that the Boxes UI then showed. A rebuild that drops a field is the same silent
            // completeness as never writing it.
            dataDiskMixedSku: prior?.dataDiskMixedSku ?? null,
            dataDiskTierUnknown: prior?.dataDiskTierUnknown ?? null,
            dataDiskSizeUnknown: prior?.dataDiskSizeUnknown ?? null,
            hasStaticIp: prior?.hasStaticIp ?? null,
          },
        });

        if (!stopObservations) await this.trackEvictionRecovery(ctx, prior, vm, observedAt);
        await this.detectExternalResize(ctx, prior, vm);
        // Observed running ⇒ not blocked: clear any stale failure streak so a later restart doesn't inherit a stale
        // backoff (parity with the single-tenant mirror's running→clear), regardless of how it recovered.
        if (vm.powerState === 'running' && ((prior?.spotStartFailures ?? 0) > 0 || prior?.lastStartError || prior?.startAcceptedAt)) {
          await this.vmsRepo.clearStartFailures(ctx, vm.azureId);
        } else if (prior?.startAcceptedAt && plan.eff?.desired !== 'running') {
          // the start is no longer wanted (schedule closed / override to stop) while the box is still down: the accept
          // is moot, and a stale marker would otherwise be counted as a failed start when intent returns to running
          await this.vmsRepo.clearStartAccepted(ctx, vm.azureId);
        }

        // BEYOND-SPOT wave C1 (owner GATE-A 2026-07-10, relaxes the settled spot-only rule): converge power for
        // BOTH spot AND on-demand MANAGED VMs — on-demand keeps scale-to-zero (schedule + idle-stop → deallocate),
        // it just never gets EVICTION handling (trackEvictionRecovery returns early for non-spot). A priority OUTSIDE the
        // known set is still an anomaly → mirrored for visibility but NEVER powered (defense-in-depth). Eviction/
        // maxPrice/capacity stay spot-only (DOMAIN spot taxonomy — not applied here).
        if (vm.priority !== 'spot' && vm.priority !== 'ondemand') {
          this.logger.warn(`MT reconcile — ${vm.name} has an unknown priority '${vm.priority}': mirrored, NOT powered`);
          continue;
        }
        // Capability gate (§6): power disabled by admin → mirror already ran above; skip only the start/stop action.
        // A disabled "power" must actually stop the worker, not just hide a UI button (the security gap that would
        // otherwise make the toggle cosmetic).
        if (!powerEnabled) continue;
        // LIFE-1 exclusion (plan A2/A4): register the power action for THIS box, then read its delete fence fresh —
        // never converge a box a delete is running on or has fenced (a start would fight the delete, or bill again).
        const rowId = prior?._id ?? vm.azureId;
        if (!this.registry.tryBeginAction(rowId)) {
          this.logger.log(`MT reconcile — ${vm.name} (${ctx.orgId}): a delete is running; power not converged`);
          continue;
        }
        try {
          const fresh = await this.vmsRepo.get(ctx, rowId);
          if (!fresh || fresh.deleting) continue; // a row gone since the read was removed by a delete: never act on it
          // A box still marked quarantined is outside management until the quarantine is released. One whose claim
          // tags came back outside the app is in this pass's claimed set; detectQuarantine releases it once a pass
          // completes for its account, and it is converged from the pass after that. An account-wide failure after
          // the list skips detectQuarantine, so the box stays skipped — the safe side — until a pass completes.
          if (fresh.quarantinedAt) continue;
          await this.converge(ctx, power, ref, freshLoc, vm, plan.action!);
        } finally {
          this.registry.endAction(rowId);
        }
      } catch (err) {
        // An ACCOUNT-WIDE auth failure (the same creds will fail for every VM — e.g. the SP was revoked or lost
        // RBAC after checkSession) must ABORT the account and surface ONCE, not be logged per-VM (codex round 2).
        // A per-VM transient (a vanished VM, a single throttled/capacity power error) is logged; we continue.
        // ERROR-CATEGORY PRESERVATION (seam-rewire-DESIGN §3): read the TYPED adapter category via
        // `classifyProviderError` — a seam `*PowerError` already carries the authoritative class; re-parsing its
        // SANITIZED message would collapse most categories to `unknown` and silently break the account-abort branch.
        if (err instanceof StopObservationFailure) throw new SafeAzureError(err.message);
        const code = classifyProviderError(err);
        if (code === 'forbidden' || code === 'auth_failed') throw new SafeAzureError(safeAzureMessage(err));
        this.logger.warn(`MT reconcile — VM ${r.name} (${ctx.orgId}) failed: ${safeAzureMessage(err)}`);
      }
    }
    // Quarantine sweep AFTER a SUCCESSFUL list (a read failure already threw above) — a mirrored VM no longer in the
    // org's claimed set left management (spotOrg/managedBy removed, deleted, or name-prefix change), not vanished silently.
    await this.detectQuarantine(ctx, account._id, claimedIds, quarantineObservation.versions, quarantineObservation.token);
    // Stale-pending reaper (create-box design §3.2.8, codex R2-B1) — also scoped to a SUCCESSFUL list.
    await this.reapStalePendingCreates(ctx, account._id);
    return count;
  }

  /**
   * The DISPLAY-ONLY workload + $/hr projection pass (design Decision A / codex MAJOR-5 / re-review BLOCKER). Runs
   * ONCE at the VERY END of the reconcile tick — AFTER every org+account's core mirror + power-converge is complete
   * — over the tick-wide queue, so NO account's projection can delay ANY account's start/stop. Per VM, with bounded
   * concurrency + a per-call timeout, it:
   *  - reads the EFFECTIVE workload from the Wave-0 mt-idle port (operator-set wins; the worker never duplicates the
   *    raw-store/default logic) — a hung/failed read leaves `workload` at its prior value (timeout → skip the field);
   *  - computes the shared `perVmHourlyProjection` over the SAME Retail-Prices source the cost estimate uses
   *    (unknown→null, partial→idleRatePerHr null + rateStatus 'partial' — never a falsely-complete idle rate, §3);
   *  - stamps each independently via the targeted `setProjectionMirror` (`undefined` = leave at prior value).
   * Each item carries its OWN org `ctx` (the queue spans orgs) + the mirror row's `_id`. It writes NO intent tag and
   * issues NO power op — fact-only mirror; the worker stays read-only on intent.
   */
  private async runProjectionPass(items: QueuedProjection[]): Promise<void> {
    if (items.length === 0) return;
    const queue = [...items];
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        await this.projectOneVm(next.ctx, next.id, next.facts);
      }
    };
    // Bound the fan-out so a burst of VMs can't open hundreds of concurrent pricing/idle reads (resource safety).
    const lanes = Math.max(1, Math.min(this.projectionConcurrency, queue.length));
    await Promise.all(Array.from({ length: lanes }, () => worker()));
  }

  /** Project ONE VM's display-only workload + $/hr, each leg independently timed-out + best-effort (never throws).
   *  `vmId` is the MIRROR ROW's `_id` (the form `getEffectiveWorkloadForMirror`/`setProjectionMirror` both require). */
  private async projectOneVm(ctx: OrgContext, vmId: string, facts: ProjectionFacts): Promise<void> {
    const patch: Parameters<MongoVmsRepo['setProjectionMirror']>[2] = {};

    // workload — the Wave-0 mt-idle port (operator-set wins, else the single agreed default). On a miss/timeout we
    // LEAVE the prior value (omit the field) rather than blank a known workload to a guessed one.
    try {
      const workload = await this.withTimeout(this.idle.getEffectiveWorkloadForMirror(ctx, vmId), 'workload', vmId);
      patch.workload = workload;
      patch.workloadMirroredAt = new Date();
    } catch (err) {
      this.logger.warn(`MT reconcile — workload projection skipped ${ctx.orgId}/${vmId}: ${safeAzureMessage(err)}`);
    }

    // $/hr — the shared cost-honest helper over the Retail-Prices source (unknown→null, partial→idleRatePerHr null).
    try {
      const proj = await this.withTimeout(perVmHourlyProjection(this.rates, facts), 'rates', vmId);
      patch.computeRatePerHr = proj.computeRatePerHr;
      patch.idleRatePerHr = proj.idleRatePerHr; // null when partial/unknown — NEVER a falsely-complete idle rate (§3)
      patch.rateCurrency = proj.rateCurrency;
      patch.rateStatus = proj.rateStatus;
      patch.ratesMirroredAt = new Date();
    } catch (err) {
      this.logger.warn(`MT reconcile — rate projection skipped ${ctx.orgId}/${vmId}: ${safeAzureMessage(err)}`);
    }

    if (patch.workload === undefined && patch.computeRatePerHr === undefined) return; // both missed → nothing to stamp
    try {
      await this.vmsRepo.setProjectionMirror(ctx, vmId, patch);
    } catch (err) {
      this.logger.warn(`MT reconcile — projection mirror write skipped ${ctx.orgId}/${vmId}: ${safeAzureMessage(err)}`);
    }
  }

  /** Bound a best-effort projection read so a HUNG source can never delay the loop. A `setTimeout` race that always
   *  loses to a settled promise; on timeout it rejects (the caller logs + leaves the field at its prior value). The
   *  timer is cleared on settle so a slow source doesn't keep the event loop alive past the pass (no leak). */
  private withTimeout<T>(p: Promise<T>, leg: string, vmId: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`projection ${leg} timed out after ${this.projectionTimeoutMs}ms for ${vmId}`)), this.projectionTimeoutMs);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * Clear an evidence-backed spot eviction when the VM is observed running again. A running → down transition
   * cannot distinguish preemption from an external/tool stop, maintenance or a host failure. Only M5's event
   * ingestion path records an eviction, after positive preemption evidence and a confirming live read.
   */
  private async trackEvictionRecovery(
    ctx: OrgContext, prior: VmDoc | null, vm: ManagedVm,
    /** The instant the live box was READ. The mirror orders writes by it, so it must not be the write time. */
    observedAt: Date,
  ): Promise<void> {
    if (vm.priority !== 'spot') return;
    if (prior?.evictedAt && vm.powerState === 'running') {
      await this.vmsRepo.setEvicted(ctx, vm.azureId, null, observedAt);
      await this.auditVm(ctx, vm.azureId, 'recovered', `${vm.size}@${vm.region}`);
    }
  }

  /**
   * QUARANTINE: a mirror row for this account no longer in the org's live CLAIMED set — its managedBy/spotOrg tag
   * was removed, the VM was deleted, or it no longer matches the name prefix. Flagged + audited + surfaced (not
   * vanished silently); a row that returns is released. Pending-create reservations (azureId 'pending:…') are NOT
   * candidates — they're awaiting provisioning, not quarantined. Scoped to a SUCCESSFUL list (the caller threw on
   * a read failure) so an unreadable account never falsely quarantines its VMs.
   */
  /**
   * Determine the quarantine reason with one read through the worker's port (codex 2026-10-21 F5). That read returns a
   * box only while it still carries the app's managedBy marker, and returns null alike for a deleted VM, a VM whose
   * marker was removed, and a VM this credential can no longer read — so null is reported as 'not-found', never as a
   * deletion it cannot prove. A box that IS returned is still marked by the app but outside this org's claimed set:
   * its workspace claim changed ('tag-drift'). A failed read is 'unknown'. The reason is shown to the operator.
   */
  private async determineQuarantineReason(row: Pick<VmDoc, 'azureId' | 'name' | 'resourceGroup'>, seams: ReturnType<typeof this.seams.forContext>, ref: AccountRefV1): Promise<string> {
    // The locator comes from the mirror row, the same {canonical id, name, group} the converge path reads with —
    // never re-parsed from the id, which mis-reads a full ARM id's resource group.
    if (!row.name) return 'unknown';
    try {
      const box = await seams.power.getManagedBox(ref, { resourceId: row.azureId, name: row.name, groupOrName: row.resourceGroup });
      return box === null ? 'not-found' : 'tag-drift';
    } catch (err) {
      this.logger.warn(`MT reconcile — quarantine reason probe failed for ${row.azureId}: ${safeAzureMessage(err)}`);
      return 'unknown';
    }
  }

  /**
   * INVARIANT: a quarantine decision is applied only if no one changed the marker since the observation it rests on.
   * `baseline` is the per-row `quarantineVersion` snapshot taken BEFORE the account list this pass; `liveIds` is
   * that list. Every worker mark/clear compares the baseline version AND this pass's durable observation token; its audit row is
   * written ONLY when the write applied — so a box an admin re-adopted after the list was taken is not re-quarantined,
   * and no false 'left management' lands on its timeline. A version, not a timestamp: no clock comparison across
   * writers. A row absent from the baseline was created after the snapshot, so this pass has no observation of it
   * to judge and leaves it for the next one. A refused write needs no retry: the next pass re-observes the row.
   */
  private async detectQuarantine(ctx: OrgContext, accountId: string, liveIds: Set<string>, baseline: Map<string, number>, observationId: string): Promise<void> {
    const accounts = await this.accountsRepo.list(ctx);
    const account = accounts.find((a) => a._id === accountId);
    if (!account) return;
    
    const seams = this.seams.forContext(ctx);
    const ref = accountRefFromAccountDoc(ctx, account);
    
    for (const row of await this.vmsRepo.listByAccount(ctx, accountId)) {
      if (row.azureId.startsWith('pending:')) continue; // a reservation awaiting provisioning is not a quarantine candidate
      const baselineVersion = baseline.get(row.azureId);
      if (baselineVersion === undefined) continue; // created after the snapshot: no observation covers it this pass
      const live = liveIds.has(row.azureId);
      if (!live && !row.quarantinedAt) {
        const reason = await this.determineQuarantineReason(row, seams, ref);
        if (await this.vmsRepo.markQuarantinedIfUnchanged(ctx, row.azureId, reason, baselineVersion, observationId)) {
          await this.auditVm(ctx, row.azureId, 'vm-left-management', `left management: ${quarantineReasonWords(reason)}`);
        }
      } else if (live && row.quarantinedAt) {
        if (await this.vmsRepo.clearQuarantineIfUnchanged(ctx, row.azureId, baselineVersion, undefined, observationId)) {
          await this.auditVm(ctx, row.azureId, 'unquarantined', 'back under management');
        }
      }
    }
  }

  /**
   * Detect an EXTERNAL resize (S6 governance): the live SKU differs from what we last mirrored. The tool's OWN
   * resize updates the mirror immediately, so a divergence the worker sees here means the VM was resized OUTSIDE
   * the tool (portal/CLI/another actor). Read-only — we audit it, we don't undo it. Skips the first sighting (no
   * prior size) so a freshly-discovered VM isn't false-flagged.
   */
  private async detectExternalResize(ctx: OrgContext, prior: VmDoc | null, vm: ManagedVm): Promise<void> {
    if (!prior || !prior.size || prior.size === cap(vm.size)) return;
    this.logger.warn(`MT reconcile — ${vm.name}: EXTERNAL resize detected ${prior.size} → ${vm.size}`);
    await this.auditVm(ctx, vm.azureId, 'external-resize', `SKU changed outside the tool: ${prior.size} → ${cap(vm.size)}`);
  }

  /**
   * STALE-PENDING REAPER (create-box design §3.2.8, codex R2-B1): resolve reservation rows whose orchestration
   * never confirmed — `azureId: pending:*` with powerState `create-timeout` (marked by the saga) or `creating`
   * older than 30 min (a crash between reserve and confirm). Two outcomes, both AFTER a successful account list:
   *  - the created VM DID land: the worker has mirrored it as its own row whose spotCreateId tag = this row's id
   *    → drop the pending row (the real row carries the box; the plan cap stops double-counting);
   *  - nothing landed: drop the row and free the cap slot (the provisioner already compensated its resources;
   *    tagged strays are still discovered by the normal sync either way).
   * The 30-min TTL is deliberately > the provisioner's 10-min budget — a slow-but-alive create is never reaped.
   * This projection cleanup never clears the billing admission. Absence from one inventory read cannot prove
   * a timed-out cloud write will not land; positive matching discovery commits permanent usage separately.
   */
  private async reapStalePendingCreates(ctx: OrgContext, accountId: string): Promise<void> {
    const rows = await this.vmsRepo.listByAccount(ctx, accountId);
    const STALE_MS = 30 * 60_000;
    // REQ-BOX-TEMPLATE: the boxes this pass sees that a create reservation named as theirs (`spotCreateId`) — what a reaped
    // attempt is matched to when its VM turns up after all.
    const landedByCreateId = new Map<string, { id: string; row: VmDoc }>();
    for (const r of rows) {
      const created = unambiguousTagValue((r.tagsJson ?? {}) as Record<string, unknown>, TAG.spotCreateId);
      if (typeof created === 'string' && !r.azureId.startsWith('pending:')) landedByCreateId.set(created, { id: r._id, row: r });
    }
    for (const row of rows) {
      if (!row.azureId.startsWith('pending:')) continue;
      // BOTH states wait out the SAME stale window before an unresolved reap (codex R3-B1): a create-timeout
      // row's LRO may still be completing — freeing its cap early would let the org over-provision. Age is
      // measured from lastSeenAt (markCreateTimedOut stamps it) / lastActionAt (the reservation stamp).
      if (!PENDING_CREATE_STATES.includes(row.powerState)) continue;
      const landed = rows.find((r) => r !== row && tagHoldsExactly((r.tagsJson ?? {}) as Record<string, unknown>, TAG.spotCreateId, row._id));
      // REQ-BOX-TEMPLATE (§5 rows 3–9): a reservation the journal keeps `compensation-unresolved` is NOT a stale reservation to be
      // dropped on age. With no VM landed, its intended resources are re-read (operation first, then the resource by identity); it
      // is removed with durable terminal history and atomic hold/admission settlement only when every operation and resource is proven.
      if (row.createState === 'compensation-unresolved' && !landed && this.journey) {
        const outcome = await this.journey.reapUnresolved(ctx, row);
        if (outcome === 'removed') {
          await this.auditVm(ctx, row.azureId, 'create-reaped', `unresolved create of "${row.name}" closed — every part it left in Azure was proven removed or absent; cap slot freed`);
        }
        continue;
      }
      /**
       * F04. This used to read `if (!landed && ageMs <= STALE_MS) continue`, so finding the landed VM bypassed the
       * age check entirely and the reservation was deleted however young it was — including while the create saga
       * was still attaching disks to it. `markProvisioned` then matched nothing and threw "reservation vanished
       * before confirm", with the VM existing in Azure and BILLING. The decision now lives in a pure function so
       * every interleaving is a test rather than a timing experiment, and it waits for the saga to let go first.
       */
      const verdict = decidePendingCreateReap(row, Boolean(landed), Date.now(), STALE_MS);
      if (verdict.action === 'keep') continue;
      /**
       * F04-B. The delete is CONDITIONAL on the row still being a pending reservation, because `row` is a snapshot
       * and the create saga can call `markProvisioned` between the decision above and this line — turning the same
       * `_id` into a real VM row that this delete would then destroy while the VM exists and BILLS. F04 corrected
       * the decision; this closes the gap between deciding and writing. Found by the sweep for the same defect
       * shape after F03 (a second party writing a final answer while the first party is still working).
       */
      // LIFE-1 Part P1: when the VM landed as its own row, the reservation's create identity moves onto that row in the
      // SAME transaction as the removal (a removal the saga beat leaves the transfer rolled back with it).
      const removed = landed
        ? await this.removeReservationInto(ctx, row, landed)
        // a journaled attempt keeps its record (R6-03): removal + the `reaped-unresolved` record in ONE transaction
        : row.createRequestId && this.journey
          ? await this.journey.reapStaleIntoRecord(ctx, row, PENDING_CREATE_STATES)
          : await this.vmsRepo.removeIfStillPendingCreate(ctx, row._id, PENDING_CREATE_STATES);
      // No audit for a removal that did not happen: a row reading "reaped … cap slot freed" about a reservation
      // its owner reclaimed is precisely the kind of confidently-wrong log F04's `create-resolved` already was.
      if (!removed) continue;
      await this.auditVm(
        ctx,
        row.azureId,
        verdict.reason === 'resolved-after-owner-released' ? 'create-resolved' : 'create-reaped',
        verdict.reason === 'resolved-after-owner-released'
          ? `pending reservation "${row.name}" resolved — its create had already timed out and the VM landed as ${landed?.azureId} (spotCreateId match); cap no longer double-counted`
          : `pending reservation "${row.name}" reaped (stale ${row.powerState} >30min${landed ? `, VM landed as ${landed.azureId}` : ''}); cap slot freed`,
      );
    }
    // REQ-BOX-TEMPLATE: re-judge this account's reaped records and settle its due kept-disk holds (expiry alone never releases one)
    if (this.journey) {
      await this.journey.sweepAccount(ctx, accountId, landedByCreateId).catch((err: unknown) => {
        this.logger.warn(`MT reconcile — create-journal sweep failed for account ${accountId} (${ctx.orgId}): ${safeAzureMessage(err)}`);
      });
    }
  }

  /** The reservation's removal plus the transfer of its create identity onto the landed row — both or neither. */
  private async removeReservationInto(ctx: OrgContext, reservation: VmDoc, landed: VmDoc): Promise<boolean> {
    const NOT_REMOVED = Symbol('reclaimed');
    // REQ-BOX-TEMPLATE (build decision 3): the attempt's journal (request id, hash, template, progress, and `landed-incomplete` with
    // its missing list when a requested resource is unverified) moves with the identity, in the same transaction.
    const handOver = reservation.createRequestId && this.journey ? this.journey.handOver(reservation) : null;
    try {
      await this.mongo.withTransaction(async (session) => {
        // The reservation goes FIRST when it carries a request id: the unique partial index `one_row_per_create_request_id` would
        // otherwise see two rows holding the id inside this transaction. Either order commits or rolls back as a unit.
        if (handOver) {
          if (!(await this.vmsRepo.removeIfStillPendingCreate(ctx, reservation._id, PENDING_CREATE_STATES, session, reservation))) throw NOT_REMOVED;
          // a destination that changed since it was judged keeps the reservation too (the throw rolls the removal back)
          if (!(await this.vmsRepo.transferCreateIdentity(ctx, reservation, landed, session, handOver.set))) throw NOT_REMOVED;
          return;
        }
        // a destination that changed since it was judged keeps the reservation too: the next pass judges afresh
        if (!(await this.vmsRepo.transferCreateIdentity(ctx, reservation, landed, session))) throw NOT_REMOVED;
        if (!(await this.vmsRepo.removeIfStillPendingCreate(ctx, reservation._id, PENDING_CREATE_STATES, session, reservation))) throw NOT_REMOVED;
      });
    } catch (err) {
      if (err === NOT_REMOVED) return false; // the saga reclaimed the row: nothing removed, nothing transferred
      throw err;
    }
    // only AFTER the commit: the hold and the single-use reference follow what the transaction recorded
    if (handOver && this.journey) {
      await this.journey.afterHandOver(ctx, reservation, landed._id, handOver.complete).catch((err: unknown) => {
        this.logger.error(`MT reconcile — hand-over of "${reservation.name}" (${ctx.orgId}) committed but its kept-disk hold could not be settled (${safeAzureMessage(err)}); the hold sweeper settles it`);
      });
    }
    return true;
  }

  /** Append a worker audit row to the org's own collection (system actor; never carries credential material, §5.3). */
  private async auditVm(ctx: OrgContext, vmAzureId: string, action: string, detail: string): Promise<void> {
    await this.auditRepo.append(ctx, { actorUserId: 'system:reconcile', action, detail, vmAzureId });
  }

  /** Mirror the live VM into the org's collection via the documented per-org write seam (preserves lastAction/At). */
  private async mirror(ctx: OrgContext, account: AccountDoc, vm: ManagedVm, desired: string, newRow: { claim: ClaimView | null; readAt: Date } | null,
    stopRead: WorkerObservationRead | null = null, observedAt?: Date): Promise<boolean> {
    const doc: Omit<VmDoc, 'orgId'> = {
      _id: vm.azureId, // azureId is the cache identity WITHIN the org collection (codex B2)
      accountId: account._id,
      azureId: vm.azureId,
      name: cap(vm.name),
      resourceGroup: cap(vm.resourceGroup),
      region: cap(vm.region),
      size: cap(vm.size),
      priority: vm.priority,
      maxPrice: vm.maxPrice ?? null,
      evictionPolicy: vm.evictionPolicy ? cap(vm.evictionPolicy) : null,
      powerState: vm.powerState,
      desiredState: desired,
      project: vm.tags[TAG.project] ? cap(vm.tags[TAG.project]) : null,
      tagsJson: vm.tags ?? {},
      // null = the read did not say (never guessed regional): the attach list then does not offer this box
      zones: vm.zones ?? null,
      // Only when the read returned it: an absent value never erases a known creation time.
      ...(vm.createdAt && Number.isFinite(Date.parse(vm.createdAt)) ? { cloudCreatedAt: new Date(vm.createdAt) } : {}),
      lastSeenAt: new Date(),
    };
    if (stopRead && this.stopObservations && observedAt) {
      return this.stopObservations.mirror(ctx, stopRead, doc, vm.vmId ?? null, observedAt, newRow);
    }
    if (!newRow) {
      if (await this.vms.updateFromAzure(ctx, vm.azureId, doc)) return true;
      this.logger.log(`MT reconcile — ${vm.name} (${ctx.orgId}): its mirror row is gone (removed since it was read); not recreated this pass`);
      return false;
    }
    const outcome = await this.vms.insertDiscoveredFromAzure(ctx, vm.azureId, doc, this.ownership, newRow);
    if (outcome === 'written') return true;
    this.logger.log(`MT reconcile — ${vm.name} (${ctx.orgId}): mirror row not created this pass (${outcome === 'refused' ? 'the registry moved or an operation is running' : 'another writer created it first'}); the next pass reads again`);
    return false;
  }

  /** The VM's registry document, read BEFORE the fresh Azure read of the same VM (§13.7). `readAt` precedes the read. */
  private async readRegistry(azureId: string): Promise<{ claim: ClaimView | null; readAt: Date }> {
    const readAt = new Date();
    return { claim: await this.ownership.get(azureId), readAt };
  }

  /** Registry retention (§13.3), once per organization per pass; a failure is logged and never fails the pass. */
  private async sweepRegistry(orgId: string, listedIds: Set<string>): Promise<void> {
    try {
      const removed = await this.ownership.sweepStale(orgId, listedIds);
      if (removed > 0) this.logger.log(`MT reconcile — registry retention removed ${removed} stale document(s) for org ${orgId}`);
    } catch (err) {
      this.logger.warn(`MT reconcile — registry retention failed for org ${orgId}: ${safeAzureMessage(err)}`);
    }
  }

  /**
   * Issue the power action to converge toward intent, unless it is still settling (the cooldown guard — don't
   * re-issue the same action while Azure's instance view catches up). decideAction already returns 'none' for
   * transitioning states; the cooldown covers the window before the transition state is visible. Records the
   * action so the next pass honors the cooldown.
   *
   * The cooldown read→act→record is process-local (not a distributed lock), same as the single-tenant worker. The
   * deployment is single-process by design (modular monolith; multi-worker leader election is N/A) and the
   * non-overlap `running` guard prevents intra-process double-issue; a future multi-replica split would need a
   * lease (documented follow-on, not this increment).
   */
  private async converge(
    ctx: OrgContext,
    power: WorkerPowerPort,
    ref: AccountRefV1,
    loc: VmLocatorV1,
    vm: ManagedVm,
    action: 'start' | 'deallocate' | 'none',
  ): Promise<void> {
    if (action === 'none') return;
    const mirror = await this.vmsRepo.getByAzureId(ctx, vm.azureId);
    if (mirror?.lastAction === action && mirror.lastActionAt && Date.now() - new Date(mirror.lastActionAt).getTime() < ACTION_COOLDOWN_MS) {
      return; // recently issued the same action — let Azure settle
    }
    // Azure accepted the previous start but the box never came up (the operation failed asynchronously, or capacity
    // vanished): count it as a failure under the class already on record, else 'transient', so the retries back off
    // and the operator sees a reason instead of a permanent 'waiting'. recordStartFailure nulls startAcceptedAt, so
    // the next tick runs the normal backoff gate on the new count.
    if (action === 'start' && mirror?.startAcceptedAt) {
      const cls = keptStartClassOnTransient(vm.priority, mirror.lastStartError) ?? 'transient';
      // a spot box whose kept class is capacity goes through the threshold audit, so the 'capacity-blocked' row can
      // still fire when this asynchronous failure is the one that reaches the threshold
      if (vm.priority === 'spot' && cls === 'capacity') await this.bumpSpotFailures(ctx, vm, mirror);
      else await this.vmsRepo.recordStartFailure(ctx, vm.azureId, cls, (mirror.spotStartFailures ?? 0) + 1, new Date());
      await this.auditVm(ctx, vm.azureId, 'power-failed', 'start:accepted-not-running');
      return;
    }
    // After repeated FAILED spot starts, space the retries out (S6): exponential for capacity/transient, a flat slow
    // poll for quota. Spot-only ⇒ we still never give up — backoff only throttles the cadence. Gate on an ACTIVE
    // failure class so lastActionAt is the failed-start time, never a successful action's timestamp.
    if (
      action === 'start' &&
      mirror?.lastStartError &&
      startBackoffActive(mirror.spotStartFailures ?? 0, mirror.lastActionAt ?? null, new Date(), mirror.lastStartError as FailureClass)
    ) {
      this.logger.debug(`MT reconcile — ${vm.name}: backing off a spot start (${mirror.lastStartError}, ${mirror.spotStartFailures ?? 0} failures)`);
      return;
    }

    try {
      // Through the seam: start → WorkerPowerPort.start, deallocate → WorkerPowerPort.stop (deallocate KEEPS the
      // managed-disk root — the spot eviction-policy retain-data semantics, unchanged). The adapter re-parses
      // {rg,name} from the canonical id, so this is the SAME unchanged Azure SDK call.
      if (action === 'start') await power.start(ref, loc);
      else await power.stop(ref, loc);
    } catch (err) {
      // ERROR-CATEGORY PRESERVATION (seam-rewire-DESIGN §3): the seam `*PowerError` carries the authoritative
      // category — read it via `classifyProviderError`, NEVER re-parse the sanitized message (which would collapse
      // capacity/quota/price/sku/auth to `unknown` and silently break the DISTINCT spot taxonomy + account-abort).
      const category = classifyProviderError(err);
      // An account-wide auth failure must abort the whole account (surfaced once) — re-throw to the per-VM catch.
      if (category === 'forbidden' || category === 'auth_failed') throw err;
      // Spot-only: there is NO on-demand fallback. Surface WHY a start failed as DISTINCT states (quota ≠ capacity):
      // capacity = a retry will eventually find room; quota = a subscription limit, retrying alone won't help.
      await this.auditVm(ctx, vm.azureId, 'power-failed', `${action}:${category}`);
      if (action === 'start' && (category === 'network' || category === 'unknown')) {
        // A transient provider failure (timeout, DNS, throttling) — and an UNCLASSIFIED one ('unknown': no typed
        // category survived the seam, so we cannot tell it apart from a transient one) — backs off exponentially like
        // capacity instead of hammering Azure every tick; it is not a block class, so the box shows a retry countdown
        // and no 'blocked' reason. Only 'forbidden'/'auth_failed' (re-thrown above) and the typed block classes below
        // are treated differently. Applies to spot and on-demand boxes alike (the gate above already honours 'transient'); the
        // countdown is shown on both the spot and the on-demand card since 2026-10-27.
        // A network blip (or an unclassified failure) must not hide an operator-action reason already on record: keep that class, bump the count.
        const kept = keptStartClassOnTransient(vm.priority, mirror?.lastStartError);
        await this.vmsRepo.recordStartFailure(ctx, vm.azureId, kept ?? 'transient', (mirror?.spotStartFailures ?? 0) + 1, new Date());
      } else if (action === 'start' && isStartOperatorAction(category)) {
        await this.vmsRepo.recordStartFailure(ctx, vm.azureId, category, mirror?.spotStartFailures ?? 0, new Date());
      } else if (action === 'start' && vm.priority === 'spot') {
        if (category === 'capacity') await this.bumpSpotFailures(ctx, vm, mirror);
        else if (category === 'quota') await this.markQuotaBlocked(ctx, vm, mirror);
        else if (category === 'spot_price_too_low' || category === 'sku_region_unavailable') {
          // DISTINCT spot blocks that won't self-heal by waiting for capacity (DOMAIN §4 — don't collapse into
          // capacity). Record the exact reason in the mirror so the operator sees it per-VM (the power-failed audit
          // above already carries the category for the feed). Don't bump the capacity streak — it's not capacity.
          await this.vmsRepo.recordStartFailure(ctx, vm.azureId, category, mirror?.spotStartFailures ?? 0, new Date());
        }
      } else if (action === 'start' && isOnDemandStartBlock(category)) {
        /**
         * An ON-DEMAND box's start failure is recorded too (2026-09-19, ISLET (c)) — it used to be audited and then
         * dropped, so the box sat down with no reason on its screen. Only the classes that exist without a bid, and
         * none of the spot follow-ups: no `capacity-blocked` / `quota-blocked` rows, because those feed the eviction
         * history and its counters, which are about spot. The count still rises, so the backoff above spaces out
         * the retries exactly as it does for spot — a quota wall is not hammered once a minute.
         */
        await this.vmsRepo.recordStartFailure(ctx, vm.azureId, category, (mirror?.spotStartFailures ?? 0) + 1, new Date());
      }
      return; // handled like the single-tenant tryPower — don't arm the cooldown; next tick retries (after backoff)
    }
    // An ACCEPTED start (Azure took the command; the seam does not wait for the operation) is NOT proof the box runs.
    // The prior failure class/count stay on record as "pending" (startAcceptedAt) until the box is OBSERVED running
    // (the observed-running clear) or the operation fails again (recordStartFailure) — erasing them here would leave
    // the box silent if the asynchronous operation then fails. If the box is still down at the next converge, the
    // accepted-not-running block above counts it as a failed start.
    if (action === 'start') await this.vmsRepo.recordStartAccepted(ctx, vm.azureId, new Date());
    else await this.vmsRepo.recordAction(ctx, vm.azureId, action, new Date());
  }

  /** Record a spot-capacity start failure; flag "capacity blocked" at the threshold (DISTINCT from quota — spot gate). */
  private async bumpSpotFailures(ctx: OrgContext, vm: ManagedVm, mirror: VmDoc | null): Promise<void> {
    const prev = mirror?.spotStartFailures ?? 0;
    const next = prev + 1;
    await this.vmsRepo.recordStartFailure(ctx, vm.azureId, 'capacity', next, new Date());
    // Audit on ENTERING the blocked state: the count reaches the threshold and the box was not already capacity-blocked
    // (a transient bump can carry the count past the threshold before the first capacity failure names the cause).
    if (next >= this.spotThreshold && (mirror?.lastStartError !== 'capacity' || prev < this.spotThreshold)) {
      this.logger.warn(`MT reconcile — ${vm.name}: spot capacity blocked after ${next} failed starts`);
      await this.auditVm(ctx, vm.azureId, 'capacity-blocked', `${next} failed spot starts`);
    }
  }

  /**
   * Flag a QUOTA-blocked start — DISTINCT from capacity (spot gate, DOMAIN §4). Quota is a subscription limit, so
   * it is surfaced IMMEDIATELY (not threshold-based) and is actionable (raise the quota); retrying alone won't help.
   * Does NOT touch the capacity failure streak; audits only on the FIRST flag (no per-poll spam).
   */
  private async markQuotaBlocked(ctx: OrgContext, vm: ManagedVm, mirror: VmDoc | null): Promise<void> {
    const firstFlag = mirror?.lastStartError !== 'quota';
    await this.vmsRepo.recordStartFailure(ctx, vm.azureId, 'quota', mirror?.spotStartFailures ?? 0, new Date());
    if (firstFlag) {
      this.logger.warn(`MT reconcile — ${vm.name}: spot start blocked by QUOTA (raise the subscription quota)`);
      await this.auditVm(ctx, vm.azureId, 'quota-blocked', 'spot start hit a quota limit');
    }
  }
}
