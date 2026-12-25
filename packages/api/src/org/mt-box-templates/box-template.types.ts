import type { Document } from 'mongodb';
import type {
  BoxTemplateV1, CreateAttemptLeftoverV1, CreateAttemptStateV1, ScheduleInput,
} from '@idlezero/contracts';

/**
 * REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.2, §5) — the documents the template module keeps per org, and the
 * create-attempt journal's shapes. Everything here lives in the caller's own `o_<orgId>_*` collections.
 */

/** The stored template: the contract shape plus the keys the repository needs (`_id` = `id`). */
export interface BoxTemplateDoc extends Document, BoxTemplateV1 {
  _id: string;
  orgId: string;
  /** `name` lower-cased — the unique key (names compare case-insensitively). */
  nameLower: string;
  /** The journaled id of the save; a replay of the same id dedupes on it. */
  requestId: string;
  /** Hash of the normalized save payload: same id + same payload → the same template; different payload → 409. */
  payloadHash: string;
}

export type HoldPurpose = 'create' | 'attach' | 'delete';

/** One recorded Azure operation of a fenced write (the URL/id the SDK returns on acceptance). */
export interface RecordedOperation {
  url: string;
  recordedAt: Date;
}

/**
 * A kept-disk HOLD (design §3.2 "Kept-disk reservation"). A hold exists only while it is held: releasing it deletes the
 * document, so the unique `{diskIdLower, instanceId}` index IS the "one holder" rule. A `do-not-reuse` marker (a delete
 * whose acceptance was not recorded) stays until Azure reads the disk gone.
 */
export interface KeptDiskHoldDoc extends Document {
  _id: string;
  orgId: string;
  diskIdLower: string;
  instanceId: string;
  accountId: string;
  holder: string;
  purpose: HoldPurpose;
  /** The VM the disk is being attached to (create / attach); null for a delete. */
  targetVm: string | null;
  /** The template version whose single-use reference this hold reserves (create-from-template only). */
  templateRef: { templateId: string; versionId: string } | null;
  since: Date;
  expiresAt: Date;
  /** Bumped by whoever takes ownership of the hold (the sweeper); a writer re-reads it before every Azure write. */
  generation: number;
  /** Set durably BEFORE the Azure call; null = nothing was sent. */
  submittedAt: Date | null;
  /** 'unsent' = our fence refused the request before the transport; 'possibly-sent' = anything else (R8-02). */
  lastRequest: 'unsent' | 'possibly-sent' | null;
  operations: RecordedOperation[];
  /** A delete whose acceptance was not recorded: the disk is never offered for reuse until it reads gone (R8-01). */
  doNotReuse: boolean;
}

/** The resources a create can make; the key is stable and deterministic per request. */
export type CreateResourceKind = 'vm' | 'nic' | 'public-ip' | 'nsg' | 'os-disk' | 'data-disk';

export type RequestedDataDisk =
  | { kind: 'none' }
  | { kind: 'new'; sizeGb: number; sku: string }
  | { kind: 'kept'; diskId: string; instanceId: string };

/** The normalized EXPECTED-OUTCOME MANIFEST of a create request, written with the reservation (F1-02). */
export interface RequestedManifest {
  publicIp: boolean;
  dataDisk: RequestedDataDisk;
  osDiskGb: number;
  schedule: ScheduleInput | null;
  size: string;
  region: string;
}

/** A resource the provisioner is ABOUT to create — written durably before the Azure write (R4-05). */
export interface IntendedResource {
  key: CreateResourceKind;
  name: string;
  /** The deterministic ARM id, when it is known before the write. */
  id: string | null;
  at: string;
}

/** A resource read back after its write. */
export interface VerifiedResource {
  key: CreateResourceKind;
  instanceId: string | null;
  at: string;
}

/** The Azure operation behind one write, recorded right after Azure accepted it and before awaiting completion. */
export interface OperationRecord {
  operationId?: string;
  receipt?: import('../../azure/azure-create-operation').CreateOperationReceipt;
  resourceId?: string;
  binding?: { orgId: string; attemptId: string; requestId: string; accountId: string; payloadHash: string };
  key: CreateResourceKind;
  purpose: 'create' | 'delete';
  url: string;
  acceptedAt: string;
}

export interface CreateProgress {
  binding?: OperationRecord['binding'];
  requested: RequestedManifest;
  intended: IntendedResource[];
  verified: VerifiedResource[];
  operations: OperationRecord[];
}

export type TombstoneState = 'deleted' | 'failed-safely' | 'reaped-unresolved';

/** A late fact appended to a `reaped-unresolved` record. */
export interface TombstoneAppend {
  at: Date;
  kind: 'operation-result' | 'discovered' | 'operator-checked';
  detail: string;
}

/**
 * Remembers a create attempt whose pending row is gone (design §3.2): tombstones never expire. `reaped-unresolved` is the
 * durable, appendable record of a reaped attempt that could not be proven either way (R6-03).
 */
export interface CreateTombstoneDoc extends Document {
  _id: string;
  orgId: string;
  requestId: string;
  state: TombstoneState;
  payloadHash: string | null;
  accountId: string | null;
  boxName: string | null;
  boxId: string | null;
  /** `failed-safely` only: the structured error the first submit got, replayed to a second submit. */
  error: { status: number; body: Record<string, unknown> } | null;
  fromTemplate: { templateId: string; versionId: string } | null;
  /** `reaped-unresolved` only: everything the reaper knew. */
  createProgress: CreateProgress | null;
  /** `reaped-unresolved` only: closed by evidence or the audited operator action; absent/false = still listed. */
  resolved: boolean;
  appends: TombstoneAppend[];
  createdAt: Date;
}

/** What the replay/status machinery reads of a create attempt's VM row (the pending row is the attempt record). */
export interface AttemptRowView {
  _id: string;
  azureId: string;
  accountId: string;
  name: string;
  powerState: string;
  createRequestId: string;
  payloadHash: string | null;
  createState: 'compensation-unresolved' | 'landed-incomplete' | null;
  createLeftovers: CreateAttemptLeftoverV1[];
  createProgress: CreateProgress | null;
  completionRevision?: string;
  completion?: import('@idlezero/contracts').CreateAttemptCompletionV1;
  fromTemplate: { templateId: string; versionId: string } | null;
}

export type { CreateAttemptStateV1 };
