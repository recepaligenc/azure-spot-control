/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * The contract of the pure eviction-evidence core: what one group of evidence looks like going in, and the
 * projection that comes out. Nothing here is persisted, served or shown; slice 2 (a separate design and approval)
 * decides how evidence is captured and where projections go.
 */

export type Ownership = 'owned' | 'mismatch' | 'unknown';
export type Priority = 'spot' | 'regular' | null;
/** `absent` = the envelope carried no principal. It is NOT evidence that Azure acted (design §3.2). */
export type Caller = 'app' | 'customer' | 'absent';
export type OpVerb = 'deallocate' | 'powerOff' | 'start' | 'delete' | 'other';
export type OpStatus = 'Succeeded' | 'Failed' | 'other';
export type EvidenceKind = 'operation' | 'health' | 'worker';

export interface OperationFacts { verb: OpVerb; status: OpStatus; caller: Caller }
export interface HealthFacts { reason: string | null; reasonType: string | null; summary: string | null }
export interface WorkerFacts { transition: 'running->down' | 'down->running' }

/** One observation (design §3.1). `ingestSeq` is the arrival identity inside the group; `ingestedAt` is when. */
export interface EvidenceItem {
  evidenceKey: string;
  ingestSeq: number;
  ingestedAt: string;
  occurredAt: string;
  kind: EvidenceKind;
  ownership: Ownership;
  priority: Priority;
  operation?: OperationFacts;
  health?: HealthFacts;
  worker?: WorkerFacts;
}

export interface AllowListEntry { reason: string; confirmed: boolean }

export interface Policy {
  policyVersion: string;
  mergeGapMs: number;
  healthBeforeOperationMs: number;
  healthBeforeWorkerMs: number;
  healthAfterMs: number;
  latenessMs: number;
  allowList: AllowListEntry[];
}

export type GroupIdentity = { status: 'bound'; vmId: string } | { status: 'unresolved'; reason: string };

/** `items` is `unknown[]` on purpose: every entry is validated (§3.3), so a malformed one is rejected, never trusted. */
export interface GroupInput { groupKey: string; identity: GroupIdentity; items: unknown[] }

export type StopClass =
  | 'unresolved' | 'deallocated' | 'tool-stopped' | 'externally-stopped' | 'unexplained'
  | 'evicted' | 'evicted-provisional' | 'platform-maintenance' | 'host-failure' | 'interrupted';

export type StopNote =
  | 'identity' | 'ownership' | 'mixed-callers' | 'conflicting-reasons' | 'priority-unknown' | 'not-spot'
  | 'unrecognised-reason' | 'no-reason' | 'fallback';

/** Whole-call errors (§3.3, plus `bad-shape`: design approval note 1). The first failing step wins. */
export type DeriveErrorCode =
  | 'non-json-input' | 'bad-shape' | 'bad-asof' | 'instant-out-of-range' | 'duration-out-of-range'
  | 'bad-policy-version' | 'bad-group-key' | 'bad-identity' | 'bad-allow-list' | 'allow-list-conflict'
  | 'allow-list-overlaps-fixed-sets' | 'too-many-items' | 'duplicate-ingest-seq' | 'invalid-arrival-order';

export interface DeriveError { error: DeriveErrorCode; detail: string }

/** Why one item was rejected (§3.3 step 4). The first failing check in this order wins. */
export type RejectReason =
  | 'not-an-object' | 'unknown-field' | 'bad-evidence-key' | 'bad-ingest-seq' | 'bad-instant'
  | 'instant-out-of-range' | 'bad-kind' | 'bad-ownership' | 'bad-priority' | 'extra-subobject'
  | 'bad-operation' | 'bad-health' | 'bad-worker';

export interface StopMembers { anchors: string[]; health: string[]; attempts: string[]; recovery?: string }

/** Every field a revision records (§7). Optional fields are absent, never null. */
export interface StopSnapshot {
  episodeKey: string;
  state: 'provisional' | 'final';
  class: StopClass;
  note?: StopNote;
  priority: Priority;
  members: StopMembers;
  firstAnchorAt: string;
  lastAnchorAt: string;
  recoveredAt?: string;
  finalizationPoint?: string;
  nextTimerAt?: string;
  mergedInto?: string;
  mergedFrom: string[];
  splitFrom?: string;
  retired: boolean;
}

export interface StopRevision {
  seq: number;
  at: string;
  cause: 'arrival' | 'timer';
  byIngestSeq?: number;
  snapshot: StopSnapshot;
}

export interface ProjectedStop extends StopSnapshot { revisions: StopRevision[] }

export interface GroupProjection {
  groupKey: string;
  policyVersion: string;
  asOf: string;
  stops: ProjectedStop[];
  unassociated: string[];
  context: string[];
  notYetArrived: string[];
  conflicts: { evidenceKey: string; usedSeq: number; ignoredSeqs: number[] }[];
  rejected: { id: string; reason: RejectReason }[];
}
