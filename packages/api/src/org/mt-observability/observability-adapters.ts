/**
 * The SAFE-seam adapters that bind M11's read ports to the EXISTING services (so the pure derivation stays
 * dependency-free + testable, and the real reads happen at the edge — §3.6). Two adapters:
 *  - ReconcileLivenessAdapter → delegates to the new `MtReconcileService.getOrgStatus(orgId)` seam.
 *  - WakeTimingAdapter        → reads the org's wake timing facts via M6's `WakeIntentsRepo.listForWindow`,
 *                               reduced to the pure `WakeFact` shape the metrics aggregation consumes.
 * Both are read-only + org-scoped (the WakeStore collection name is the tenant boundary, fail-closed without an org id).
 */
import { Injectable } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { MtReconcileService } from '../mt-reconcile/mt-reconcile.service';
import { WakeIntentsRepo } from '../../mt-activator/wake-intents.repo';
import type { OrgReconcileLivenessPort } from './observability-ports';
import type { WakeTimingPort } from './observability-ports';
import type { OrgWorkerLivenessV1 } from '../../../../contracts/src/m11-observability';
import type { WakeFact } from './summarize-metrics';

@Injectable()
export class ReconcileLivenessAdapter implements OrgReconcileLivenessPort {
  constructor(private readonly reconcile: MtReconcileService) {}
  getOrgStatus(orgId: string, nowMs?: number): OrgWorkerLivenessV1 {
    return this.reconcile.getOrgStatus(orgId, nowMs);
  }
}

@Injectable()
export class WakeTimingAdapter implements WakeTimingPort {
  constructor(private readonly wakeIntents: WakeIntentsRepo) {}
  async wakeFactsSince(ctx: OrgContext, sinceMs: number): Promise<WakeFact[]> {
    const docs = await this.wakeIntents.listForWindow(ctx, sinceMs);
    return docs.map((d) => ({
      state: d.state,
      blockClass: d.blockClass,
      requestedAt: d.requestedAt,
      // a READY wake's terminal-ready time = its last transition; non-ready wakes carry no readyAt (excluded from latency)
      readyAt: d.state === 'ready' ? d.lastTransitionAt : null,
    }));
  }
}
