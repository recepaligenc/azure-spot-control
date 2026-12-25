/** Application identity is separate from these organization-owned cloud authorizations. */
export type ConnectedCloud = 'aws' | 'gcp';
export interface CloudConnectionInput {
  provider: ConnectedCloud; name: string;
  accountId?: string; regions?: string[];
  projectId?: string; projectNumber?: string;
}
export interface CloudConnectionV1 {
  id: string; name: string; provider: ConnectedCloud; scopeId: string; regions: string[];
  status: 'pending' | 'connected' | 'error' | 'disconnected'; generation: number;
  createdAt: string; verifiedAt: string | null; firstInventoryAt: string | null;
  errorCode: string | null;
  capabilities: { inventory: true; power: boolean; cost: false; automation: boolean };
  awsControl?: { status: 'prepared' | 'verified' | 'revoked'; ownershipTag: { key: 'spotOrg' | 'idlezeroOrg'; value: string }; verifiedAt: string | null };
  awsBilling?: { status: 'prepared' | 'trust-verified' | 'revoked'; ownershipTag: { key: 'spotOrg' | 'idlezeroOrg'; value: string }; trustVerifiedAt: string | null; verification: 'trust-only' };
  awsSchedule?: { status: 'prepared' | 'verified' | 'revoked'; ownershipTag: { key: 'spotOrg' | 'idlezeroOrg'; value: string }; verifiedAt: string | null };
  signingKey?: { kid: string | null; status: 'available' | 'legacy-unbound' | 'unavailable'; verifiedAt: string | null };
}
export interface CloudResourceV1 {
  id: string; name: string; location: string; state: string; spot: boolean;
}
export interface CloudInventoryV1 {
  resources: CloudResourceV1[]; complete: boolean; errors: Array<{ scope: string; code: string }>; asOf: string;
}
export interface CloudSetupArtifactV1 {
  filename: string; content: string; sha256: string; instructions: string[];
}
export interface CloudReadinessV1 {
  /** `certificateExpiresAt`: when the app's own AWS client certificate ends; absent when it does not use one (PLAT-P2-026). */
  aws: { configured: boolean; reason: string | null; certificateExpiresAt?: string };
  gcp: { configured: boolean; reason: string | null };
}
export interface AwsBillingPrepareV1 { expectedGeneration: number; }
export interface AwsBillingVerifyV1 { expectedGeneration: number; setupApplied: boolean; }
export interface AwsControlPrepareV1 { expectedGeneration: number; }
export interface AwsControlVerifyV1 { expectedGeneration: number; resourceId: string; setupApplied: boolean; }
export interface AwsSchedulePrepareV1 { expectedGeneration: number; }
export interface AwsScheduleVerifyV1 { expectedGeneration: number; resourceId: string; setupApplied: boolean; }
export interface CloudPowerInputV1 {
  expectedGeneration: number; expectedPowerVersion: number; resourceId: string; action: 'start' | 'stop'; requestId: string;
  acknowledgeComputeCharges: boolean;
}
export interface CloudPowerResultV1 {
  requestId: string; connectionId: string; resourceId: string; action: 'start' | 'stop';
  status: 'preparing' | 'dispatching' | 'accepted' | 'outcome-unknown' | 'observed' | 'failed' | 'operator-closed';
  code: string | null; observedState: string | null; at: string; powerVersion: number;
  source?: 'manual' | 'schedule';
}
export interface CloudPowerPendingV1 {
  version: number; pending: CloudPowerResultV1 | null;
  intentBlocker?: { requestId: string; action: 'schedule' | 'override'; status: CloudPowerResultV1['status'] };
}
export interface CloudPowerResolveV1 { expectedGeneration: number; providerSettled: boolean; reason: string; }
export interface CloudScheduleWindowV1 { enabled: boolean; openUk: string | null; closeUk: string | null; days: number[]; tz: string; }
export interface CloudIntentInputV1 {
  resourceId: string; requestId: string; expectedGeneration: number; expectedCommandVersion: number;
  expectedRevision: string; acknowledgeComputeCharges: boolean;
}
export interface CloudScheduleInputV1 extends CloudIntentInputV1 { schedule: CloudScheduleWindowV1; }
export interface CloudOverrideInputV1 extends CloudIntentInputV1 { override: 'none' | 'run' | 'stop'; }
export interface CloudIntentResultV1 {
  requestId: string; connectionId: string; resourceId: string; action: 'schedule' | 'override';
  status: CloudPowerResultV1['status']; code: string | null; at: string; commandVersion: number; intentRevision: string | null;
}
export interface CloudScheduleViewV1 {
  connectionId: string; generation: number; resourceId: string; commandVersion: number;
  available: boolean; code: string | null; revision: string | null; schedule: CloudScheduleWindowV1 | null;
  manualOverride: 'none' | 'run' | 'stop' | null; manualOverrideUntil: string | null;
  authority: 'none' | 'approved' | 'paused'; pending: CloudIntentResultV1 | null; observedAt: string | null;
  blocker?: { requestId: string; action: 'start' | 'stop' | 'schedule' | 'override'; status: CloudPowerResultV1['status'] };
}
export interface GcpSigningKeyMetadataV1 {
  connectionId: string; generation: number; current: { kid: string; jwkThumbprint: string; verifiedAt: string | null } | null;
  available: boolean; jwksDigest: string; candidates: Array<{ kid: string; jwkThumbprint: string }>;
}
export interface GcpSigningKeyVerifyV1 { targetKid: string; expectedGeneration: number; jwksDigest: string; }

/** Fresh read-only facts. Neither Spot nor persistent storage proves safe power management. */
export interface CloudVmDetailsV1 {
  connectionId: string; generation: number; provider: ConnectedCloud;
  id: string; name: string; location: string; state: string;
  machineType: string | null;
  provisioning: 'spot' | 'regular' | 'unknown';
  rootStorage: 'persistent' | 'ephemeral' | 'unknown';
  localStorage: 'present' | 'absent' | 'unknown';
  asOf: string;
  management: { power: 'not-enabled' | 'enabled'; eligibility: 'not-assessed' };
  /** Optional fresh AWS observations; these facts never authorize a power action. */
  awsPowerFacts?: {
    spotRequestType: 'persistent' | 'one-time' | 'unknown';
    spotRequestState: 'open' | 'active' | 'disabled' | 'cancelled' | 'closed' | 'failed' | 'unknown';
    stopProtection: 'enabled' | 'disabled' | 'unknown';
  };
}

/** Persisted tagged billing slice; collection time is not provider billing freshness. */
export interface CloudCostSnapshotV1 {
  status: 'available' | 'unavailable'; code: string | null; scope: 'tagged-usage-slice'; accountId: string;
  window: { start: string; endExclusive: string }; amount: string | null; currency: string | null; collectedAt: string;
  estimated: boolean | null; providerDataThrough: null; coverage: 'unverified'; completeAccountBill: false;
}
export interface CloudCostCacheV1 {
  connectionId: string; generation: number; queryEnabled: boolean; source: 'persisted-only';
  latest: { requestId: string; generation: number; state: 'reserved' | 'dispatching' | 'finished' | 'failed' | 'outcome-unknown'; at: string; completedAt: string | null; code: string | null } | null;
  snapshot: CloudCostSnapshotV1 | null;
}
export interface CloudCostAllowanceV1 {
  budgetId: string; generation: number; maxRequests: number; consumed: number; status: 'active' | 'revoked'; expiresAt: string;
  estimatedMaximumQueryChargesUsd: string; requestPriceUsd: '0.01'; pricingScope: 'primary-billing-view';
}
