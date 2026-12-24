/**
 * BOX TEMPLATES — save a box's settings at delete, start again from them (REQ-BOX-TEMPLATE,
 * design/BOX-TEMPLATES-DESIGN.md §3.1). Shared by the API, the web app and the mock layer.
 *
 * Every saved setting is `{kind:'known', value}` or `{kind:'unknown', reason}`: a setting the app could not read at
 * save time is carried as UNKNOWN with the reason, never invented as a default (money/identity-honesty, DOMAIN §3).
 * Everything in this module is new; nothing here changes an existing contract.
 */

// Type-only import (erased at compile — no runtime cycle) of the canonical schedule shape, reused as-is.
import type { ScheduleInput } from './index';
import type { BoxPriorityV1, CreateAttemptStatusV1 } from './m12-create-box';

/** A setting the app read and saved. */
export interface TemplateKnownV1<T> {
  kind: 'known';
  value: T;
}

/** A setting the app could not read at save time, with the plain-words reason. */
export interface TemplateUnknownV1 {
  kind: 'unknown';
  reason: string;
}

/** Known|Unknown — the shape of EVERY saved setting. */
export type TemplateSettingV1<T> = TemplateKnownV1<T> | TemplateUnknownV1;

/** What the template remembers about the box's data disk. `kept` names the exact disk instance (ids lower-cased). */
export type TemplateDataDiskV1 =
  | { kind: 'none' }
  | { kind: 'new'; sizeGb: number; sku: string }
  | { kind: 'kept'; diskId: string; instanceId: string; sizeGb: number; sku: string };

/** What the template remembers about the box's SSH key (a reference to a saved key, never key material). */
export type TemplateSshKeyV1 =
  | { kind: 'saved'; keyId: string; fingerprint: string; scope: 'org' | 'personal' }
  | { kind: 'none' };

/** The saved settings. Every field is Known|Unknown. */
export interface BoxTemplateSettingsV1 {
  accountId: TemplateSettingV1<string>;
  region: TemplateSettingV1<string>;
  size: TemplateSettingV1<string>;
  priority: TemplateSettingV1<BoxPriorityV1>;
  maxPrice: TemplateSettingV1<number | null>;
  project: TemplateSettingV1<string | null>;
  osDiskGb: TemplateSettingV1<number>;
  publicIp: TemplateSettingV1<boolean>;
  dataDisk: TemplateSettingV1<TemplateDataDiskV1>;
  sshKey: TemplateSettingV1<TemplateSshKeyV1>;
  schedule: TemplateSettingV1<ScheduleInput | null>;
}

/** The single-use reference to a kept data disk (C4): `available → reserved → consumed`, or `gone`. */
export type BoxTemplateReferenceStateV1 = 'available' | 'reserved' | 'consumed' | 'gone';

export interface BoxTemplateReferenceV1 {
  kind: 'kept';
  state: BoxTemplateReferenceStateV1;
  /** The hold that reserves it while `state` is `reserved`. */
  holdId?: string;
  /** The box that consumed it, once `state` is `consumed`. */
  consumedBy?: string;
}

/** The saved content of one template version (immutable once written). */
export interface BoxTemplateVersionV1 {
  versionId: string;
  createdAt: string;
  createdBy: { userId: string; label: string };
  source: {
    boxId: string;
    boxName: string;
    kind: 'mock' | 'real';
    azureId: string;
    /** Non-null (non-empty) for real boxes, '' for mock boxes. */
    vmId: string;
    /** Append-only: every delete operation that removed the source box. */
    deleteOperationIds: string[];
  };
  settings: BoxTemplateSettingsV1;
  os: { image: 'ubuntu-22.04'; version: 'latest-at-create' };
}

export interface BoxTemplateV1 extends BoxTemplateVersionV1 {
  id: string;
  /** ^[a-z0-9-]{1,64}$, unique per org (compared lower-cased). */
  name: string;
  /** Single-use kept-disk reference; null when the template has no kept disk. */
  reference: BoxTemplateReferenceV1 | null;
}

/** What the person chose for the source box's data disk when saving the template. */
export type CreateBoxTemplateDataDiskChoiceV1 = 'delete' | 'keep' | 'none';

export interface CreateBoxTemplateRequestV1 {
  boxId: string;
  name: string;
  /** The journaled id of this save; replays dedupe on it. */
  requestId: string;
  dataDiskChoice: CreateBoxTemplateDataDiskChoiceV1;
  sshKey: { kind: 'saved'; keyId: string } | { kind: 'none' };
}

export interface RenameBoxTemplateRequestV1 {
  name: string;
}

/** `fromTemplate` on a create request: which template version the form was prefilled from. */
export interface CreateFromTemplateV1 {
  templateId: string;
  versionId: string;
}

/** `templateReceipt` on a delete: the template saved from this box, so the delete is bound to it. */
export interface DeleteTemplateReceiptV1 {
  templateId: string;
}

/**
 * Error codes of the template + create-attempt flows (design §3.2/§5). Attempt-state codes are 409s dispatched by
 * code; the web form keeps its create journal on all of them.
 */
export const BOX_TEMPLATE_ERROR_CODES = [
  'TEMPLATE_REFERENCE_CONSUMED',
  'DISK_REPLACED',
  'DISK_HELD',
  'CREATE_IN_PROGRESS',
  'CREATE_UNRESOLVED',
  'CREATE_LANDED_INCOMPLETE',
  'CREATE_DELETED',
  'CREATE_REAPED',
  'REQUEST_ID_REUSED',
  'TEMPLATE_NAME_TAKEN',
  'CREATE_FAILED_SAFELY',
  'TEMPLATE_VERSION_MISMATCH',
  'TEMPLATE_HAS_NO_KEPT_DISK',
] as const;
export type BoxTemplateErrorCodeV1 = (typeof BOX_TEMPLATE_ERROR_CODES)[number];

/** The kept-disk question of "Start again": what the server learned, never a guess. */
export type StartAgainKeptDiskStateV1 = 'offered' | 'gone' | 'replaced' | 'ineligible' | 'held' | 'consumed' | 'unreadable';

export interface StartAgainKeptDiskV1 {
  state: StartAgainKeptDiskStateV1;
  /** Plain words — why it is not offered. */
  reason: string | null;
  disk: { id: string; name: string; instanceId: string; sizeGiB: number | null; sku: string | null; region: string | null } | null;
  heldBy: { purpose: string; since: string } | null;
}

/** `GET mt/box-templates/:id/start-again` — the template plus the kept-disk eligibility read (`keptDisk` null: no kept disk). */
export interface StartAgainPrefillV1 {
  template: BoxTemplateV1;
  keptDisk: StartAgainKeptDiskV1 | null;
}

// ── the operator's "Mark as checked in Azure" (design §3.2; build step T8) ──────────────────────────────────────────

/** How a `reaped-unresolved` create attempt was closed: late operation evidence, a discovered box, or the audited operator action. */
export type CreateAttemptResolvedByV1 = 'operation-result' | 'discovered' | 'operator-checked' | 'technical-verified' | 'operator-attested';

/**
 * `GET mt/vms/attempts/:requestId` once the attempt is closed: the status plus WHO closed it. Declared here (additively) as a
 * subtype of `CreateAttemptStatusV1` so the original shape is untouched; `resolvedBy` is absent while the attempt is still open.
 */
export interface CreateAttemptStatusResolvedV1 extends CreateAttemptStatusV1 {
  resolvedBy?: CreateAttemptResolvedByV1;
  completionRevision?: string;
  completion?: CreateAttemptCompletionV1;
}

/** `POST mt/vms/attempts/:requestId/checked` (org-admin, body `{}`): the app stops listing the attempt; nothing in Azure changes. */
export interface MarkAttemptCheckedResultV1 {
  resolved: true;
  /** true = the attempt was already closed (by evidence or an earlier press); nothing was written this time. */
  already: boolean;
}

/** Explicit closure provenance; operator attestation is never Azure technical evidence. */
export interface CreateAttemptCompletionV1 {
  kind: 'technical-verified' | 'operator-attested';
  at: string;
  actorUserId: string;
  reason?: string;
  acceptedUnverified?: import('./m12-create-box').CreateAttemptLeftoverV1[];
}
export interface CompleteLandedAttemptResultV1 {
  completed: true;
  already: boolean;
  boxId: string;
  completion: CreateAttemptCompletionV1;
}
