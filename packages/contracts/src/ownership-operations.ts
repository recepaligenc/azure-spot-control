/**
 * Ownership operations (design/MULTI-TENANT-DESIGN.md §13): the answers a caller sees when an adopt, repair, release or
 * re-adopt is accepted, refused or left unfinished. ALL ADDITIVE and OPTIONAL: no existing field changes meaning, and a
 * consumer that ignores them behaves exactly as before. Plain data only — never an organization id, a tag value or a
 * credential of anyone (§13.9: nothing about another organization is returned).
 */

/** What the caller asked for (§13.6.1). `op.kind` (what an adopt turned out to be) is internal and not exposed. */
export type OwnershipOperationRequestV1 = 'adopt' | 'release' | 'readopt';

/**
 * Where an unfinished operation stands, in the words the box page shows:
 *  · `running`            — an attempt is working on it now;
 *  · `unfinished`         — no attempt is running; retrying the same request resumes it, or an org-admin may abandon it;
 *  · `change-unconfirmed` — "a change to this VM's tags is not yet confirmed": a write to Azure has no answer yet.
 */
export type OwnershipOperationStateV1 = 'running' | 'unfinished' | 'change-unconfirmed';

/** The operation view on a box's safe projection (`SafeVm.ownershipOperation`, absent when no operation is unfinished). */
export interface OwnershipOperationViewV1 {
  v: 1;
  operationId: string;
  request: OwnershipOperationRequestV1;
  state: OwnershipOperationStateV1;
  /** The phase the operation stopped at (e.g. `claim-issued`, `children`, `tag-issued`) — diagnostic wording only. */
  phase: string;
  /** ISO 8601 — the earliest time D1 = SETTLE lets the app resolve an unconfirmed write; null when none is unconfirmed. */
  resolvableAt: string | null;
}

/** `POST /mt/vms/:id/release` answers with the operation it ran (additive; the body used to be empty). */
export interface ReleaseResponseV1 {
  operationId: string;
  /** `released` (tag removed and verified) · `vm-gone` · `vm-replaced` · `already-released` — each ended the operation. */
  outcome: string;
}

/**
 * The 409 body of a request that met an unfinished or running operation (§13.6.1). `code` is one of the three rows of the
 * dispatch table; `operationId` is the operation to retry, resume or abandon.
 */
export interface OwnershipConflictBodyV1 {
  statusCode: 409;
  message: string;
  code: 'ownership-op-in-progress' | 'ownership-op-other-kind' | 'ownership-write-unconfirmed' | 'ownership-account-unavailable';
  operationId: string;
  request: OwnershipOperationRequestV1;
  /** `ownership-write-unconfirmed` only: ISO 8601, the earliest time the app can settle the write (D1). */
  resolvableAt?: string | null;
}

/** `POST /mt/ownership/:azureId/abandon` and `POST /platform/ownership/:azureId/override`. */
export interface OwnershipAbandonResultV1 {
  operationId: string;
  /** What the operation was settled to, per §13.6.7's table. */
  settledTo: 'confirmed' | 'prior-shape' | 'released' | 'released-azure-not-changed';
}
export interface OwnershipOverrideResultV1 {
  operationId: string;
  /** The ledger entries marked `unknown-abandoned`. */
  abandonedWrites: number;
}

/**
 * Why a RE-ADOPT was refused by the tag-drift recovery proof (design §14.3, §14.5). One code per way a condition of the
 * proof can fail; none names another organization, a count, an account or a tag value. ADDITIVE: a consumer that ignores
 * it sees the same 409 it would see for any conflict. (The ambiguity refusal keeps its own `ownership-ambiguous` code.)
 */
export type ReadoptRefusalReasonV1 =
  | 'record-mismatch' //      the box record does not match the machine at this address in this account
  | 'name-prefix' //          the machine's name no longer matches the organization's naming rule
  | 'no-instance-id' //       the box left management before the app recorded which machine it is
  | 'instance-unreadable' //  the live machine's instance id could not be read
  | 'machine-replaced' //     a different machine now lives at this address
  | 'other-owner' //          another organization or tool owns the machine now
  | 'out-of-scope' //         outside the account's declared resource-group scope
  | 'kind-mismatch' //        the machine's kind no longer matches the record
  | 'stray-spelling' //       an ownership tag is spelled in a different letter case
  | 'shape-unsupported'; //   the tags are not in a shape the app can restore on its own

/** The 409 body of a refused re-adopt (`POST /mt/vms/:id/re-adopt`) — `message` is the sentence the admin reads. */
export interface ReadoptRefusalBodyV1 {
  statusCode: 409;
  message: string;
  code: 'readopt-refused';
  reason: ReadoptRefusalReasonV1;
}

/** Finished named adopt/readopt replay. No tenant identities or provider data. */
export interface OwnershipReceiptV1 {
  operationId: string;
  request: OwnershipOperationRequestV1;
  outcome: string;
  /** Stable safe explanation; raw provider errors remain private. */
  reason?: 'failed-before-write';
}
