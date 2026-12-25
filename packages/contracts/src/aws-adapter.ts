// Wire contract of the C# AWS adapter, slice 0 (design/AWS-CSHARP-ADAPTER-PLAN.md §3.4, §5 "Slice 0").
// Types and constants only. The sample files in packages/contracts/fixtures/aws-adapter/ are checked against these shapes
// by packages/api/src/contracts/aws-adapter.contract.spec.ts, and compared byte for byte with what the C# routes answer by
// services/aws-adapter/tests/AwsAdapter.Tests/ContractAndLogTests.cs (plan §5 A4).

/** Request header that carries the service credential the API and the adapter share. */
export const AWS_ADAPTER_CREDENTIAL_HEADER = 'x-adapter-credential';

/**
 * Why an adapter route refused to answer. `unauthenticated` = the service credential is missing or wrong (401);
 * `adapter-unconfigured` = the adapter could not load its own service credential (503);
 * `vendor-unconfigured` = no AWS vendor identity source is configured, so no identity-dependent route can run (503).
 */
export type AwsAdapterErrorCode = 'unauthenticated' | 'adapter-unconfigured' | 'vendor-unconfigured'
  // slice 1 (reads): the same codes today's aws-live-sdk.ts raises, plus the adapter's own request errors
  | 'identity-binding-invalid' | 'vendor-identity-mismatch' | 'external-id-not-enforced' | 'customer-identity-mismatch'
  | 'permission-denied' | 'provider-unavailable' | 'vm-not-found' | 'vm-out-of-scope' | 'bad-request' | 'adapter-error'
  // slice 2 (control): binding refusals (403) and the fresh-evidence refusals of today's aws-owned-instance.ts,
  // aws-control-sdk.ts and aws-schedule-sdk.ts (409), with the same codes
  | 'control-not-verified' | 'schedule-not-verified' | 'control-permission-unverified' | 'intent-permission-unverified'
  // slice 3 (cost): the binding refusal (403) of today's aws-cost-sdk.ts controlled(), with the same code
  | 'billing-trust-unverified'
  | AwsAdapterRefusalCode;

/** 409 refusals: fresh AWS evidence does not permit the action. Prepare and verify answer them; dispatch answers `not-sent` with the code as reason. */
export type AwsAdapterRefusalCode = 'instance-identity-unverified' | 'ownership-unverified' | 'controller-managed' | 'persistent-spot-required'
  | 'instance-type-unverified' | 'local-storage-unverified' | 'spot-request-unverified' | 'standalone-persistent-request-required'
  | 'manual-stop-required' | 'running-request-required' | 'stop-protection-unverified' | 'intent-tag-limit';

export interface AwsAdapterError {
  code: AwsAdapterErrorCode;
  message: string;
}

/** `degraded` = the adapter could not load its own secrets; it is then answered with HTTP 503. */
export interface AwsAdapterHealthV1 {
  status: 'ok' | 'degraded';
}

export interface AwsAdapterVendorStatusV1 {
  vendor: 'configured';
}

/** GET /v1/names: the name generations the adapter can check. Needs no vendor identity. An adapter from before this route answers 404. */
export interface AwsAdapterNamesV1 {
  namesTables: number[];
}

// ---- slice 1: reads (POST /v1/read/inventory, POST /v1/read/vm) ----

/**
 * The connection binding the API sends with each read. The API decides which binding applies (the minimal inventory
 * role, or the verified control role); the adapter only re-checks its shape and never reads the database.
 */
export interface AwsAdapterBindingV1 {
  connectionId: string;
  accountId: string;
  regions: string[];
  roleArn: string;
  externalId: string;
  vendorPrincipal: string;
}

export interface AwsAdapterInventoryRequestV1 { binding: AwsAdapterBindingV1; checkTrust: boolean }

/** Same shape as CloudInventoryV1 (cloud-connections.ts). */
export interface AwsAdapterInventoryV1 {
  resources: Array<{ id: string; name: string; location: string; state: string; spot: boolean }>;
  complete: boolean;
  errors: Array<{ scope: string; code: string }>;
  asOf: string;
}

/** `sessionPolicy`: the read-only policy the API built for a verified control binding; it can only narrow rights. */
export interface AwsAdapterVmRequestV1 { binding: AwsAdapterBindingV1; resourceId: string; sessionPolicy: string | null }

/**
 * Raw facts of one VM. The API turns them into CloudVmDetailsV1 with its shared awsVmDetails rule.
 * `localStorage`: 'present' | 'absent' | null (not observed). `powerFacts`: null unless the box is spot with an EBS root.
 */
export interface AwsAdapterVmV1 {
  region: string;
  instance: { instanceId: string; name: string | null; state: string | null; instanceType: string | null; instanceLifecycle: string | null; rootDeviceType: string | null };
  localStorage: 'present' | 'absent' | null;
  powerFacts: { spotRequestType: string; spotRequestState: string; stopProtection: string } | null;
}

// ---- slice 2: control (POST /v1/control/power/{verify,prepare,dispatch}, /v1/control/schedule/{verify,observe,prepare,dispatch}) ----

/** Plan §3.1: one send per (organisation, safety-record id, phase). */
export interface AwsAdapterDispatchIdentityV1 { orgId: string; recordId: string; phase: 'power' | 'intent' | 'cost' }

/** `binding` is the verified control (power) or schedule (intent) role; `nonce` the connection's ownership nonce. */
export interface AwsAdapterTargetRequestV1 { binding: AwsAdapterBindingV1; nonce: string; resourceId: string }

export interface AwsAdapterPowerRequestV1 extends AwsAdapterTargetRequestV1 {
  action: 'start' | 'stop';
  /** When true, prepare returns the intent tags and dispatch refuses if any of them changed (scheduled actions). */
  intentGuard: boolean;
  dispatch: AwsAdapterDispatchIdentityV1;
  /** The connection generation the API read; part of the fingerprint. */
  generation: string;
  /** Dispatch only: the token prepare returned. */
  token?: string;
}

export interface AwsAdapterIntentRequestV1 extends AwsAdapterTargetRequestV1 {
  /** Only the eight intent keys; values are at most 256 characters. */
  patch: Record<string, string>;
  dispatch: AwsAdapterDispatchIdentityV1;
  generation: string;
  token?: string;
}

/** Every tag whose key equals an intent key ignoring case (so the API's strict parser can see ambiguous aliases), sorted. */
export interface AwsAdapterTagV1 { key: string; value: string }

export interface AwsAdapterPowerPreparedV1 { token: string; preparedAt: string; alreadyDesired: boolean; state: string; intentTags: AwsAdapterTagV1[] | null }
export interface AwsAdapterIntentPreparedV1 { token: string; preparedAt: string; intentTags: AwsAdapterTagV1[] }
export interface AwsAdapterIntentObservedV1 { intentTags: AwsAdapterTagV1[]; state: string; observedAt: string }

/**
 * Plan §3: the only answers a dispatch gives, with HTTP 200 for every request body the adapter can read (a request refused
 * for its shape is `not-sent`). `duplicate-dispatch` proves nothing about the first dispatch, so the API records it as
 * outcome-unknown; any non-200 (a wrong service credential, an unreadable body) or unreadable answer is also outcome-unknown.
 */
export type AwsAdapterDispatchOutcome = 'accepted' | 'observed' | 'rejected' | 'not-sent' | 'duplicate-dispatch' | 'outcome-unknown';
export interface AwsAdapterDispatchV1 { outcome: AwsAdapterDispatchOutcome; state: string | null; reason: string | null }

// ---- slice 3: cost (POST /v1/cost/trust/verify, /v1/cost/query/{prepare,dispatch}) ----

/** `binding` is the separate billing role (spot-billing-<connection>); `nonce` the billing binding's ownership nonce. Answer: `{ verified: true }`. */
export interface AwsAdapterTrustRequestV1 { binding: AwsAdapterBindingV1; nonce: string }

/** Same shape as AwsCostWindow (aws-cost-snapshot.ts): an elapsed part of one UTC month, end exclusive, both yyyy-mm-dd. */
export interface AwsAdapterCostWindowV1 { start: string; endExclusive: string }

/** Dispatch identity phase is `cost`; `recordId` is the cost reservation's request id. */
export interface AwsAdapterCostRequestV1 {
  binding: AwsAdapterBindingV1;
  nonce: string;
  window: AwsAdapterCostWindowV1;
  dispatch: AwsAdapterDispatchIdentityV1;
  generation: string;
  /** Dispatch only: the token prepare returned. */
  token?: string;
}

/** Prepare never sends a billed query. */
export interface AwsAdapterCostPreparedV1 { token: string; preparedAt: string }

/**
 * The cost dispatch answer: same outcomes as AwsAdapterDispatchV1 (`observed` is never answered). `accepted` carries the
 * Cost Explorer response reduced to the members awsManagedCostSnapshot reads, with the SDK's PascalCase names; the API
 * applies that unchanged rule. `rejected` = AWS definitely refused cost access (reason `cost-forbidden`).
 */
export interface AwsAdapterCostDispatchV1 { outcome: AwsAdapterDispatchOutcome; reason: string | null; response: Record<string, unknown> | null }
