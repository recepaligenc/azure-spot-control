/**
 * The narrow, named per-org store seam for the Access context (§3.6) + its one new document (the drift-report cache).
 *
 * Access owns (design §2): the per-box `accessMode`/`accessModeMeta` (added to the EXISTING `o_<orgId>_vms` collection
 * — it is reachability policy in OUR DB, NOT an Azure intent tag, so the reconciler never reads it), the org
 * `defaultAccessMode`/`activatorSource` (on the EXISTING `o_<orgId>_settings`), and ONE new per-org collection
 * `o_<orgId>_access_drift` (a read-optimized projection of the last drift check; the source of truth is always a
 * fresh provider observe — design §4 "the cloud is truth").
 *
 * Reached ONLY through `AccessStore.for(orgId)` — the isolation choke point (it IS `OrgStore.for(orgId)` at runtime;
 * the seam lets this module's logic be unit-testable WITHOUT standing Mongo). The drift doc carries `orgId` (defense
 * in depth, §4.5). NO secrets / NO TLS keys / NO cross-org data live in any of these shapes.
 *
 * Raw-detail confinement (design §2, codex MAJOR #2): when the rule-container is NOT proven single-box+this-org (or
 * the status is a shared/foreign case) the persisted `findings` carry ONLY the category `kind` — the raw
 * ruleName/source detail is dropped at write time by the drift check (drift-check.ts finalize), never stored.
 */
import type {
  AccessMode,
  AccessModeMetaV1,
  ActivatorSourceV1,
  AccessDriftFindingV1,
  AccessDriftStatus,
} from '../../../../contracts/src/m10-access-modes';

// ── The new per-org drift-report cache document (design §2) ─────────────────────────────────────────────────────
export interface AccessDriftDoc {
  _id: string; // = boxAzureId
  orgId: string; // defense-in-depth stamp
  accountId: string;
  accessMode: AccessMode;
  observedAt: string; // ISO
  status: AccessDriftStatus; // the full §2 enum, end-to-end
  findings: AccessDriftFindingV1[]; // confined per design §2 (category kinds only when ownership not proven)
  intendedVersion: number;
  ownershipProven: boolean;
  correlationId: string;
}

// ── The per-box access-mode policy (mirrored onto the existing vms doc) ─────────────────────────────────────────
export interface AccessModePolicy {
  accessMode: AccessMode;
  accessModeMeta: AccessModeMetaV1;
}

// ── The org access defaults (mirrored onto the existing settings doc) ───────────────────────────────────────────
export interface AccessDefaults {
  defaultAccessMode: AccessMode;
  activatorSource: ActivatorSourceV1 | null;
  adminCidr: string | null;
}

// ── The narrow Mongo-ish surface (subset of mongodb.Collection) — keeps the seam narrow + in-memory-fake-able
//    (mirrors idle-store's IdleCollection / domains-store's DomainsCollection). ────────────────────────────────────
export type AccessFilter<T> = { [K in keyof T]?: T[K] | Record<string, unknown> } & Record<string, unknown>;
export interface AccessUpdateResult {
  matchedCount: number;
  modifiedCount?: number;
  upsertedCount?: number;
}
export interface AccessCollection<T> {
  findOne(filter: AccessFilter<T>): Promise<T | null>;
  find(filter: AccessFilter<T>): { toArray(): Promise<T[]> };
  insertOne(doc: T): Promise<unknown>;
  updateOne(filter: AccessFilter<T>, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<AccessUpdateResult>;
  deleteOne(filter: AccessFilter<T>): Promise<{ deletedCount: number }>;
}

/** One org's access collection — bound by collection NAME (the tenant boundary). Cannot reach another org. */
export interface AccessOrgRepo {
  readonly orgId: string;
  accessDrift(): AccessCollection<AccessDriftDoc>;
}

/** The choke point: the ONLY way to reach an org's access drift collection. Fail-closed without an org id. */
export interface AccessStore {
  for(orgId: string | null | undefined): AccessOrgRepo;
}

export const ACCESS_STORE = Symbol('ACCESS_STORE');
