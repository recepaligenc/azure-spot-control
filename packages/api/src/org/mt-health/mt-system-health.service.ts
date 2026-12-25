import { Injectable, Optional } from '@nestjs/common';
import { StopRuntimeScheduler } from '../../mt-events/stop-runtime/runtime-scheduler';
import type { SystemHealth, WorkerLivenessSummary } from '@idlezero/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { IngestDeliveryRepo } from '../../mt-events/ingest-delivery.repo';
import { MtEventDrainService } from '../../mt-events/mt-event-drain.service';
import { OrgService, type OrgContext } from '../org.service';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { MtReconcileService } from '../mt-reconcile/mt-reconcile.service';
import { isCapacityBlocked, isQuotaBlocked } from '../../spot/spot-block';
import { isStartPending } from '../../reconcile-shared/pending-start';

/**
 * The MULTI-TENANT system-health twin (closes L4 BLOCKER-3). Produces the SAME `SystemHealth` contract the legacy
 * `SystemHealthService` did — but from the Mongo mirror + the multi-tenant reconcile worker, not Postgres + the
 * single-tenant worker.
 *
 * SCOPE DECISION — PLATFORM-scoped (cross-org), NOT per-org (design note, §1.8 honesty):
 *   `SystemHealth` is a FLEET snapshot. The legacy producer did a single UNFILTERED `prisma.vmCache.findMany()` —
 *   inherently the whole control plane's fleet, an OVERSIGHT view, never one tenant's slice. The multi-tenant
 *   reconcile worker's own `getStatus()` is likewise platform-wide (it aggregates cross-org data and is documented
 *   "platform-operator-only", mt-reconcile.service.ts). So the faithful twin is PLATFORM-scoped: it reads the
 *   worker's platform heartbeat and aggregates fleet counts across EVERY non-suspended org's VM mirror. A per-org
 *   variant would CHANGE the contract's meaning (each tenant sees only its own fleet) and would NOT preserve the
 *   "whole control-plane health" capability the route existed to provide — so the capability is preserved by making
 *   it a platform view, gated to the platform oversight (`admin`) role at the controller (§5.2).
 *
 * The key assertion is unchanged (§3.7 diagnosability): the worker is PROGRESSING. `stale` comes from the worker's
 * own live `assessStall` (the mt `MtReconcileStatus.stalled`), a superior signal to a bare "last run ok". Fleet
 * metrics keep eviction / capacity / quota DISTINCT (never collapsed), reusing the SAME `spot-block` verdicts the
 * VM cards + alerts use so they can never disagree. Read-only on everything; touches no cloud resource.
 */
@Injectable()
export class MtSystemHealthService {
  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly vmsRepo: MongoVmsRepo,
    private readonly reconcile: MtReconcileService,
    private readonly deliveryLog: IngestDeliveryRepo,
    // From MtEventsModule's EXPORT, never re-provided: its state is per-instance, so a local copy would report a
    // loop that was never armed — forever, and healthy-looking. `mt-health.module.ts` explains; an e2e pins it.
    private readonly drain: MtEventDrainService,
    @Optional() private readonly stops?: StopRuntimeScheduler,
  ) {}

  async get(): Promise<SystemHealth> {
    const status = this.reconcile.getStatus();
    const now = Date.now();
    const ageSeconds = status.lastRunAt ? Math.round((now - new Date(status.lastRunAt).getTime()) / 1000) : null;

    // Aggregate the fleet across EVERY non-suspended org's VM mirror (the platform cross-org view). Each org's
    // collection is reached ONLY through the org-scoped repo bound to a SYSTEM context for that org — never a raw
    // tenant handle — so the platform read still routes through the one validated OrgStore choke point.
    const vms = await this.allManagedVms();
    // A row that left management carries a stale failure class, not a current block (codex 2026-11-14; parity with the
    // metrics gauges, which already exclude it). Evictions in the last 24h stay: that is history, not a current state.
    const current = vms.filter((v) => !v.quarantinedAt);
    const quotaBlocked = current.filter((v) => isQuotaBlocked(toSpotState(v))).length;
    const capacityBlocked = current.filter((v) => isCapacityBlocked(toSpotState(v))).length;
    const evictions24h = vms.filter((v) => v.evictedAt && now - new Date(v.evictedAt).getTime() < 24 * 3600 * 1000).length;

    // Per-org worker liveness summaries — graceful like allManagedVms: a single org's failure must not sink the
    // snapshot, and a Mongo-off boot must still return without throwing.
    const workerLiveness = await this.getWorkerLiveness();

    return {
      reconcile: {
        lastRunAt: status.lastRunAt,
        ageSeconds,
        stale: status.stalled, // the worker's OWN live stall verdict (assessStall over its heartbeat) — not a re-derivation
        lastRunOk: status.lastRunOk,
        runsLastHour: this.reconcile.runsLastHour(), // OBSERVED — the real progress signal (parity with legacy)
        expectedRunsPerHour: this.reconcile.expectedRunsPerHour(), // the expectation, for contrast
        errors: status.errors, // already SAFE per-account messages, org-prefixed (never raw Azure/credential detail, §5.3)
      },
      fleet: {
        // Rows that left management are neither managed nor running now, whatever powerState they last carried.
        managedVms: vms.filter((v) => !v.quarantinedAt).length,
        running: vms.filter((v) => !v.quarantinedAt && v.powerState === 'running').length,
        evictions24h,
        capacityBlocked,
        quotaBlocked,
      },
      /**
       * The delivery-log index backstop. It is surfaced HERE rather than left as an internal counter because an
       * unconsumed counter is instrumentation, not observability — nothing outside the process could see it, so
       * the best-effort behaviour it exists to make visible stayed invisible (review, 2026-08-31).
       *
       * Admin-scoped like the rest of this snapshot, and unlabelled by tenant on purpose: a per-tenant counter
       * would be an accumulator sized by the customer count, which is exactly what this api's own accumulation
       * gate rejects.
       */
      deliveryIndexEnsure: this.deliveryLog.indexEnsureStats(),
      eventDrain: this.drain.getHealth(now),
      ...(this.stops ? { stopRuntime: this.stops.getStatus() } : {}),
      workerLiveness,
      asOf: new Date().toISOString(),
    };
  }

  /**
   * Every managed VM across every non-suspended org (the platform fleet). Fan-out is bounded by the org count
   * (each is one collection read); a single org's read failure must not sink the whole snapshot — it is logged by
   * the repo path and that org contributes zero rows (best-effort aggregate, §3.7). A Mongo-off boot returns an
   * empty fleet (the worker is idle then too), never a throw.
   */
  private async allManagedVms(): Promise<VmDoc[]> {
    if (!this.mongo.isConnected()) return [];
    const orgIds = await this.orgs.listActiveOrgIds();
    const perOrg = await Promise.all(orgIds.map((orgId) => this.vmsRepo.list(this.systemContext(orgId))));
    return perOrg.flat();
  }

  /**
   * Per-org worker liveness summaries for the system health endpoint. Mirrors the graceful pattern of
   * allManagedVms: a Mongo-off boot returns an empty array, never a throw; a single org's failure is logged
   * and that org is omitted from the summary (best-effort observability). Each entry shows the org's worker
   * status (stalled/ok/anchored) so a single tenant's loop failure is visible without cross-tenant data exposure.
   */
  private async getWorkerLiveness(): Promise<WorkerLivenessSummary[]> {
    if (!this.mongo.isConnected()) return [];
    const orgIds = await this.orgs.listActiveOrgIds();
    return orgIds.map((orgId) => {
      const liveness = this.reconcile.getOrgStatus(orgId);
      return {
        orgId,
        stalled: liveness.stalled,
        ok: liveness.ok,
        consecutiveFailures: liveness.consecutiveFailures,
        anchored: liveness.anchored,
      };
    });
  }

  /** A system OrgContext for a platform read of one org's collection — only `orgId` is consumed by the repo (the
   *  collection name IS the tenant boundary); the system identity keeps any diagnostic line unambiguous. */
  private systemContext(orgId: string): OrgContext {
    return { userId: 'system:platform-health', orgId, role: 'system:platform-health', subtreeIds: [orgId] };
  }
}

/**
 * Project a mirror row onto the shared `spot-block` verdict shape (the SAME booleans the VM cards + alerts use). A start
 * Azure accepted that is not yet observed running (`isStartPending`) carries a PRIOR failure class, not a live block, so
 * it projects `lastStartError: null` exactly as the alerts / feed / box view do and the fleet counters agree with them.
 */
function toSpotState(v: VmDoc): { priority: string; spotStartFailures: number; lastStartError: string | null } {
  return { priority: v.priority, spotStartFailures: v.spotStartFailures ?? 0, lastStartError: isStartPending(v) ? null : (v.lastStartError ?? null) };
}
