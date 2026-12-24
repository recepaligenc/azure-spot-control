/**
 * BOX OPERATIONS — the journaled, resumable delete of a real box (LIFE-1, design/BOX-LIFECYCLE-PLAN.md Part 2, Part D,
 * Part R; owner-approved 2026-10-07). Shared by the API, the web app and the mock layer.
 *
 * A delete is one durable operation: the API records every Azure step before it sends it, so a lost response, a
 * restart or a refused step never loses what happened. Its result stays readable after the box row is gone.
 */

import type { DeleteTemplateReceiptV1 } from './box-templates';

/** What the owner chose for the box's data disks. Required when the box has data disks the app created. */
export type DataDiskChoiceV1 = 'delete' | 'keep';

/** Body of `DELETE /mt/vms/:id` for a real box. A mock box ignores it and answers 204 as before. */
export interface DeleteBoxInputV1 {
  dataDisks?: DataDiskChoiceV1;
  /** REQ-BOX-TEMPLATE (additive, optional): the template saved from this box; the delete is bound to it. */
  templateReceipt?: DeleteTemplateReceiptV1;
  /**
   * REQ-BOX-TEMPLATE (additive, optional): the exact data disks the dialog SHOWED when the person chose delete/keep
   * (ids lower-cased). The executor applies the choice only to these identities; any other data disk present at
   * execution is kept and reported.
   */
  dataDiskIds?: Array<{ id: string; instanceId: string }>;
}

export type BoxOperationStateV1 = 'running' | 'completed' | 'partial-failed' | 'failed' | 'unknown';

export type BoxOperationStepKindV1 = 'vm' | 'nic' | 'public-ip' | 'nsg' | 'os-disk' | 'data-disk' | 'store-row' | 'store-audit';

/**
 * delete — the app created it and it is removed; keep-by-choice — the owner chose to keep it (data disks);
 * skip-for-safety — the app cannot prove it created it, or it changed since the delete started: it is never deleted;
 * store — a bookkeeping step in the app's own database.
 */
export type BoxOperationDecisionV1 = 'delete' | 'keep-by-choice' | 'skip-for-safety' | 'store';

export type BoxOperationStepStatusV1 =
  | 'planned' | 'sending' | 'sent' | 'removed' | 'kept' | 'skipped' | 'failed' | 'unknown' | 'not-run' | 'done';

export interface BoxOperationStepV1 {
  kind: BoxOperationStepKindV1;
  name: string;
  decision: BoxOperationDecisionV1;
  status: BoxOperationStepStatusV1;
  /** Why it was kept, skipped or failed — plain words, never raw Azure text. */
  reason?: string | null;
  /** The failure category when the step failed or is unknown (e.g. 'forbidden', 'network'). */
  category?: string | null;
  /** Monthly list price while it stays, when known (kept disks, a left-behind IP); null = unknown, never 0. */
  monthlyCost?: number | null;
}

export interface BoxOperationV1 {
  id: string;
  kind: 'delete';
  boxId: string;
  boxName: string;
  state: BoxOperationStateV1;
  choices: { dataDisks: DataDiskChoiceV1 | null };
  steps: BoxOperationStepV1[];
  createdAt: string;
  updatedAt: string;
  acknowledged: boolean;
  seenAt: string | null;
  /** Automatic retry (Part R): tries so far, the next try, and why it stopped if it did. */
  autoRetry: { count: number; nextAt: string | null; stoppedReason: string | null };
  /** Which owner actions are allowed right now — the UI shows exactly these. */
  allowed: { resume: boolean; cancel: boolean; acknowledge: boolean };
  /** A one-line summary in plain words for the result card. */
  summary: string;
}

/**
 * The server's rule for "open": an operation still unresolved. Running or unknown stay open whatever the
 * acknowledgement; partly failed is open until the owner accepts the leftovers. ONE function for the repository, the
 * executor and every web view (REQ-BOXOPS-VIEW plan §2) — it lives here so they cannot drift apart.
 */
export const isOpen = (state: BoxOperationStateV1, acknowledged: boolean): boolean =>
  state === 'running' || state === 'unknown' || (state === 'partial-failed' && !acknowledged);

/**
 * The group an operation belongs to (REQ-BOXOPS-VIEW plan §2 and §8) — what THIS delete did, not whether a machine of
 * that name exists today. Every state x acknowledgement x VM-step combination falls in exactly one group:
 *  - `in-progress`: `isOpen`;
 *  - `deleted`: not open, and the VM step is `removed` (this delete removed it, or it was already gone);
 *  - `not-deleted`: not open, and the VM step is anything else, or there is none.
 */
export type BoxOperationGroupV1 = 'in-progress' | 'deleted' | 'not-deleted';

export function opGroup(op: Pick<BoxOperationV1, 'state' | 'acknowledged' | 'steps'>): BoxOperationGroupV1 {
  if (isOpen(op.state, op.acknowledged)) return 'in-progress';
  return op.steps.find((s) => s.kind === 'vm')?.status === 'removed' ? 'deleted' : 'not-deleted';
}

/**
 * A KEPT DISK (LIFE-1 Part D2): an app-created data disk left unattached in an account's resource group — usually by a
 * Delete that kept it. It bills until it is deleted — also after it is attached to a box again (it is then that box's
 * disk).
 */
export interface KeptDiskV1 {
  /** The disk's full ARM id — what attach / delete name. */
  id: string;
  name: string;
  /** Azure's per-instance id (uniqueId): a delete names it, so a same-name replacement is never deleted instead. */
  instanceId: string | null;
  accountId: string;
  accountName: string;
  sizeGiB: number | null;
  sku: string | null;
  region: string | null;
  /** Availability zones of a zonal disk; empty for a regional one. */
  zones: string[];
  /** Monthly list price while it stays; null when unknown — never 0. */
  monthlyCost: number | null;
  currency: string | null;
  /** The box a Delete kept it from, when the app recorded that. */
  fromBox: { name: string; operationId: string } | null;
  /** When that Delete kept it (ISO), when known. */
  keptSince: string | null;
  /** Azure reports this disk `Deleting` (its provisioning state) — a delete is in progress (LIFE-1 W6). */
  deleting: boolean;
  /**
   * REQ-BOX-TEMPLATE (additive, optional): another operation holds this disk right now (a template start re-attaching it,
   * an attach, a delete — design §3.2 `kept_disk_holds`). Absent or null = not held. While held, an attach or delete
   * of it is refused 409 `DISK_HELD`; the card says who holds it.
   */
  heldBy?: {
    purpose: 'create' | 'attach' | 'delete';
    since: string;
    /**
     * REQ-BOX-TEMPLATE T6 (additive, optional): the way out of this hold the card may OFFER — `release` (`POST /mt/disks/:id/holds/release`,
     * an unconfirmed attach hold past its abort window on a disk that reads unattached) or `confirm-gone` (`…/holds/confirm-gone`, a delete
     * hold whose acceptance was not recorded). Absent or null = none offered. It means "offered", NOT "will succeed": it is computed
     * from the list's own read, and the fresh read made when the person presses the button still decides (409 with the reason otherwise).
     */
    operatorAction?: 'release' | 'confirm-gone' | null;
  } | null;
}

/** `GET /mt/disks?state=kept`: the kept disks, and the accounts that could not be read (an honest partial list). */
export interface KeptDisksViewV1 {
  disks: KeptDiskV1[];
  unavailable: Array<{ accountId: string; accountName: string; reason: string }>;
}

/** Body of `DELETE /mt/disks/:id`: the disk's exact name, typed by the person (Part D3). */
export interface DeleteKeptDiskInputV1 {
  confirmName: string;
  /** The `instanceId` the person saw in the list; a different disk at that address is refused. */
  instanceId: string;
}

/** `deleted` = Azure confirmed it; `accepted` = Azure took the delete but has not confirmed it yet (check back). */
export interface DeleteKeptDiskResultV1 {
  state: 'deleted' | 'accepted';
  note: string;
}

/**
 * `GET /mt/disks/status?id=&instanceId=` (LIFE-1 W6): what Azure says about THE disk instance a person deleted —
 * identity-bound, so leaving the kept list (attached, marker lost) is never read as "deleted".
 *  - `gone`: Azure answers 404 for that id, or the id now holds a DIFFERENT instance (the deleted one no longer exists);
 *  - `deleting`: that instance is there and Azure reports it `Deleting`;
 *  - `present`: that instance is there and Azure reports no delete in progress.
 * A read that fails, or that returns the disk without an instance id, is an HTTP error — never one of these states.
 */
export interface KeptDiskStatusV1 {
  state: 'gone' | 'deleting' | 'present';
  /** The VM the disk is attached to now (ARM id), when `present` and attached; null otherwise. */
  attachedTo: string | null;
}

/**
 * REQ-BOX-TEMPLATE T6 (additive, new types only): the two org-admin ways OUT of a stuck kept-disk hold (design §3.2 (e)).
 * Body of `POST /mt/disks/:id/holds/release` and `POST /mt/disks/:id/holds/confirm-gone` (`:id` = the disk's ARM id, URL-encoded):
 * the disk INSTANCE the person looked at, so a hold on a same-name replacement is never the one acted on.
 */
export interface KeptDiskHoldActionInputV1 {
  instanceId: string;
}

/**
 * `POST /mt/disks/:id/holds/release` — the audited OPERATOR RELEASE of an `unconfirmed` attach hold (a create or a standalone
 * attach whose Azure request may have been sent but whose acceptance was never recorded). Offered only after the abort window
 * has passed since the request was sent AND a fresh read shows the disk unattached and not Deleting; otherwise 409 with the
 * reason. A delete hold is never released this way (it clears when Azure reads the disk gone — see the confirm-gone route).
 * `residual` is the consequence text shown to the person and recorded in the audit row.
 */
export interface ReleaseKeptDiskHoldResultV1 {
  released: true;
  residual: string;
}

/**
 * `POST /mt/disks/:id/holds/confirm-gone` — "I deleted it in Azure": clears a DELETE hold, accepted ONLY when a fresh read
 * shows that disk instance gone (404, or a different instance now holds the address). Otherwise 409 with the reason.
 */
export interface ConfirmKeptDiskDeleteGoneResultV1 {
  cleared: true;
}

/** Body of `POST /mt/vms/:id/disks/attach-existing` (Part D4). */
export interface AttachExistingDiskInputV1 {
  diskId: string;
}

