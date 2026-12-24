/**
 * M9 — Idle detection & workload-aware auto-stop (shared DTO + event contract).
 *
 * Owned by NEITHER api nor web/mock (the multi-tenant contracts seam). Versioned: the broker event carries the
 * `idle.v1` envelope; HTTP DTOs evolve by ADDITIVE fields only. Design authority: design/track-b/m9-idle-autostop-DESIGN.md.
 *
 * DOMAIN invariants encoded here (do not collapse — DOMAIN §3/§4):
 *  - idle is a MEASURED FACT, never an intent tag (the worker stays read-only on intent);
 *  - spot failure modes (eviction / capacity / quota / price / sku-region) are DISTINCT from "idle" — each is a
 *    separate operator concern and gets its own skip reason, never folded into idle;
 *  - a deallocated VM is NOT free: every idle surface discloses that disk + public IP still bill (never "$0").
 */

/**
 * What the box is for — distinct idle / health / eviction semantics per type. Mirrors the kernel WorkloadType.
 *
 * The VALUES and the TYPE come from one declaration so a trust-boundary whitelist and the compiler can never
 * disagree about the set (§1.4), the same shape `PROVISION_MODES` and `BOX_PRIORITIES` already use.
 */
export const WORKLOAD_TYPES = ['interactive', 'serving', 'k8s'] as const;
export type WorkloadType = typeof WORKLOAD_TYPES[number];

/** Provenance of the freshest activity fact. `agent` = high-fidelity in-VM; `coarse` = host metrics; `none` = no data. */
export type IdleSignalSource = 'agent' | 'coarse' | 'none';

/**
 * The phase the UI renders for a VM's idle lifecycle. `skipped-spot-state` + `boot-grace` cover the findings #4/#6
 * cases where idle is intentionally NOT evaluated (a spot lifecycle / a freshly-woken box).
 */
export type IdlePhase =
  | 'active' // in use / within threshold — not a stop candidate
  | 'idle-candidate' // idle but not yet past threshold+grace
  | 'grace' // counting down to a stop (the user can "keep awake")
  | 'suppressed' // kept awake by a user action / protected job / policy
  | 'boot-grace' // freshly woken — idle timer not armed yet (anti-flap)
  | 'skipped-spot-state'; // evicted / capacity-blocked / start-failing / off — a DISTINCT operator concern, never "idle"

/**
 * Why a box is NOT a stop candidate (first-class diagnosability — the operator never guesses why auto-stop
 * "didn't fire", and an eviction / capacity-block is never confused with idle). Additive union.
 */
export type IdleSkipReason =
  // §3.0 spot/power-state guard (finding #4) — each a distinct operator concern, never "idle"
  | 'evicted-or-recovering'
  | 'capacity-blocked'
  | 'start-failing'
  | 'not-running' // off / deallocated / intent not running → nothing to stop
  // policy / facts
  | 'policy-disabled'
  | 'manual-override' // sticky manual RUN and no budget backstop
  | 'workload-not-enabled' // serving / k8s not opted in
  | 'coarse-signal-disallowed'
  | 'boot-grace' // freshly woken (finding #6)
  | 'suppressed' // a "keep awake" user action defers the stop
  | 'active-workload' // traffic / a non-stale protected-job lease / a serving box that is down-or-unknown
  | 'signal-stale' // the freshest fact is older than the freshness window → fail-open (finding #7/#8)
  | 'unknown-activity' // no activity data at all → fail-open
  | 'within-threshold'; // not idle long enough yet

/** The effective (per-VM override of org default) policy a member sees. Read shape. */
export interface VmIdlePolicyView {
  source: 'vm' | 'org-default'; // the per-VM override, or the inherited org default?
  enabled: boolean;
  idleThresholdMin: number;
  graceMin: number;
  bootGraceMin: number; // min runtime after a wake before idle-stop may fire (anti-flap, finding #6)
  signalFreshnessSec: number; // a fact older than this is treated as null/false (fail-open, finding #7/#8)
  idleOverridesSticky: boolean;
  enabledWorkloads: WorkloadType[];
  allowCoarse: boolean;
}

/** The org-default policy (GET /mt/idle/defaults). */
export interface OrgIdleDefaults extends VmIdlePolicyView {
  source: 'org-default';
}

/** Per-VM idle status + effective policy (GET /mt/idle/vms/:vmId). */
export interface VmIdleStatus {
  vmId: string;
  workload: WorkloadType;
  policy: VmIdlePolicyView;
  phase: IdlePhase;
  lastActiveAt: string | null; // ISO; null = unknown (no agent/coarse) → fail-open, never "idle"
  idleForMin: number | null; // null when lastActiveAt is null
  signalSource: IdleSignalSource;
  stopAt: string | null; // ISO; set only in 'grace' — when the worker would deallocate
  suppressedUntil: string | null; // ISO; set only in 'suppressed'
  skipReason: IdleSkipReason | null; // why NOT a stop candidate (diagnosability) — null when it IS a candidate
  idleStateVersion: number; // per-VM monotonic version — the UI's ONLY ordering key (finding #10)
  costDisclosure: string; // "compute stops; disk + public IP still bill" — never "$0" (DOMAIN §3)
}

// ---- WRITE DTOs (org-admin; mutate POLICY/FACT, never a cloud resource → SAFE) ----

/** PUT /mt/idle/vms/:vmId/policy (DELETE reverts to the org default). All fields optional (partial override). */
export interface PutVmIdlePolicy {
  enabled?: boolean;
  idleThresholdMin?: number; // validated 5..1440
  graceMin?: number; // validated 0..120
  bootGraceMin?: number; // validated 0..60
  idleOverridesSticky?: boolean;
  allowCoarse?: boolean;
}

/** PUT /mt/idle/defaults — the org default policy. */
export interface PutOrgIdleDefaults {
  enabled?: boolean;
  idleThresholdMin?: number;
  graceMin?: number;
  bootGraceMin?: number;
  idleOverridesSticky?: boolean;
  enabledWorkloads?: WorkloadType[];
  allowCoarse?: boolean;
}

/** PUT /mt/idle/vms/:vmId/workload (org-admin). Operator-set type is AUTHORITATIVE over the agent's advisory. */
export interface PutVmWorkload {
  workload: WorkloadType;
}

// ---- USER ACTION — "keep awake" (defers the stop; a FACT, not intent) — operator+ ----

export interface KeepAwakeRequest {
  minutes: number; // validated 15..1440
  idempotencyKey?: string; // optional client key → coalesce duplicate submits (finding #11)
}
export interface KeepAwakeResult {
  suppressedUntil: string; // ISO
  idleStateVersion: number;
}

// ---- AGENT / COARSE INGEST (the data-plane boundary; gateway-terminated, agent-authenticated) ----

/**
 * A protected-job LEASE the agent reports (build/test/training → never stop while it runs). `jobId` +
 * `allowlistVersion` are ADDITIVE, WHITELISTED M9.1 fields (design §2.1, codex R2-2): the server uses `jobId` to
 * meter a per-job suppression budget (a NEW real job gets a fresh sub-budget) — but because `jobId` is
 * AGENT-CHOSEN it can only SUBDIVIDE the VM-level cap, never exceed it; and a `protectedJob` whose
 * `allowlistVersion` is unknown/stale is treated NOT-protected (the allowlist is org-admin authoritative, §3.4).
 * Being whitelisted, they do NOT trip the unknown-field rejection (§5 T8/T9).
 */
export interface ProtectedJobReportV1 {
  active: boolean;
  ttlSec: number; // server-CLAMPED to PROTECTED_JOB_MAX_TTL_SEC (M9.1 §2.1.1)
  jobId?: string; // agent-chosen per-job id → a fresh per-job sub-budget; can never exceed the VM-level cap
  allowlistVersion?: number; // the org-admin allowlist version the agent matched; unknown/stale ⇒ not-protected
}

/**
 * W3 SSH-key installation observation (2026-07-19 design rev 6, ADDITIVE + ADVISORY). A DISCRIMINATED
 * union: `ok` REQUIRES the fingerprints array and means a COMPLETE scan — any byte/line/parse truncation
 * is `truncated`, any unreadable file is `permission-denied`/`unavailable`, >64 UNIQUE keys is `too-many`
 * (explicit unknowns, NEVER a silently truncated success). Fingerprints only — never key material.
 */
export type SshKeyObservationV1 =
  | { status: 'ok'; fingerprints: string[] }
  | { status: 'unavailable' | 'permission-denied' | 'too-many' | 'truncated' };

/** Max UNIQUE fingerprints an `ok` observation may carry (beyond → the agent must send `too-many`). */
export const SSH_OBSERVATION_MAX_KEYS = 64;
/** Freshness window = 2× the nominal agent report interval (nextReportSec 60) — an older observation is STALE. */
export const SSH_OBSERVATION_FRESH_MS = 2 * 60_000;

/** The metadata-only idle report the in-VM agent / coarse backstop posts. NEVER app data/files/secrets. */
export interface IdleReportV1 {
  v: 1;
  vmResourceId: string; // MUST equal the authenticated cert/token claim; the body value is cross-checked, not trusted
  spotOrgNonce: string; // MUST equal the verified claim; NEVER used to route before auth (finding #3)
  emittedAtMs: number; // agent clock — used ONLY for skew detection in a bounded window, NEVER for ordering (finding #7)
  nonce: string; // replay protection: unique per (vmId, nonce), TTL-bounded de-dupe
  workloadObserved: WorkloadType | null; // ADVISORY only — the operator-set type stays authoritative
  lastActiveAtMs: number | null; // ADVISORY fact
  trafficPresent: boolean;
  protectedJob: ProtectedJobReportV1 | null; // build/test/training → never stop; a LEASE with TTL (finding #8)
  health: 'up' | 'down' | 'unknown'; // workload-health (serving probe / k8s node state)
  agentVersion: string; // update-provenance / tamper context
  /** W3 (additive): authorized_keys fingerprints observed on the box. An INVALID value is dropped as a
   *  whole (the prior stored observation stays untouched) while the rest of the report processes. */
  sshKeyObservation?: SshKeyObservationV1 | null;
}

export interface IdleReportAck {
  accepted: boolean;
  assignedSeq: number; // SERVER-assigned monotonic per-VM sequence (the ordering anchor — finding #7/#10)
  nextReportSec: number; // backpressure hint
}

// ---- DOMAIN EVENTS (versioned, async over the broker; in-process bus until the service is split) ----

export type IdleEventType =
  | 'idle.grace-started'
  | 'idle.stopped'
  | 'idle.kept-awake'
  | 'idle.suppressed'
  | 'idle.skipped'
  | 'idle.signal-stale'
  | 'idle.policy-changed';

export interface IdleEventEnvelopeV1<T = unknown> {
  v: 1;
  type: IdleEventType;
  orgId: string; // partition key — never cross-org
  vmId: string;
  idleStateVersion: number; // per-VM monotonic version — the ONLY ordering key the UI trusts (finding #10)
  correlationId: string; // threaded from the worker tick / request that produced it (§3.7)
  occurredAt: string; // ISO — DISPLAY only, NEVER an ordering key (clocks differ)
  payload: T;
}

export interface IdleGraceStartedPayload {
  stopAt: string;
  idleForMin: number;
  signalSource: IdleSignalSource;
}
export interface IdleStoppedPayload {
  stoppedAt: string;
  costNote: string; // compute off; disk + public IP still bill (DOMAIN §3)
}
export interface IdleKeptAwakePayload {
  suppressedUntil: string;
  by: string; // actor user id
}
export interface IdleSkippedPayload {
  skipReason: IdleSkipReason;
}
export interface IdlePolicyChangedPayload {
  source: 'vm' | 'org-default';
  by: string; // actor user id
}
