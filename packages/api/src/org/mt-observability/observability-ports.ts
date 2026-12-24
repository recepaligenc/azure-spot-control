/**
 * M11 narrow named seams (§3.6) — the boundaries the ObservabilityService depends on, so the pure derivation is
 * unit-testable with fakes and the LIVE cloud reads are isolated behind GATE-D ports that THROW a clear contract
 * error (never a fabricated success). M11 is read-only on every cloud; the only gated boundary is a LIVE cloud
 * metric/quota read needing real customer creds — un-runnable here (no `az`/`aws`/`gcp`), owner-verify.
 *
 * Two SAFE read seams (built now, mocked in tests):
 *  - OrgReconcileLivenessPort → the per-org reconcile-liveness slice (the new MtReconcileService.getOrgStatus).
 *  - WakeTimingPort           → the per-org wake timing facts (a narrow read over M6's WakeStore).
 *
 * Two GATE-D ports (throwing stubs + contract; the integration/owner deployment binds the real adapters):
 *  - LiveDriftCloudPort  → the ?live=1 fresh getManagedVm + nonce-gate leg (real ARM read).
 *  - LiveQuotaPort       → the live per-family vCPU used/limit read (Azure Capacity / AWS Service Quotas / GCP).
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import type { OrgWorkerLivenessV1 } from '../../../../contracts/src/m11-observability';
import type { WakeFact } from './summarize-metrics';
import type { LiveQuotaRead } from './assess-quota';
import type { DriftCloudV1 } from '../../../../contracts/src/m11-observability';

// ── SAFE seam: per-org reconcile-liveness ───────────────────────────────────────────────────────────────────────

export const ORG_RECONCILE_LIVENESS = Symbol('ORG_RECONCILE_LIVENESS');
export interface OrgReconcileLivenessPort {
  /** This org's reconcile-liveness slice — pure assessStall over the worker timestamps + this org's ok streak. */
  getOrgStatus(orgId: string, nowMs?: number): OrgWorkerLivenessV1;
}

// ── SAFE seam: per-org wake timing facts (the wake-latency/success source — NOT audit) ──────────────────────────

export const WAKE_TIMING = Symbol('WAKE_TIMING');
export interface WakeTimingPort {
  /** The org's wake facts in the window — request→ready/blocked timestamps + the distinct blockClass. Read-only. */
  wakeFactsSince(ctx: OrgContext, sinceMs: number): Promise<WakeFact[]>;
}

// ── GATE-D port: the live drift cloud leg (?live=1) ────────────────────────────────────────────────────────────

export const LIVE_DRIFT_CLOUD = Symbol('LIVE_DRIFT_CLOUD');
export interface LiveDriftCloudPort {
  /** A fresh getManagedVm + nonce-gate read for ONE box. GATE-D: needs real creds; returns 'unread' on failure. */
  readCloud(ctx: OrgContext, accountId: string, boxAzureId: string): Promise<DriftCloudV1>;
}

/** The SAFE-build default: a live cloud read is GATE-D (owner-run) — THROWS a clear contract error, never fakes a read. */
export class GateDLiveDriftCloud implements LiveDriftCloudPort {
  readCloud(): Promise<DriftCloudV1> {
    throw new HttpException(
      { error: 'live drift cloud read is owner-gated (GATE-D) — needs real customer creds; not runnable here', code: 'gate_d_live_read' },
      HttpStatus.NOT_IMPLEMENTED,
    );
  }
}

// ── GATE-D port: the live quota read ───────────────────────────────────────────────────────────────────────────

export const LIVE_QUOTA = Symbol('LIVE_QUOTA');
export interface LiveQuotaPort {
  /** Live per-family vCPU used/limit for one account. GATE-D: needs creds + the per-cloud quota API (Open-Q 2). */
  readQuota(ctx: OrgContext, accountId: string): Promise<LiveQuotaRead>;
}

/** The SAFE-build default: the live quota read is GATE-D — THROWS the contract error rather than fabricate headroom. */
export class GateDLiveQuota implements LiveQuotaPort {
  readQuota(): Promise<LiveQuotaRead> {
    throw new HttpException(
      { error: 'live quota read is owner-gated (GATE-D) — needs real creds + the per-cloud quota API; not runnable here', code: 'gate_d_live_read' },
      HttpStatus.NOT_IMPLEMENTED,
    );
  }
}
