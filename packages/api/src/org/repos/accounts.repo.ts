import type { ExpressProviderResultV1 } from '../../../../contracts/src/m7-express-connect';
import { mergeProviderResult } from '../../../../contracts/src/express-provider-readiness';
import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import type { ToggleableCapabilityKey } from '@idlezero/contracts';
import { CAP_EVIDENCE_MAX_AGE_MS_DEFAULT, type CapabilityEvidenceMapV1, type CapabilityProofV1 } from '../../../../contracts/src/capability-intent';
import { requiredCapability } from '../../../../contracts/src/azure-permission-model';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from './org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import { PENDING_CREATE_STATES } from '../mt-reconcile/pending-create-reap';
import { newTombstoneDoc } from '../mt-box-templates/tombstone-doc';
import { ownershipCodeFrom, type UsableNames } from '../../azure/ownership-names';

/**
 * Per-org accounts repository — the MongoDB replacement for the Prisma `Account` store, scoped to ONE org's
 * `o_<orgId>_accounts` collection via OrgStore (physical isolation: a query can only ever name the caller's
 * org's collection). This is the per-service re-platform pattern (accounts first, then vms/cost/budget/audit).
 * The credential ciphertext (spSecretEnc/spCertEnc) is stored as-is — encrypted upstream, never decrypted here.
 */
/** A short-lived server-clock claim; owner is opaque and never part of an account's public projection. */
/** The few fields of a journaled create row the removal's tombstone needs (REQ-BOX-TEMPLATE). */
interface JournaledRow extends Document {
  _id: string; name?: string; accountId?: string; createRequestId: string; payloadHash?: string;
  fromTemplate?: { templateId: string; versionId: string };
}

export interface AccessWatchLease { owner: string; expiresAt: Date; generation: number | null; scopeRg: string | null }
export const ACCESS_WATCH_LEASE_MS = 10 * 60_000;

export interface ExpressCreateAccountCheck {
  name: string;
  scope?: { clientId: string; tenantId: string; subscriptionId: string; resourceGroup?: string };
}

function accessWatchFence(lease: AccessWatchLease): Record<string, unknown> {
  return { 'accessWatchLease.owner': lease.owner, credentialGeneration: lease.generation, scopeRg: lease.scopeRg,
    $expr: { $gt: ['$accessWatchLease.expiresAt', '$$NOW'] } };
}

export interface AccountDoc extends Document {
  _id: string;
  orgId: string; // defense-in-depth stamp; the collection name is the real boundary
  name: string;
  subscriptionId: string;
  azureTenantId: string;
  source: 'wif' | 'sp-cert' | 'sp-secret' | 'express-app';
  /** Private transactional write fence against health recovery during an ownership override. */
  ownershipOverrideCheckedAt?: Date;
  /** Measurement binding only: never a credential or authorization grant. */
  expressMetricBinding?: { metricVersion: 1; attemptId: string; credentialGeneration: number; scope: string; firstInventoryAt?: Date };
  inventoryMetricFence?: number;
  expressCredential?: { v: 1; clientId: string; principalId: string; credentialRef: string };
  /**
   * Bumped by every create reservation, inside its transaction, and never read. Its only job is to be a WRITE to
   * this document: that is what makes a reservation conflict with the account's removal, so the two cannot both
   * believe they ran alone (see `removeWithBoxRecords`). Deliberately absent from `SafeMtAccount`.
   */
  createLockSeq?: number;
  /**
   * The account's cloud — one of the DEFERRED v2 fields `account-registration.port.ts` lists, declared here as
   * optional so the code that must read it can be written and TESTED before the migration lands (2026-08-31).
   *
   * Absent on every v1 doc, which is Azure by construction: it carries `azureTenantId` and Azure credential
   * sources and nothing else. `deriveEventSourceProvider` reads it, so the day the migration starts writing it,
   * derivation switches over on its own — no constant to remember, no comment to act on.
   *
   * WRITER OBLIGATION, because optionality cannot express it: any writer creating a NON-Azure account MUST set
   * this. Absence means Azure only while the document also carries an Azure tenant; a document with neither is
   * treated as malformed rather than guessed at, so a half-finished migration fails loudly instead of quietly
   * re-labelling somebody's AWS account as Azure.
   */
  provider?: 'azure' | 'aws' | 'gcp';
  /**
   * WHICH onboarding route created this account — and therefore what the platform was actually granted.
   *
   * `source` cannot answer this: the express route and the older federated route both store `'wif'`, because both
   * are secret-less. But they are granted very different things. The federated route asks a customer administrator
   * to attach a role of their own choosing, which may include running code inside a machine. The express route
   * authors its own role definition (`express-role-definition.ts`), and that role deliberately contains no such
   * action — owner decision `RUNCOMMAND=HAYIR`, 2026-09-10.
   *
   * ABSENT means "not express", and that is correct by construction rather than by assumption: this field is
   * written at creation, and the express route has created no account without it. A guessed default in either
   * direction would be a lie — `express` would refuse a working capability on every existing account, and reading
   * absence as "full permissions" on a future route we have not written yet is exactly the fail-open shape a
   * capability gate exists to prevent, which is why consumers ask for `'express'` explicitly rather than treating
   * this as a general permissions oracle.
   */
  connectRoute?: 'express';
  /**
   * GRANT-1 W4 — WHICH managed grant an express account holds: the permission manifest version and preview digest
   * the last successful grant installed, bound to the principal, scope and credential generation it was read back
   * under. Written in the completion transaction. ABSENT on an express account = manifest v1 (before GRANT-1).
   * A DECLARATION, not proof of current access: live evidence (a fresh denial, an action-level proof) outranks it.
   */
  expressManifest?: { version: number; digest: string; installedAt: Date; principalId: string; scope: string; credentialGeneration: number };
  /** GRANT-1 W3 — per provider namespace, the merged registration result (`express-provider-registration.ts`). */
  providerReadiness?: Record<string, ExpressProviderResultV1>;
  /** R18A2-B1: bumped by every readiness merge, so concurrent re-checks never overwrite each other's newer evidence. */
  providerReadinessRev?: number;
  spClientId?: string;
  spSecretEnc?: string;
  spCertEnc?: string;
  wifConfig?: Record<string, unknown>;
  secretExpiresAt?: Date | null;
  isDefault: boolean;
  spOrgNonce: string; // stamped into the owner tag of the account's name generation (design §5, P0)
  createdAt: Date;
  // Credential-health markers written by `recheck` (the legacy `Account.lastTokenOkAt`/`lastError` twin). Absent
  // until the account has been probed at least once (→ health status `unchecked`). `lastError` is ALWAYS the
  // sanitized reason (safeAzureMessage / the seam's secret-free `checkSession` reason), never raw SDK/MSAL text (§5.3).
  lastTokenOkAt?: Date | null;
  lastError?: string | null;
  /**
   * WHAT KIND of sign-in failure `lastError` is (2026-09-22). `auth_failed` = Azure refused the credential; `transient` =
   * we could not tell (network, throttle, an unconfigured seam, an empty token). The access watch reports only the
   * first as "no longer permitted"; before this it read ANY stored error as a refusal, so one timeout reached the
   * customer as lost access. Absent on documents written before it existed — read as inconclusive.
   */
  lastErrorCategory?: 'auth_failed' | 'transient' | null;
  // The wizard Step-5 scope choice (wizard-v2 Round-3, GATE-B 2026-07-04): the resource group the operator granted
  // the role on. Absent/null = subscription-wide grant. Drives the SCOPED VM list (list(rg) vs listAll) in the
  // verify probe AND the reconcile worker — an RG-scoped grant may not authorize a subscription-wide listAll.
  scopeRg?: string | null;
  // M14 observe-for-cost (owner GATE-A 2026-07-10): may this account's VMs be OBSERVED (read-only cost tracking)?
  // 'exclusive' = a dedicated subscription/RG this org owns alone (safe to attribute without the spotOrg nonce);
  // undefined/'shared' = REFUSE observation (untagged resources can't be safely attributed on a shared sub, codex B1).
  observationScope?: 'exclusive' | 'shared';
  // The instant observationScope was last CHANGED (owner-set). When exclusivity is lost, cost attribution for an
  // observed row is finalized at THIS timestamp — never at cost-read time — so a crashed/partial scope-revocation
  // finalize can never let cost accrue past the moment the account stopped being exclusive (codex C2 round-5).
  observationScopeChangedAt?: Date | null;
  // Role-usable markers (verify check 2 — "signs in but 403" is DISTINCT from a token failure; the incident fix).
  // Written by recheck's inventory probe; `lastRoleError` is always the sanitized category (§5.3). `lastRoleBoxCount`
  // is the managed-box count of the last SUCCESSFUL probe — surfaced, never judged (OK + 0 boxes is NOT an error).
  lastRoleOkAt?: Date | null;
  lastRoleError?: string | null;
  lastRoleBoxCount?: number | null;
  // Monotonic auth-identity GENERATION (rotation-race guard): bumped by update() on ANY auth-material
  // change (secret/cert/tenant/subscription/client — incl. Vault-path same-client rotations the ciphertext
  // can't distinguish). recheck's setHealth precondition filters on it: a probe of generation N can never
  // stamp marks onto generation N+1.
  credentialGeneration?: number;
  /** Bounded fixed keys (probe/auth/operation); never a bearer or a claim inferred from a role name. */
  capabilityEvidence?: CapabilityEvidenceMapV1;
  // Cost-access markers (verify check 3 — billed-cost read is OPTIONAL: its absence degrades cost to a
  // disclosed reason, never breaks VMs). Written by recheck's cost probe; error = sanitized category (§5.3).
  lastCostOkAt?: Date | null;
  lastCostError?: string | null;
  // STRUCTURED failure category — the UI gates its grant-role hint on this, never on the reason's
  // wording (re-audit F1: a catch-path 403's safe message lacks the word "forbidden").
  lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  /** Earliest allowed cost retry; waiting is not authorization evidence. */
  lastCostRetryAt?: Date | null;
  /** Cost-unavailable acknowledgment (unauthorized only; design PERMISSIONS-AT-CONNECT §4). Cleared
   *  automatically whenever the cost category CHANGES — a stale ack may never suppress a NEW problem. */
  costAcknowledgedAt?: Date | null;
  /** Operator-declared (not live-provable) grants — design D5R/D6R. */
  declaredNetworkContributorAt?: Date | null;
  declaredMonitoringReaderAt?: Date | null;
  // Capability management (design/CAPABILITY-MANAGEMENT-DESIGN.md). `capabilityIntent` = the org-admin's
  // per-capability on/off desire; `effective = intent ∧ grant-evidence` (derived in capability-status.ts, never
  // stored). The write-grant markers below are the ones a read probe cannot supply: `provenAt` (a real successful
  // mutation proved the write), `deniedAt` (a confirmed forbidden — fail-closed), `retryGrant` (a one-shot recovery
  // token). `lastRoleErrorCategory` mirrors `lastCostErrorCategory` so a role revoke-vs-transient is structured.
  // All of `deniedAt`/`provenAt`/`retryGrant`/the declared markers are CLEARED on a credential/scope change (the
  // reset in mt-accounts.service) — stale write-grant evidence must never survive a rotation (design §5.2).
  capabilityIntent?: Partial<Record<ToggleableCapabilityKey, boolean>>;
  lastRoleErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  provenAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  deniedAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  // checkAccess (authorization introspection) write-verification markers (capability-mgmt §15R). `writeCheckAt` =
  // checkAccess confirmed the bundle's write actions (a NON-mutating proof → granted); `writeCheckDenied` =
  // checkAccess NotAllowed (→ denied). MUTUALLY EXCLUSIVE per bundle; cleared with the others on a cred/scope change.
  writeCheckAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  writeCheckDenied?: Partial<Record<ToggleableCapabilityKey, Date>>;
  /**
   * The access watch's record (owner decision D2 = SELF, 2026-09-19): the last DEFINITIVE reading of each access
   * dimension, when it was taken, and the credential generation it belongs to. A different generation is a different
   * identity, so its record starts over instead of reporting the rotation as a loss. See `access-watch.ts`.
   */
  // `scopeRg` is the resource group the reading was taken against: a reading of another scope is not the same access.
  accessWatchLease?: AccessWatchLease | null;
  accessWatch?: { state: Partial<Record<string, 'ok' | 'refused'>>; at: Date; generation: number | null; scopeRg?: string | null } | null;
  retryGrant?: Partial<Record<ToggleableCapabilityKey, { nonce: string; at: Date }>>;
  // Monitoring-access markers (verify check 4, A5 GAP-CONN 2026-07-19 — a bounded subscription-scope
  // Activity-Log read; works with zero VMs). OPTIONAL access like cost: absence degrades honestly, never
  // breaks VMs. error = sanitized category message (§5.3); category = structured, never wording-sniffed.
  lastMonitoringOkAt?: Date | null;
  lastMonitoringError?: string | null;
  lastMonitoringErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
}

/**
 * True when a write hit the tenant `accounts` unique `name_1` index (org-store `provision`): the organisation already
 * has an account of that name. Only THAT index means a name conflict — any other duplicate key (the `isDefault` partial
 * index, an `_id` collision) is not one and stays an unexpected error. Shared by every account insert/rename: the
 * Manage/create routes answer it with a 409, the Express completion records it as `name-taken` on the attempt.
 */
export function isDuplicateAccountName(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string } | null;
  if (e?.code !== 11000) return false;
  return e.keyPattern ? Object.keys(e.keyPattern).join(',') === 'name' : /index: name_1 /.test(e.message ?? '');
}

// Exported so the SERVICE can pre-generate the id and write the credential to Vault BEFORE the Mongo insert
// (create's rollback-orphan hardening — an invisible-inert orphan secret beats a visible-broken account row).
export function newAccountId(): string {
  return 'a' + randomBytes(12).toString('hex');
}

@Injectable()
export class MongoAccountsRepo extends OrgScopedRepo<AccountDoc> {
  // explicit constructor so NestJS DI sees the OrgStore param (a subclass without one loses the metadata)
  constructor(orgStore: OrgStore) {
    super(orgStore);
  }
  protected readonly collectionName: TenantCollection = 'accounts';

  /** Serialize authorized event capture with account removal/rebinding/nonce or principal changes. */
  async fenceStopCapture(ctx: OrgContext, observed: AccountDoc, session: ClientSession): Promise<boolean> {
    const result = await this.coll(ctx).updateOne({ _id: observed._id, orgId: ctx.orgId,
      subscriptionId: observed.subscriptionId, spOrgNonce: observed.spOrgNonce, spClientId: observed.spClientId ?? null,
      credentialGeneration: observed.credentialGeneration ?? null } as never,
    { $inc: { stopCaptureFence: 1 } } as never, { session });
    return result.matchedCount === 1;
  }

  /**
   * GRANT-1 W3: merge provider readings (read by the app's OWN identity on the account re-check) into the STORED
   * readiness. Guarded by the credential generation the read was made under — a re-authorization that completed
   * meanwhile bumped it, so a stale merge never touches the newer grant's results — and, within one generation, by a
   * revision (review R18A2-B1): two re-checks running at once each merge against what is stored NOW, retrying when the
   * other wrote first, so neither erases the other's newer evidence. Combining is order-independent
   * (express-provider-readiness.ts), so the result does not depend on which finishes first. Returns the stored
   * readiness after the merge, or null when the generation no longer matches.
   */
  async mergeProviderReadiness(ctx: OrgContext, id: string, generation: number | null, readings: readonly ExpressProviderResultV1[]):
    Promise<Record<string, ExpressProviderResultV1> | null> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const stored = await this.readProviderReadiness(ctx, id, generation);
      if (!stored) return null;
      const next: Record<string, ExpressProviderResultV1> = { ...stored.readiness };
      for (const r of readings) next[r.namespace] = mergeProviderResult(stored.readiness[r.namespace], r);
      const res = await this.coll(ctx).updateOne({ _id: id, orgId: ctx.orgId, credentialGeneration: generation,
        providerReadinessRev: stored.rev === 0 ? { $in: [0, null] } : stored.rev } as never,
      { $set: { providerReadiness: next }, $inc: { providerReadinessRev: 1 } } as never);
      if (res.matchedCount === 1) return next;
    }
    throw new Error('provider readiness kept changing during the merge; nothing was lost, try the re-check again');
  }

  /** The stored readiness and its revision, for one generation; null when that generation is gone. (A seam for tests.) */
  protected async readProviderReadiness(ctx: OrgContext, id: string, generation: number | null):
    Promise<{ readiness: Record<string, ExpressProviderResultV1>; rev: number } | null> {
    const doc = await this.coll(ctx).findOne({ _id: id, orgId: ctx.orgId, credentialGeneration: generation } as never,
      { projection: { providerReadiness: 1, providerReadinessRev: 1 } }) as { providerReadiness?: Record<string, ExpressProviderResultV1>; providerReadinessRev?: number } | null;
    return doc ? { readiness: doc.providerReadiness ?? {}, rev: doc.providerReadinessRev ?? 0 } : null;
  }

  /** GRANT-1 W3: the stored provider results, so a fresh grant honours an unexpired `retryNotBefore`. */
  async expressProviderReadiness(ctx: OrgContext, id: string): Promise<Record<string, ExpressProviderResultV1>> {
    const doc = await this.coll(ctx).findOne({ _id: id, orgId: ctx.orgId } as never, { projection: { providerReadiness: 1 } });
    return (doc as { providerReadiness?: Record<string, ExpressProviderResultV1> } | null)?.providerReadiness ?? {};
  }

  /** Preflight only: completed accounts, not a reservation across simultaneous new attempts. */
  async findExpressCreateConflict(ctx: OrgContext, target: ExpressCreateAccountCheck): Promise<{ kind: 'name' | 'scope'; accountId: string } | null> {
    const options = { projection: { _id: 1, orgId: 1 }, timeoutMS: 2000 };
    const conflict = (row: AccountDoc | null, kind: 'name' | 'scope') => {
      if (!row) return null;
      if (row.orgId !== ctx.orgId) throw new Error('org-isolation invariant violated in Express account preflight');
      return { kind, accountId: row._id };
    };
    // Account names use the existing binary unique-index semantics. Azure identifiers are case-insensitive.
    const name = await this.coll(ctx).findOne({ name: target.name }, options);
    if (name) return conflict(name, 'name');
    if (!target.scope) return null;
    const accountId = await this.findExpressForScope(ctx, target.scope);
    return accountId ? { kind: 'scope', accountId } : null;
  }

  /**
   * The ONE rule for "an Express connection is already saved for this Azure scope" outside the completion transaction:
   * the create preflight above and "Finish setup" (GRANT-1 round 5) both use it, so resume reports a target as already
   * connected exactly when the resumed grant's preflight would refuse it.
   */
  async findExpressForScope(ctx: OrgContext, scope: NonNullable<ExpressCreateAccountCheck['scope']>): Promise<string | null> {
    const exactAzureId = (value: string) => new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const row = await this.coll(ctx).findOne({ source: 'express-app', 'expressCredential.v': 1,
      'expressCredential.clientId': exactAzureId(scope.clientId), azureTenantId: exactAzureId(scope.tenantId),
      subscriptionId: exactAzureId(scope.subscriptionId), scopeRg: scope.resourceGroup ? exactAzureId(scope.resourceGroup) : null,
    }, { projection: { _id: 1, orgId: 1 }, timeoutMS: 2000 });
    if (!row) return null;
    if (row.orgId !== ctx.orgId) throw new Error('org-isolation invariant violated in Express account preflight');
    return row._id;
  }

  /** Routing metadata only. A truncated or slow inventory cannot prove there is only one directory. */
  async azureDirectoryMetadata(orgId: string): Promise<Array<{ azureTenantId?: unknown; provider?: unknown }> | null> {
    const rows = await this.orgStore.for(orgId).collection<AccountDoc>('accounts').find({}, {
      projection: { _id: 0, orgId: 1, azureTenantId: 1, provider: 1 }, timeoutMS: 2000,
    }).limit(1001).toArray();
    if (rows.some(row => row.orgId !== orgId)) throw new Error('org-isolation invariant violated in Azure directory metadata');
    if (rows.length > 1000) return null;
    return rows.map(row => ({ azureTenantId: row.azureTenantId, provider: row.provider }));
  }

  // `_id` may be pre-supplied by the caller (the service pre-generates it to write Vault BEFORE this insert — the
  // rollback-orphan hardening). Omitted → generated here. `_id` is applied AFTER the spread so a stray `_id: undefined`
  // in `data` can never clobber it.
  /**
   * Remove an account AND the box records that exist only because of it — in the caller's transaction, so the two
   * land together or not at all (2026-09-19).
   *
   * WHY THE CASCADE. `remove` used to delete the account row alone. Its boxes' mirror rows stayed behind, and two
   * things then went wrong, both measured rather than supposed: the reconcile loop visits boxes ACCOUNT BY ACCOUNT
   * (`listByAccount`), so those rows were never updated or quarantined again and sat in the box list frozen at their
   * last state; and the plan's server cap counts EVERY row in `vms` (`EntitlementService.countServers`), so a
   * customer who removed an account with five boxes could be refused a new box for a limit they were no longer
   * using. The rows are projections of Azure reached THROUGH this account — once it is gone nothing can refresh or
   * operate them, which is what makes them its data rather than independent records.
   *
   * WHAT IS NOT TOUCHED. Azure: the VMs themselves are not deleted, stopped or modified — this is our record only,
   * and the screen says so before the customer confirms. Cost history: spend that happened stays recorded, because
   * it is a fact about the past rather than a projection of something now unmanaged. The cross-org `vm_claims`
   * registry: a claim mirrors the `managedBy`/`spotOrg` tags still on the VM in Azure, and this removal cannot and
   * does not change those tags — so the claim stays true and stays, and another org still cannot adopt a VM that
   * Azure says is ours. Per-box idle policy is left in place: this removal stops MANAGING the boxes, it does not
   * delete them (a real box delete — LIFE-1 — also removes the box's idle records, but only after Azure confirmed the
   * VM gone, which is not what happens here). The boxes' wake addresses (domain mappings) are NOT left in place
   * (UI-F-013, owner decision HESAP-ADRES=BIRAK): this method returns the removed rows' `azureId`s, read in the same
   * transaction before the rows go, and `MtAccountsService.remove` releases each one's mappings through
   * `BOX_ADDRESS_PORT` once the transaction has committed — the same release a box delete (UI-F-011) and an
   * ownership release (UI-F-012) make.
   *
   * AN UNFINISHED BOX DELETE refuses the removal (LIFE-1 plan Part 2 A4): its record is the only way to resume, cancel
   * or acknowledge it, and that needs this account. The count is read INSIDE the transaction; a delete accepted at the
   * same instant writes the same box row (its fence) that this removal deletes, so the two conflict and one retries.
   *
   * THE IN-FLIGHT REFUSAL, and why it is safe against a create starting at the same instant. A create whose saga is
   * still running would land a real, billing VM whose reservation this delete had just removed, with no account
   * left through which anything could ever find it again. So a reservation still `creating` or `create-timeout`
   * refuses the removal. The check cannot be raced: `EntitlementService.reserveServerSlot` writes this same account
   * document inside ITS transaction, and the delete below writes it too, so the two conflict and one retries —
   * either the reservation committed first and is counted here, or the account is already gone when the
   * reservation looks and the create is refused.
   *
   * REQ-BOX-TEMPLATE (design §3.2 F1-04, build decision 4): the same in-flight refusal EXTENDS to the create-attempt journal.
   * Recovery of an attempt needs this account's credential to read Azure, so the removal is refused while the account has
   * (a) a pending reservation (as before) OR a row the journal keeps `compensation-unresolved` / `landed-incomplete`,
   * (b) an unresolved `reaped-unresolved` record, or (c) a kept-disk hold. They all answer `create-in-flight`; `classes`
   * says which (the caller's message may list them). And a removal that goes ahead leaves a `deleted` tombstone for every
   * removed box row that carried a `createRequestId`, so a replay of that id says why the row is gone instead of starting
   * a second machine.
   *
   * @returns the number of box records removed with their `azureId`s (UI-F-013), or 'not-found' / 'create-in-flight'. Throwing is the caller's job,
   *          because the caller owns the transaction and must abort it on a refusal.
   */
  async removeWithBoxRecords(
    ctx: OrgContext, id: string, session: ClientSession,
  ): Promise<{ kind: 'removed'; boxRecords: number; boxAzureIds: string[] } | { kind: 'not-found' }
    | { kind: 'create-in-flight'; count: number; classes: { pendingCreates: number; unresolvedAttempts: number; unresolvedRecords: number; holds: number } }
    | { kind: 'delete-in-flight'; count: number }> {
    const tenant = this.orgStore.for(ctx.orgId);
    const deleted = await tenant.collection('accounts').deleteOne({ _id: id } as never, { session });
    if (deleted.deletedCount !== 1) return { kind: 'not-found' };
    const pendingCreates = await tenant.collection('vms')
      .countDocuments({ accountId: id, powerState: { $in: [...PENDING_CREATE_STATES] } } as never, { session });
    const unresolvedAttempts = await tenant.collection('vms')
      .countDocuments({ accountId: id, createState: { $in: ['compensation-unresolved', 'landed-incomplete'] } } as never, { session });
    const unresolvedRecords = await tenant.collection('create_tombstones')
      .countDocuments({ accountId: id, state: 'reaped-unresolved', resolved: { $ne: true } } as never, { session });
    const holds = await tenant.collection('kept_disk_holds').countDocuments({ accountId: id } as never, { session });
    const inFlight = pendingCreates + unresolvedAttempts + unresolvedRecords + holds;
    if (inFlight > 0) return { kind: 'create-in-flight', count: inFlight, classes: { pendingCreates, unresolvedAttempts, unresolvedRecords, holds } };
    const deletes = await tenant.collection('vm_operations').countDocuments({ accountId: id, open: true } as never, { session });
    if (deletes > 0) return { kind: 'delete-in-flight', count: deletes };
    // remember the journaled creates this removal drops, in the same transaction (an id already remembered is left alone)
    const journaled = await tenant.collection<JournaledRow>('vms')
      .find({ accountId: id, createRequestId: { $type: 'string' } } as never, { session, projection: { _id: 1, name: 1, accountId: 1, createRequestId: 1, payloadHash: 1, fromTemplate: 1 } })
      .toArray();
    const tombstones = tenant.collection('create_tombstones');
    for (const row of journaled) {
      if ((await tombstones.countDocuments({ requestId: row.createRequestId } as never, { session })) > 0) continue;
      await tombstones.insertOne(newTombstoneDoc(ctx.orgId, {
        requestId: row.createRequestId, state: 'deleted', payloadHash: row.payloadHash ?? null, accountId: row.accountId ?? id,
        boxName: row.name ?? null, boxId: row._id, error: null, fromTemplate: row.fromTemplate ?? null, createProgress: null,
      }) as never, { session });
    }
    // UI-F-013: the ids whose wake addresses the service releases after commit, read from the rows this delete removes
    const removing = await tenant.collection<{ azureId?: unknown }>('vms')
      .find({ accountId: id } as never, { session, projection: { _id: 0, azureId: 1 } })
      .toArray();
    const boxAzureIds = [...new Set(removing.map((r) => r.azureId).filter((a): a is string => typeof a === 'string' && a.length > 0))];
    const boxes = await tenant.collection('vms').deleteMany({ accountId: id } as never, { session });
    return { kind: 'removed', boxRecords: boxes.deletedCount, boxAzureIds };
  }

  async create(ctx: OrgContext, data: Omit<AccountDoc, 'orgId' | 'createdAt' | 'spOrgNonce'> & { _id?: string }, names: UsableNames): Promise<AccountDoc> {
    const doc = this.orgStore.for(ctx.orgId).stamp({
      spOrgNonce: ownershipCodeFrom(randomBytes(12).toString('hex'), names), // the per-account Azure-tag nonce (design §5)
      createdAt: new Date(),
      ...data,
      _id: data._id ?? newAccountId(),
    }) as AccountDoc;
    return this.insert(ctx, doc);
  }

  /**
   * Persist the credential-health markers from a `recheck` probe (the legacy `prisma.account.update` twin for the
   * health columns). Org-collection-scoped via `coll(ctx)` → a cross-org id updates nothing (returns null). Only the
   * health/probe fields are settable here — a credential rotation goes through `update` below (the service validates
   * it). The role-usable fields are OPTIONAL: when the role probe did not run (sign-in failed), they are ABSENT from
   * the $set so the prior role state is never overwritten by an unknown.
   */
  async setHealth(
    ctx: OrgContext,
    id: string,
    // Per-FIELD omission semantics (workflow correctness-lens, 2026-07-04): a field ABSENT from `health` is
    // NOT WRITTEN — keep-last-known-good is achieved by omission, never by writing a pre-probe snapshot back
    // (the write-back loses a concurrent recheck's fresher marks — last-writer-wins on stale data).
    health: {
      lastTokenOkAt?: Date | null;
      lastError: string | null;
      lastErrorCategory?: 'auth_failed' | 'transient' | null;
      lastRoleOkAt?: Date | null;
      lastRoleError?: string | null;
      lastRoleErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
      lastRoleBoxCount?: number | null;
      lastCostOkAt?: Date | null;
      lastCostError?: string | null;
      lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
      lastCostRetryAt?: Date | null;
      lastMonitoringOkAt?: Date | null;
      lastMonitoringError?: string | null;
      lastMonitoringErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
    },
    // Optional identity precondition (rotation race): the $set applies ONLY if the credential/scope the probe
    // ran against is STILL the stored one — otherwise the probe's evidence belongs to a superseded identity
    // and the update matches nothing (caller discards the probe).
    precondition?: { credentialGeneration?: number | null; scopeRg?: string | null; accessWatchLease?: AccessWatchLease },
  ): Promise<AccountDoc | null> {
    const set: Partial<AccountDoc> = { lastError: health.lastError };
    // The category travels WITH the reason: written in the same update, so the two can never disagree.
    set.lastErrorCategory = health.lastError === null ? null : (health.lastErrorCategory ?? 'transient');
    if ('lastTokenOkAt' in health) set.lastTokenOkAt = health.lastTokenOkAt;
    if ('lastRoleOkAt' in health) set.lastRoleOkAt = health.lastRoleOkAt;
    if ('lastRoleError' in health) set.lastRoleError = health.lastRoleError;
    if ('lastRoleErrorCategory' in health) set.lastRoleErrorCategory = health.lastRoleErrorCategory;
    if ('lastRoleBoxCount' in health) set.lastRoleBoxCount = health.lastRoleBoxCount;
    if ('lastCostOkAt' in health) set.lastCostOkAt = health.lastCostOkAt;
    if ('lastCostError' in health) set.lastCostError = health.lastCostError;
    if ('lastCostRetryAt' in health) set.lastCostRetryAt = health.lastCostRetryAt;
    if ('lastMonitoringOkAt' in health) set.lastMonitoringOkAt = health.lastMonitoringOkAt;
    if ('lastMonitoringError' in health) set.lastMonitoringError = health.lastMonitoringError;
    if ('lastMonitoringErrorCategory' in health) set.lastMonitoringErrorCategory = health.lastMonitoringErrorCategory;
    if ('lastCostErrorCategory' in health) {
      set.lastCostErrorCategory = health.lastCostErrorCategory;
      // auto-clear the ack whenever the category lands on anything but unauthorized (design §4: an ack
      // applies only while the condition it acknowledged persists; ok/forbidden/transient reset it).
      if (health.lastCostErrorCategory !== 'unauthorized') set.costAcknowledgedAt = null;
    }
    if (precondition && 'credentialGeneration' in precondition && 'scopeRg' in precondition) {
      const account = await this.get(ctx, id);
      if (account) {
        const subscriptionScope = `/subscriptions/${account.subscriptionId}`;
        const scoped = precondition.scopeRg ? `${subscriptionScope}/resourceGroups/${precondition.scopeRg}` : subscriptionScope;
        const generation = precondition.credentialGeneration ?? null;
        const proofs = [
          ['inventory', health.lastRoleOkAt, 'Microsoft.Compute/virtualMachines/read', scoped],
          ['cost', health.lastCostOkAt, 'Microsoft.CostManagement/query/read', subscriptionScope],
          ['activity', health.lastMonitoringOkAt, 'Microsoft.Insights/eventtypes/values/read', subscriptionScope],
        ] as const;
        for (const [name, at, action, scope] of proofs) {
          if (at) set[`capabilityEvidence.${name}`] = this.proof('probe', [action], scope, generation, at, 'allowed');
        }
      }
    }
    const { accessWatchLease, ...identity } = precondition ?? {};
    return this.applyUpdate(ctx, id, set, [], { ...identity, ...(accessWatchLease ? accessWatchFence(accessWatchLease) : {}) }, false, !!health.lastCostRetryAt);
  }

  /**
   * Persist an in-place account EDIT (the `updateSpCredential` concern the owner un-deferred: fix/rotate from the
   * Manage screen). Same org-collection scoping + org-stamp tripwire as setHealth. The immutable identity fields
   * (`_id`/`orgId`/`spOrgNonce`/`createdAt`) are stripped defensively — a caller can never re-stamp a doc into
   * another org through this path. `unset` removes the superseded other-method ciphertext on a secret↔cert switch.
   */
  async update(
    ctx: OrgContext,
    id: string,
    set: Partial<AccountDoc>,
    unset: Array<'spSecretEnc' | 'spCertEnc' | 'secretExpiresAt'> = [],
    // atomic generation bump (rotation-race guard): $inc — two concurrent rotations can NEVER collide on a generation
    bumpCredentialGeneration = false,
  ): Promise<AccountDoc | null> {
    const { _id, orgId, spOrgNonce, createdAt, ...safeSet } = set;
    void _id; void orgId; void spOrgNonce; void createdAt;
    return this.applyUpdate(ctx, id, safeSet, unset, undefined, bumpCredentialGeneration);
  }

  /**
   * ATOMICally set ONE capability's intent (impl review — a read-merge-replace loses a concurrent toggle of a
   * DIFFERENT key). A single aggregation-pipeline update merges `defaults (§7 backfill) ← the doc's current map ←
   * the requested key`, so an un-migrated account is initialized AND two admins toggling different keys never clobber
   * each other (each merges onto the live DB state). Org-scoped like every other write.
   */
  async mergeCapabilityIntent(
    ctx: OrgContext,
    id: string,
    key: ToggleableCapabilityKey,
    intent: boolean,
    defaults: Partial<Record<ToggleableCapabilityKey, boolean>>,
  ): Promise<AccountDoc | null> {
    const r = await this.coll(ctx).findOneAndUpdate(
      { _id: id } as never,
      [
        {
          $set: {
            capabilityIntent: {
              $mergeObjects: [defaults, { $ifNull: ['$capabilityIntent', {}] }, { [key]: intent }],
            },
          },
        },
      ] as never,
      { returnDocument: 'after' } as never,
    );
    const raw = r as unknown as { value?: AccountDoc } | AccountDoc | null;
    const out: AccountDoc | null =
      raw && typeof raw === 'object' && 'value' in raw ? (raw.value as AccountDoc) ?? null : (raw as AccountDoc | null) ?? null;
    return out ? this.assertOrgStamp(ctx, out) : null;
  }

  /**
   * Stamp a per-capability RUNTIME marker atomically (design §6 runtime demotion): `provenAt[key]` when a real
   * mutation succeeded (upgrades a WRITE bundle declared→granted), `deniedAt[key]` on a confirmed live forbidden
   * (→denied, fail-closed). A dotted `$set` touches ONLY that one sub-key — it never disturbs the admin intent map
   * or a concurrent stamp of another capability. Best-effort from a hot path: never throws into the caller's flow.
   */
  async stampCapability(ctx: OrgContext, id: string, field: 'provenAt' | 'deniedAt' | 'writeCheckAt' | 'writeCheckDenied', key: ToggleableCapabilityKey, when: Date,
    evidence?: { generation: number | null; scopeRg: string | null; scope: string; actions: string[] }): Promise<void> {
    try {
      const set: Record<string, unknown> = { [`${field}.${key}`]: when };
      if (evidence) set[`capabilityEvidence.operation-${key}`] = this.proof('operation', evidence.actions, evidence.scope, evidence.generation, when, field === 'provenAt' ? 'allowed' : 'denied');
      await this.coll(ctx).updateOne({ _id: id, ...(evidence ? { credentialGeneration: evidence.generation, scopeRg: evidence.scopeRg } : {}) } as never, { $set: set } as never);
    } catch {
      /* best-effort: a marker-stamp failure must never break the mutation it accompanies (§3.2 best-effort logs, not swallow-critical) */
    }
  }

  private proof(source: CapabilityProofV1['source'], actions: string[], scope: string, credentialGeneration: number | null, at: Date, verdict: CapabilityProofV1['verdict']): CapabilityProofV1 {
    return { v: 1, source, actions, scope, credentialGeneration, checkedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + CAP_EVIDENCE_MAX_AGE_MS_DEFAULT).toISOString(), verdict };
  }

  /**
   * CONSUME a one-shot `retryGrant` — compare-and-DELETE, fenced on the credential generation and scope.
   *
   * Returns true only if THIS call removed the token. That matters more than it looks: the token is the owner's
   * single audited escape from a runtime denial, so two concurrent operations must not both spend it, and a
   * rotation mid-flight must invalidate it rather than let a permit issued against the OLD identity mutate under
   * the new one (§6a.2's fencing).
   *
   * The `nonce` is part of the filter, so a token that was re-issued between the gate reading it and this call is
   * a MISS rather than a silent consumption of the newer one.
   *
   * NOT best-effort, unlike the marker stamps above: a failure here must surface. Swallowing it would let the
   * caller mutate believing it had spent a token it never spent.
   */
  async consumeRetryGrant(
    ctx: OrgContext,
    id: string,
    key: ToggleableCapabilityKey,
    nonce: string,
    expected: { generation: number | null; scopeRg: string | null },
  ): Promise<boolean> {
    const res = await this.coll(ctx).updateOne(
      {
        _id: id,
        credentialGeneration: expected.generation ?? null,
        scopeRg: expected.scopeRg ?? null,
        [`retryGrant.${key}.nonce`]: nonce,
      } as never,
      { $unset: { [`retryGrant.${key}`]: '' } } as never,
    );
    return res.modifiedCount === 1;
  }

  /**
   * Apply a checkAccess VERDICT for one WRITE bundle ATOMICALLY, upholding the §15R F2 write-time invariant that
   * `writeCheckAt` and `writeCheckDenied` are MUTUALLY EXCLUSIVE per bundle:
   *   - `allowed`      → SET `writeCheckAt[key]=now`, UNSET `writeCheckDenied[key]`.
   *   - `denied`       → SET `writeCheckDenied[key]=now`, UNSET `writeCheckAt[key]`.
   *   - `inconclusive` → UNSET `writeCheckAt[key]` ONLY (invalidate a stale check-positive; `provenAt`/`deniedAt`/
   *                      `writeCheckDenied` untouched — fail-open to `declared`/`provenAt`).
   * One dotted `$set`+`$unset` in a single update → the pair can never both be set. Best-effort (never throws).
   */
  /** Acquire before any provider read. Both expiry and claim time use Mongo's clock, across replicas. */
  async claimAccessWatch(ctx: OrgContext, id: string, dueBefore: Date): Promise<AccountDoc | null> {
    await this.ensureProvisioned(ctx);
    const owner = randomBytes(24).toString('hex');
    const doc = await this.coll(ctx).findOneAndUpdate({
      _id: id, orgId: ctx.orgId,
      $and: [
        { $or: [{ accessWatch: null }, { 'accessWatch.at': { $lte: dueBefore } }] },
        { $expr: { $lte: [{ $ifNull: ['$accessWatchLease.expiresAt', new Date(0)] }, '$$NOW'] } },
      ],
    } as never, [{ $set: { accessWatchLease: {
      owner: { $literal: owner }, expiresAt: { $add: ['$$NOW', ACCESS_WATCH_LEASE_MS] },
      generation: { $ifNull: ['$credentialGeneration', null] }, scopeRg: { $ifNull: ['$scopeRg', null] },
    } } }], { returnDocument: 'after' }) as AccountDoc | null;
    return doc ? this.assertOrgStamp(ctx, doc) : null;
  }

  /** A late owner cannot release its successor's claim; expired claims remain recoverable without a sweeper. */
  async releaseAccessWatch(ctx: OrgContext, id: string, owner: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: id, orgId: ctx.orgId, 'accessWatchLease.owner': owner } as never,
      { $unset: { accessWatchLease: '' } });
  }

  /** State and its audit fact are written in the caller's transaction, or neither is committed. */
  async setAccessWatch(ctx: OrgContext, id: string, watch: NonNullable<AccountDoc['accessWatch']>,
    expected: { lease: AccessWatchLease; prior: AccountDoc['accessWatch'] }, session: ClientSession): Promise<boolean> {
    const r = await this.coll(ctx).updateOne({
      _id: id, orgId: ctx.orgId, ...accessWatchFence(expected.lease), accessWatch: expected.prior ?? null,
    } as never, { $set: { accessWatch: watch } } as never, { session });
    return r.matchedCount === 1;
  }

  async setWriteCheck(ctx: OrgContext, id: string, key: ToggleableCapabilityKey, verdict: 'allowed' | 'denied' | 'inconclusive', when: Date, expected: { generation: number | null; scopeRg: string | null; accessWatchLease?: AccessWatchLease }): Promise<void> {
    const set: Record<string, unknown> = {};
    const unset: Record<string, unknown> = {};
    if (verdict === 'allowed') { set[`writeCheckAt.${key}`] = when; unset[`writeCheckDenied.${key}`] = ''; }
    else if (verdict === 'denied') { set[`writeCheckDenied.${key}`] = when; unset[`writeCheckAt.${key}`] = ''; }
    else { unset[`writeCheckAt.${key}`] = ''; }
    if (verdict === 'inconclusive') unset[`capabilityEvidence.authorization-${key}`] = '';
    else {
      const account = await this.get(ctx, id);
      if (account) {
        const scope = `/subscriptions/${account.subscriptionId}${expected.scopeRg ? `/resourceGroups/${expected.scopeRg}` : ''}`;
        const actions = [...requiredCapability(key).actions, ...(key === 'create' ? requiredCapability('network').actions : [])];
        set[`capabilityEvidence.authorization-${key}`] = this.proof('authorization-check', actions, scope, expected.generation, when, verdict);
      }
    }
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;
    // ROTATION/SCOPE-RACE GUARD (mirrors setHealth's precondition, impl review): a checkAccess verdict belongs to the
    // credential GENERATION and the SCOPE it probed. If a PATCH rotated the credential (generation bumps) OR changed
    // `scopeRg` (scope-only edits do NOT bump generation) mid-probe, the filter no longer matches → the stale verdict
    // is discarded (the reset already cleared the markers for the new identity). Generation defaults to 0 so an
    // ABSENT/legacy generation is still matched-and-guarded, never silently unguarded.
    const filter = { _id: id, credentialGeneration: expected.generation ?? null, scopeRg: expected.scopeRg ?? null,
      ...(expected.accessWatchLease ? accessWatchFence(expected.accessWatchLease) : {}) };
    try {
      await this.coll(ctx).updateOne(filter as never, update as never);
    } catch {
      /* best-effort: a checkAccess-marker write failure must never break the recheck flow */
    }
  }

  private async applyUpdate(ctx: OrgContext, id: string, set: Partial<AccountDoc>, unset: string[] = [], extraFilter?: Record<string, unknown>, bumpCredentialGeneration = false, preserveCostDenial = false): Promise<AccountDoc | null> {
    // A throttled probe cannot refute a previous permission denial. Resolve against the CURRENT row,
    // atomically: copying a pre-probe snapshot would overwrite a concurrent denial/acknowledgment.
    const update = preserveCostDenial ? [{ $set: {
      ...Object.fromEntries(Object.entries(set).map(([key, value]) => [key, { $literal: value }])),
      ...Object.fromEntries(['lastCostError', 'lastCostErrorCategory', 'costAcknowledgedAt'].map(key => [key, {
        $cond: [
          { $in: ['$lastCostErrorCategory', ['forbidden', 'unauthorized']] },
          { $ifNull: [`$${key}`, null] },
          { $literal: set[key] ?? null },
        ],
      }])),
    } }] : {
      $set: set,
      ...(unset.length ? { $unset: Object.fromEntries(unset.map((k) => [k, ''])) } : {}),
      ...(bumpCredentialGeneration ? { $inc: { credentialGeneration: 1 } } : {}),
    };
    const r = await this.coll(ctx).findOneAndUpdate(
      { _id: id, ...(extraFilter ?? {}) } as never,
      update as never,
      { returnDocument: 'after' } as never,
    );
    // driver v7 returns the doc (or {value} on older drivers) — normalize to doc | null (same pattern as onboarding-store).
    const raw = r as unknown as { value?: AccountDoc } | AccountDoc | null;
    const out: AccountDoc | null =
      raw && typeof raw === 'object' && 'value' in raw ? (raw.value as AccountDoc) ?? null : (raw as AccountDoc | null) ?? null;
    // Same defense-in-depth tripwire the base get/list apply: a misfiled doc (foreign orgId) is never returned, so this
    // credential-bearing store has NO read path that bypasses the org-stamp check (closes the "one choke point" gap).
    return out ? this.assertOrgStamp(ctx, out) : null;
  }
}
