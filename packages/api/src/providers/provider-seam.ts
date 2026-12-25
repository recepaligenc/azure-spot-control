/**
 * THE SHARED MULTI-CLOUD PROVIDER SEAM (M4.1) — the narrow, named, versioned interfaces EVERY cloud adapter
 * (Azure reference, AWS mocked, GCP mocked) implements, plus the canonical cloud-agnostic types they speak.
 *
 * Authority: design/track-b/m4-aws-adapter-DESIGN.md §2 + design/track-b/m4-gcp-adapter-DESIGN.md §2.
 * Reference (the seam is EXTRACTED from these real Azure modules, never re-decided):
 *   - azure/azure-compute.service.ts  (start / deallocate / getManagedVm / casOverrideTag)   → PowerControlV1
 *   - mt-events/provider-event-adapter.ts (ProviderEventAdapter / NormalizedProviderEvent)   → EventSource seam
 *   - cost/cost-management.service.ts (subscriptionTotal / monthToDate → BilledResult)        → CostReaderV1
 *   - azure/azure-credential.ts (AccountRef / credentialFor → TokenCredential)                → IdentityModelV1
 *   - azure/azure-error.ts (AzureErrorCode taxonomy) + @idlezero/contracts SpotBlockClass/LifecycleKind
 *
 * GLOBAL RULES THIS FILE OBEYS:
 *   §3.6 — narrow named seams; the pure domain stays free of I/O and the cloud SDK sits at the EDGE inside an
 *          adapter. These are INTERFACES + TYPES ONLY (no implementation, no SDK import, no cloud assumption leak).
 *   §3.8 — versioned contracts: every shape is `V1`; an additive change stays v1, a shape change is a new version.
 *   DOMAIN §4 — the spot failure taxonomy stays DISTINCT. `SpotBlockClass`/`LifecycleKind` are RE-EXPORTED from
 *          @idlezero/contracts (their single source of truth) — NOT redefined here, so no class can diverge/collapse.
 *
 * CLOUD-AGNOSTIC: no Azure/AWS/GCP noun appears in any interface or canonical type — each cloud's native nouns
 * live ONLY inside that cloud's adapter (the per-cloud designs' §1 ubiquitous-language tables map them IN).
 */

import type { DelegatedUserCredential } from '../auth/obo/delegated-credential';

// ── CANONICAL ENUMS — re-exported from their single source of truth (NOT redefined) ──────────────────────────
// SpotBlockClass: 'capacity' | 'quota' | 'spot_price_too_low' | 'sku_region_unavailable' (@idlezero/contracts m6,
//   maps verbatim from azure-error.ts AzureErrorCode). NEVER collapsed — each needs a DISTINCT operator action.
// LifecycleKind:  the M5 lifecycle facts (@idlezero/contracts m5) — `evicted` requires POSITIVE preemption evidence,
//   a plain stop is `deallocated`/`unknown-platform-deallocate`, never guessed as evicted.
export type { SpotBlockClass, LifecycleKind } from '@idlezero/contracts';

// EventSource seam (= the EXISTING ProviderEventAdapter already declared in mt-events/provider-event-adapter.ts).
// Re-exported here so a consumer reaches the WHOLE seam from one module — the type is NOT re-declared (single
// source of truth; the AWS/GCP adapters fill its mocked body, they do not fork the interface).
export type { ProviderEventAdapter, NormalizedProviderEvent } from '../mt-events/provider-event-adapter';

/** Which cloud an adapter speaks for. Aliased to the existing @idlezero/contracts EventProvider — one source, no drift. */
/**
 * RE-EXPORTED from `@idlezero/contracts` (2026-08-31) — it was declared here AND there, identically. Two
 * declarations of one shape drift by construction, and this codebase paid for that twice in a week. The
 * name still imports from here, so no consumer moves; there is simply one definition.
 */
import type { CloudProvider } from '@idlezero/contracts';
export type { CloudProvider }; // 'azure' | 'aws' | 'gcp'

/** A provider-agnostic tag/label bag (Azure tags ≡ AWS tags ≡ GCP labels). The isolation gate is read from here. */
export type TagMap = Record<string, string>;

/**
 * The provider-agnostic SCHEDULE INTENT a `setScheduleTag` write encodes (the API writes this intent; the worker
 * READS the resulting schedule tags + converges power — exactly the manual-override model). It is the cloud-neutral
 * form of the four schedule keys (`scheduleEnabled`/`openUk`/`closeUk`/`days`): the adapter maps it to that cloud's
 * tag/label keys. `days` are ISO weekdays (1=Mon..7=Sun). Times are `HH:MM` (the window's timezone is the worker's
 * `SCHEDULE_TZ`, carried by the route's `MtVmSchedule.tz`, NOT in this seam — the seam is tz-agnostic intent only).
 */
export interface ScheduleTagInputV1 {
  enabled: boolean;
  /** `HH:MM` open time, or null when disabled/cleared. */
  openUk: string | null;
  /** `HH:MM` close time, or null when disabled/cleared. */
  closeUk: string | null;
  /** ISO weekdays 1..7 the window is active. */
  days: number[];
}

// ── CANONICAL SHARED TYPES ───────────────────────────────────────────────────────────────────────────────────

/**
 * A structured, provider-neutral locator the adapter parses to/from its native call shape (AWS design §1 codex F3,
 * GCP design §2 codex MAJOR). A single opaque id cannot drive the native power APIs (Azure needs {rg,name}; AWS
 * needs the instance-id `i-…` parsed out of the ARN; GCP needs {project,zone,name}). The PURE domain passes this
 * THROUGH opaquely; only the cloud adapter reads `parts`. `resourceId` is the dedupe/UI key.
 */
export interface VmLocatorV1 {
  /** The opaque, grammar-validated canonical id — Azure ARM id | AWS instance ARN | GCP full-resource-name. */
  resourceId: string;
  /** Region/zone-bearing clouds (AWS/GCP) need it; Azure omits it. */
  region?: string;
  /** Adapter-parsed coordinates the native API needs beside the name — Azure {resourceGroup} | GCP {zone} etc. */
  groupOrName?: string;
  /** What the native call actually takes — Azure VM name | AWS instance-id (i-…) | GCP instance name. */
  name: string;
}

/**
 * A provider-agnostic account/identity descriptor (generalizes the Azure `AccountRef`). The secret-bearing
 * runtime material is NEVER stored here — it is minted per-call by IdentityModelV1.credentialFor. The optional
 * per-cloud identity arms below are non-secret identifiers only (an ExternalId/WIF audience is an authorization
 * nonce, not a credential).
 */
export interface AccountRefV1 {
  provider: CloudProvider;
  /** The seam's account id — Azure subscriptionId | AWS account id | GCP project id. NOT unique on a shared
   *  subscription/account: two orgs' records can share it, so it CANNOT alone pick the right per-org credential. */
  accountScopeId: string;
  /**
   * NON-SECRET record locator (BLOCKER #0, seam-rewire-DESIGN §1.1.1): the OWNING org id — selects the
   * `o_<org>_accounts` collection the encrypted account record lives in. Required because a shared `accountScopeId`
   * is ambiguous across orgs (resolving by subscription alone could decrypt the WRONG org's secret). It is a
   * MUST-MATCH HINT, never the authority: the adapter's ctx-bound resolver re-checks `orgScopeId === ctx.orgId`
   * (the server-resolved OrgContext) before any decrypt, so a forged/stale value can never select a foreign org.
   */
  orgScopeId: string;
  /**
   * NON-SECRET record locator (BLOCKER #0): the `AccountDoc._id` — selects the EXACT account row within the org's
   * collection (the analog of an AWS `assumeRoleArn` being a non-secret identifier). With `orgScopeId` it removes
   * the shared-subscription ambiguity so the credential-bearing port resolves one and only one credential record.
   */
  accountRecordId: string;
  /** AWS/GCP need a region; Azure omits it (the Azure adapter ignores it). */
  region?: string;
  /** AWS: the cross-account role the vendor assumes. */
  assumeRoleArn?: string;
  /** AWS: the per-customer ExternalId enforced in the role's trust policy (confused-deputy defense, non-secret). */
  externalId?: string;
  /** GCP: the STS exchange target = the WIF provider resource name (distinct from the OIDC token `aud`). */
  wifStsAudience?: string;
  /** GCP: the tenant-specific OIDC `aud` the vendor mints and the provider pins (distinct from the STS audience). */
  wifOidcAudience?: string;
  /** GCP: the least-privilege service account the vendor principal impersonates. */
  gcpServiceAccountEmail?: string;
  /** Azure: the existing AccountRef identity fields. */
  azureTenantId?: string;
  azureSpClientId?: string;
  /** Azure: the granted RBAC scope's resource group (the wizard Step-5 choice, stored on the account). Non-secret.
   *  Present → the inventory adapter lists `list(rg)`; absent/null → subscription-wide `listAll()`. An RG-scoped
   *  grant may not authorize a subscription-wide list, so the STORED scope drives the call (codex round-2). */
  azureScopeRg?: string | null;
  /** Credential-material expiry — an expired credential cannot wake (the M6 gate). */
  secretExpiresAt?: string | null;
}

/**
 * The provider-agnostic view of one managed box — the union the pure domain reads (each adapter maps its cloud's
 * native shape INTO this). The isolation gate (`managedBy`/`spotOrg`/name-prefix) is read from `tags`.
 */
export interface ManagedBoxV1 {
  /**
   * Opaque, grammar-validated canonical id — Azure ARM id | AWS instance ARN | GCP full-resource-name. It MUST be
   * the LIVE box's own canonical identity AS READ FROM THE CLOUD whenever the cloud returns one — NEVER the echoed
   * REQUEST locator id (BLOCKER #1, seam-rewire-DESIGN §2.0). The consumers' name-reuse / IDOR guard compares this
   * against the mirror's canonical id: a delete+recreate at the same coordinate yields a DIFFERENT live id, which an
   * echoed request id would hide (Azure's `(rg,name)` is a MUTABLE coordinate — the genuine security regression).
   * GCP is the reference (returns its live `selfLink`); the documented degenerate fallback to the requested id holds
   * only when the cloud returns no usable native id.
   */
  resourceId: string;
  /** Canonical power state. `deallocated` is the scaled-to-zero state (AWS `stopped`/GCP `TERMINATED` map here). */
  powerState: 'running' | 'deallocated' | 'stopped' | 'starting' | 'stopping' | 'unknown';
  /**
   * Eviction is spot-only — re-gated on every wake (M6 assertManagedSpot).
   *
   * `unknown` (2026-09-19, finding `live-priority-unreadable-collapses-upstream-of-every-gate`): a value the cloud
   * returned that no adapter recognises. It used to be collapsed to `regular` before any gate saw it, so a box whose
   * type nobody knew arrived everywhere as a CONFIDENT on-demand box — harmless while on-demand was refused, a
   * fail-open once it was allowed. Each adapter now maps only what it knows, including its cloud's documented
   * omission for a plain VM, and every other value to `unknown`, which `readPriority` reads as null so the gates
   * fail closed on it.
   */
  priority: 'spot' | 'regular' | 'unknown';
  /**
   * Root storage backing (AWS design §3 codex F8): an `instance-store` root CANNOT be stopped (only terminated),
   * so such a box is non-wakeable for scale-to-zero — `managed-disk`/`ebs`/persistent roots retain data on stop.
   */
  rootDeviceType: 'ebs' | 'instance-store' | 'managed-disk' | 'persistent-disk' | 'unknown';
  /** The isolation gate (managedBy / spotOrg / name-prefix) is read from here. */
  tags: TagMap;

  /**
   * The cloud's PER-INSTANCE identity, which a delete + recreate at the same address does NOT keep (Azure `vmId` | AWS
   * instance id | GCP numeric instance id). ADDITIVE and optional: absent when the cloud read did not return one — never
   * fabricated. The box delete journal (LIFE-1 Part 2 A4) uses it to tell "the same box" from "a replacement".
   */
  instanceId?: string;
  /** When the cloud created this box (ISO-8601). ADDITIVE and optional: absent when the cloud read did not return it. */
  createdAt?: string;
  /**
   * Availability zones the box is pinned to (Azure `zones`); empty for a regional box. ADDITIVE and optional: absent
   * when the read did not return it. The kept-disk attach list uses it to offer only boxes a disk can go on (LIFE-1 W6).
   */
  zones?: string[];

  // ── RICH WORKER-FACING FIELDS (seam-rewire-DESIGN open-question 10, ADDITIVE) ───────────────────────────────
  // The reconcile worker reads these from the live box for the org Mongo MIRROR (the UI-facing columns), the
  // eviction audit (`${size}@${region}`), and external-resize detection (prior.size vs live.size). They are
  // OPTIONAL because (a) existing narrow consumers (mt-cost/mt-vms/mt-activator) read ONLY `resourceId` from
  // `getManagedBox` for the name-reuse re-gate — they must stay source-compatible — and (b) a given cloud may
  // genuinely not have one (Azure has a resource-group; AWS/GCP do not). A cloud MUST populate every field it
  // CAN supply (an adapter that omits a field it can read is the §4.0 "shallow mock" defect, not optionality);
  // optionality only licenses a cloud-specific ABSENCE (documented per field), never a fabricated value. These
  // are pure RE-SHAPES of data the live read already returns — NO new live call is made to obtain them.

  /**
   * The box's canonical DISPLAY name (Azure VM name | AWS Name tag/display name | GCP instance name). DISTINCT from
   * `VmLocatorV1.name`, which on AWS is the instance-id `i-…` (not a display name). Supplied whenever the cloud has a
   * display name: Azure/GCP ALWAYS carry one (the live read's `name`); on AWS the display name is the optional `Name`
   * tag, so an UN-tagged AWS box has NO display name → `name` is ABSENT there (a documented cloud-shape absence, not a
   * fabricated value). A worker consumer MUST treat `name` as optional and fall back to the locator/id when absent.
   */
  name?: string;
  /**
   * Azure RESOURCE GROUP (the `(rg, name)` coordinate the Azure native call takes). AWS/GCP have NO resource-group
   * concept, so it is ABSENT there (their grouping is region/zone, carried by `region`/`coordinates`). Azure-only.
   */
  resourceGroup?: string;
  /** Region/location (Azure location | AWS AZ-derived region | GCP zone-derived region). Every cloud supplies it. */
  region?: string;
  /** Instance type / SKU (Azure VM size | AWS InstanceType | GCP machineType). Every cloud supplies it. */
  size?: string;
  /**
   * Spot BID CEILING — the max price the spot box may bid (a DISTINCT spot-taxonomy concept, never collapsed into
   * `evictionPolicy`). Azure `billingProfile.maxPrice` (`-1` = up to on-demand) | AWS spot `SpotPrice`/max-price |
   * GCP has no per-instance bid (Spot pricing is dynamic, not customer-bid) → ABSENT on GCP (documented, not faked).
   */
  maxPrice?: number;
  /**
   * Spot EVICTION POLICY — what the platform does on a spot interruption (a DISTINCT spot-taxonomy concept, never
   * collapsed into `maxPrice`). Azure `evictionPolicy` ("Deallocate"|"Delete") | AWS spot interruption-behavior
   * ("stop"|"hibernate"|"terminate") | GCP `instanceTerminationAction` ("STOP"|"DELETE"). It is ABSENT when the live
   * read does NOT report an interruption behavior (e.g. an AWS spot box whose `DescribeInstances` omits
   * `InstanceInterruptionBehavior`): the adapter surfaces that as `undefined` rather than INFERRING the provider's
   * documented default (the spot-taxonomy honesty rule — absence is surfaced, never fabricated). A consumer may apply
   * the provider default itself if it needs one; the seam never bakes a guessed value into the field.
   */
  evictionPolicy?: string;
  /**
   * The adapter-PARSED native coordinates (the cloud-neutral analog of the rich locator parts) the worker would
   * otherwise re-parse from `resourceId`. Carried so the worker reads ONE shape cross-cloud: Azure
   * `{resourceGroup, name}` | AWS `{region, instanceId}` | GCP `{project, zone, name}`. Every populated cloud sets it.
   */
  coordinates?: ManagedBoxCoordinatesV1;
}

/**
 * Adapter-parsed native coordinates for a managed box (seam-rewire-DESIGN open-question 10). A cloud-neutral bag of
 * the parts the native power/read call needs beside the opaque `resourceId`, so the worker reads ONE shape instead of
 * re-parsing per cloud. Each cloud fills the keys it has (Azure {resourceGroup,name} | AWS {region,instanceId} | GCP
 * {project,zone,name}); the others are absent. This is a PARSE of the already-read live id, never a new live call.
 */
export interface ManagedBoxCoordinatesV1 {
  /** Azure: the resource group; GCP: the project (the top-level grouping). Absent on AWS. */
  group?: string;
  /** AWS/GCP: the region/zone-bearing locality. */
  region?: string;
  /** GCP: the zone (`us-central1-a`). Absent on Azure/AWS. */
  zone?: string;
  /** The native instance handle the SDK call takes — Azure VM name | AWS instance-id `i-…` | GCP instance name. */
  name?: string;
}

/**
 * A degradable billed-spend result — the SAME shape the finance layer already consumes (mirrors the api/contracts
 * `BilledResult`). DOMAIN §3 honesty: `forbidden`/`unavailable` is returned for "couldn't read", NEVER $0; and a
 * stopped box is NOT free (whole-account actuals still include the disk/EBS + IP analog).
 */
export interface BilledResultV1 {
  /**
   * `forbidden` = the role lacks cost access (grantable); `unauthorized` = the cost API REJECTED the
   * subscription/credential (unsupported offer type / tenant mismatch — a role grant will NOT fix it);
   * `unavailable` = sign-in/transient. NEVER $0 for "couldn't read".
   */
  status: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable';
  actual: number | null;
  currency: string | null;
  /** Provider throttling deadline. Waiting is not a new successful access check. */
  retryAt?: string;
}

/**
 * The runtime credential — a DISCRIMINATED UNION carrying USABLE, cloud-native material the cloud's SDK clients
 * accept (AWS design §2 codex F2 — never a phantom `{_scoped:true}` marker). It lives ONLY inside the adapter
 * while it constructs its SDK clients, then is dropped. The secret-bearing fields are NEVER logged or returned by
 * any API (§5.3). Minting is ASYNC (an STS AssumeRole / WIF exchange round-trip); the Azure adapter wraps its
 * synchronous `credentialFor` in `Promise.resolve(...)`.
 */
export type ProviderCredentialV1 =
  | { provider: 'azure'; tokenCredential: unknown; expiresAt: string | null; cacheIdentity?: string } // an @azure/identity TokenCredential
  | {
      provider: 'aws';
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken: string;
      expiresAt: string;
    } // STS AssumeRole output
  | { provider: 'gcp'; accessToken: string; expiresAt: string }; // WIF-exchanged short-lived OAuth token

// ── SEAM 1: PowerControlV1 ───────────────────────────────────────────────────────────────────────────────────
/**
 * Extracted from AzureComputeService.start / deallocate / getManagedVm / casOverrideTag. PURE OF DECISIONS — it
 * only EXECUTES a power action the pure domain (wake-decision / reconcile-plan) already decided. The reconcile
 * worker stays READ-ONLY on intent: `casOverrideTag` is the USER/UI/activator action seam, NEVER a worker tag
 * write. The seam exposes start/stop ONLY — there is NO terminate/delete method (AWS design §6 A7: terminate
 * destroys the root volume; the runtime role lacks it).
 */
export interface PowerControlV1 {
  /** Read the live managed box (power state + tags + identity) under the account's creds — the source of truth. */
  getManagedBox(acct: AccountRefV1, loc: VmLocatorV1): Promise<ManagedBoxV1 | null>;
  /** Converge UP: start a stopped/deallocated box. Throws a provider error the adapter maps to a SpotBlockClass. */
  start(acct: AccountRefV1, loc: VmLocatorV1): Promise<void>;
  /**
   * Converge DOWN: stop/deallocate (idle/schedule). KEEPS the root volume (spot eviction-policy = retain data).
   * A non-stoppable root (instance-store) throws rather than silently no-op'ing (AWS design §3 codex F8).
   */
  stop(acct: AccountRefV1, loc: VmLocatorV1): Promise<void>;
  /**
   * Compare-and-set the manual-override intent tag (the activator/UI wake path — NOT a worker call). The
   * precondition is the PRIOR intent's `actionId` (not a raw whole-tag snapshot), mirroring Azure
   * `casOverrideTag(expectActionId)`; it RETURNS whether the write happened so a lost race is observable, never
   * a silent clobber (AWS design §2 codex F5). Each adapter serializes writers per (account, region, box).
   */
  casOverrideTag(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }>;
  /**
   * Write the SCHEDULE INTENT tags (the `scheduleEnabled`/`openUk`/`closeUk`/`days` keys). A SIBLING of
   * `casOverrideTag`: the API/UI sets the schedule intent, the reconcile worker READS the resulting tags and
   * converges power — it is NEVER a worker call (the worker stays read-only on intent, so this method is
   * STRUCTURALLY ABSENT from `WorkerPowerPort` below). The write is a SAFE MERGE — the adapter re-reads the live
   * tags and merges ONLY the schedule keys (never dropping unrelated override/spotOrg/managedBy tags), under the
   * SAME per-VM tag mutex the other tag writers use, enforcing the cloud's tag limit + optimistic-concurrency where
   * available. ⛔ The LIVE cloud tag write is owner-gated (GATE-D, default-off `ALLOW_LIVE_TAG_WRITES`); the seam +
   * merge logic are built + TESTED with the SDK MOCKED. AWS/GCP do NOT support it yet — their adapters throw a
   * documented "not supported", never a fabricated success.
   */
  setScheduleTag(acct: AccountRefV1, loc: VmLocatorV1, schedule: ScheduleTagInputV1): Promise<void>;

  // ── OBO delegated per-user methods (AUTH-ARCHITECTURE §3d, W4) — INTERACTIVE ONLY ────────────────────────────
  // These perform the power op / the override-tag write UNDER THE USER's OWN delegated ARM credential (their own
  // Azure RBAC), not the account/workload identity. They are DELIBERATELY ABSENT from `WorkerPowerPort` (which
  // `Pick`s only getManagedBox/start/stop) — the worker's dependency TYPE does not expose them, so the 24/7
  // reconcile worker structurally cannot call them (the compile-time half of the T4/T7 boundary). The
  // `DelegatedUserCredential` is a NOMINAL brand distinct from the workload `ProviderCredentialV1` (the type half):
  // a user-delegated credential can never be confused with the workload identity. A user who lacks Azure RBAC is
  // refused BY AZURE (a mapped 403 the adapter throws), never silently retried under the workload identity (§3e).

  /**
   * Start a box AS THE USER, under their delegated ARM credential (their own Azure RBAC). The op MUST fully await
   * the delegated ARM call and THROW on refusal (an Azure 403 → a mapped forbidden error) — never fire-and-forget,
   * so a lack-of-RBAC refusal cannot arrive after the caller has committed worker-consumable intent (codex R3).
   */
  startAsUser(acct: AccountRefV1, loc: VmLocatorV1, cred: DelegatedUserCredential): Promise<void>;
  /** Stop/deallocate a box AS THE USER, under their delegated ARM credential. Fully awaited; throws on refusal. */
  stopAsUser(acct: AccountRefV1, loc: VmLocatorV1, cred: DelegatedUserCredential): Promise<void>;
  /**
   * Write the manual-override intent tag AS THE USER, under their delegated ARM credential (the tag write is a
   * user-RBAC'd mutation too, spec §5). It uses ONLY the delegated credential — no workload fallback. The caller
   * writes this ONLY AFTER the delegated power op succeeds, so a refused user op leaves NO worker-consumable intent.
   */
  casOverrideTagAsUser(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    cred: DelegatedUserCredential,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }>;
}

/**
 * One row of a managed-box INVENTORY listing (BLOCKER #2, seam-rewire-DESIGN §2.2). It carries the locator PLUS the
 * cheap list-level snapshot the reconcile worker's pre-read isolation gate needs WITHOUT a fresh per-box read of
 * other orgs' boxes on a shared subscription:
 *  - `tags` — so the list-level org gate (`vmBelongsToOrgAccount`, the `spotOrg` nonce) drops foreign-org boxes
 *    BEFORE any fresh read (a locator-only row would force fresh-reading every managed box, widening the read
 *    surface across the org boundary and changing behavior).
 *  - `name` — the box's canonical DISPLAY name, DISTINCT from `loc.name`: the optional `MANAGED_NAME_PREFIX` gate
 *    matches on the display name, but on AWS `loc.name` is the instance-id (`i-…`), so feeding `loc.name` into the
 *    prefix check would silently never/wrong-match. Azure display name | AWS Name tag/display name | GCP instance name.
 */
export interface ManagedBoxRefV1 {
  loc: VmLocatorV1;
  name: string;
  tags: TagMap;
}

// ── SEAM 1b: InventoryV1 ─────────────────────────────────────────────────────────────────────────────────────
/**
 * Account-wide enumeration of OUR managed boxes — a SEPARATE seam from `PowerControlV1` (which stays "per-box, pure
 * of decisions" with no list primitive). The reconcile worker's loop begins by LISTING an account's managed boxes
 * (with tags) before any per-box `getManagedBox`. It is read-only and carries NO power/intent method, so the worker
 * port can compose it with the narrow read/converge slice of PowerControlV1 without gaining `casOverrideTag`.
 */
export interface InventoryV1 {
  /** List OUR managed boxes for the account, each with its display `name` + tag snapshot (BLOCKER #2). */
  listManagedBoxes(acct: AccountRefV1): Promise<ManagedBoxRefV1[]>;
  /**
   * OPTIONAL (azure-only today) — list ALL resource-group NAMES the account's credential can actually read (a real
   * ARM resource-groups list). This powers the create-grant helper's RG discovery (design: capability-mgmt).
   * DELIBERATELY NOT used by the reconcile worker — it stays on the fat interface, absent from the worker's narrow
   * read/converge port. Absent on providers that don't implement it; THROWS (caught upstream → fail-open, falls back
   * to the managed-box-derived list) when the SP lacks `Microsoft.Resources/subscriptions/resourceGroups/read`.
   */
  listAllResourceGroups?(acct: AccountRefV1): Promise<string[]>;
  /**
   * OPTIONAL (azure-only today) — Azure `checkAccess` authorization introspection: does the account's OWN credential
   * have each of `actions` at the given scope (the granted RG when set, else the subscription)? A NON-mutating READ
   * that proves a WRITE grant (capability-mgmt §15R). Returns the raw parsed result rows; the caller applies the
   * strict F3 bijection (`resolveCheckAccess`) + fail-open. THROWS on any HTTP/token failure (caller catches → the
   * write bundle stays `declared`/`provenAt`, never a false grant). NOT used by the reconcile worker. Live = GATE-D.
   */
  checkAccess?(acct: AccountRefV1, actions: string[], scopeRg?: string | null): Promise<Array<{ actionId?: string; accessDecision?: string }>>;
}

/**
 * The READ-ONLY-ON-INTENT worker port (seam-rewire-DESIGN §4) — the narrow slice the reconcile worker is injected
 * with. It STRUCTURALLY LACKS BOTH intent writes — `casOverrideTag` (the manual-override write) AND `setScheduleTag`
 * (the schedule write, Wave 3): the worker must never write EITHER intent. The worker physically cannot call them
 * because its dependency's TYPE does not expose them, so a future edit that tried would fail `tsc`. The type boundary
 * is the durable gate (not a brittle grep). It composes the read/converge methods of `PowerControlV1` with the
 * read-only `InventoryV1` — exactly list + read + start + stop, NO tag write of any kind. (Picking only the three
 * read/converge methods means EVERY new intent write added to `PowerControlV1` is excluded by default — the worker
 * stays read-only on intent without per-method opt-out.)
 */
export type WorkerPowerPort = Pick<PowerControlV1, 'getManagedBox' | 'start' | 'stop'> & InventoryV1;

// ── SEAM 2: ProviderEventAdapter (= EventSource) ─────────────────────────────────────────────────────────────
// The METHOD surface is the EXISTING interface in mt-events/provider-event-adapter.ts (re-exported above); the
// AWS/GCP adapters fill its mocked body. `normalizeBatch` is hostile-safe (never throws on a garbage body —
// a malformed entry is returned with `malformed=true`, the pipeline records it `rejected`, never a silent no-op),
// never follows a URL field (SSRF), never lets `__proto__` pollute. NOTE: it is intentionally re-surfaced from its
// home module rather than redeclared, so there is ONE EventSource contract across all three clouds.

// ── SEAM 3: CostReaderV1 ─────────────────────────────────────────────────────────────────────────────────────
/**
 * Extracted from CostManagementService.subscriptionTotal / monthToDate. Returns the SAME `BilledResultV1` the
 * finance layer already consumes, so per-account financials work cross-cloud unchanged. Scope is EXPLICIT, never
 * an optional flag (GCP design §2 codex MAJOR — an omitted nonce silently returns the WHOLE account's spend, a
 * cross-org leak): the org slice REQUIRES the nonce; the whole-account total is a SEPARATE account-admin-only call
 * never reachable from an org-scoped request. DOMAIN §3: a stopped box is NOT free — the whole-account number
 * includes the disk/EBS + IP analog because it is all-services spend.
 */
export interface CostReaderV1 {
  /**
   * OUR managed slice MTD, filtered to the org nonce (REQUIRED) — never sums another org on a shared account.
   * `opts.fresh` (the verify-probe path) demands a LIVE read — never served from a reader-level cache
   * (a verification may only claim what a live probe proved). Readers without a cache may ignore it.
   */
  managedSliceMtd(acct: AccountRefV1, orgScope: string, opts?: { fresh?: boolean }): Promise<BilledResultV1>;
  /** Whole-account MTD spend (all services — real bill incl. disk/IP). Account-admin path; never org-scoped. */
  accountTotalMtd(acct: AccountRefV1): Promise<BilledResultV1>;
  /**
   * ORG-SCOPED account-total MTD (BLOCKER #3, seam-rewire-DESIGN §2.4) — the org's account-wide spend FILTERED by
   * the org nonce (REQUIRED), all services beyond just our managed slice. This is the variant the finance overview
   * uses on a SHARED account: the un-scoped `accountTotalMtd` would leak OTHER orgs' spend on a shared subscription,
   * so an org-scoped request MUST use this (the nonce-filtered total), NEVER `accountTotalMtd`. Distinct from
   * `managedSliceMtd` (which narrows further to `managedBy` + the nonce); this is the org's broader nonce-scoped total.
   */
  accountTotalForOrgMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1>;
}

// ── SEAM FACTORY: ProviderSeamFactory (per-CONTEXT construction, seam-rewire-DESIGN §1.1.1) ──────────────────
/**
 * The per-CONTEXT seam factory (BLOCKER #0 wiring-lifetime, seam-rewire-DESIGN §1.1.1 lines 150-158). A module/worker
 * obtains its seams by calling `forContext(ctx)` with its ALREADY-SERVER-RESOLVED `OrgContext` — NEVER a DI singleton
 * that trusts a caller-supplied `acct.orgScopeId`. The returned seams' credential mint is closed over THIS ctx, so the
 * ctx-bound `resolveAccountDoc` (account-ref.ts) re-checks `acct.orgScopeId === ctx.orgId` BEFORE any decrypt — making
 * the "singleton trusts the ref" IDOR failure mode structurally impossible. The `ctx` type is left generic here (the
 * seam file imports no app internals); the Azure factory binds it to the real `OrgContext`. The MODULE/WORKER wiring
 * that CALLS `forContext` is Steps 1-5 (this pass ships the factory ARTIFACT + its construction, no running consumer).
 */
/**
 * A5 (GAP-CONN 2026-07-19): the Monitoring-read probe — a BOUNDED, read-only Activity-Log query at the
 * account's own scope that proves "Monitoring Reader"-class access WITHOUT needing any VM (an empty log is
 * SUCCESS: no events ≠ no access). Category mapping mirrors the cost probe ('forbidden' = grant missing,
 * 'unauthorized' = credential rejected, 'transient' = retry later) — never collapsed (DOMAIN anti-collapse).
 */
export type MonitoringProbeStatusV1 = 'ok' | 'forbidden' | 'unauthorized' | 'transient';
export interface MonitoringReaderV1 {
  probeActivityRead(acct: AccountRefV1): Promise<{ status: MonitoringProbeStatusV1 }>;
}

export interface ContextBoundSeams {
  power: PowerControlV1;
  cost: CostReaderV1;
  identity: IdentityModelV1;
  inventory: InventoryV1;
  /** OPTIONAL (additive, A5): providers without a monitoring probe omit it — consumers degrade honestly
   *  (the check reads "unavailable"), never a fabricated ok. Azure implements it. */
  monitoring?: MonitoringReaderV1;
}
export interface ProviderSeamFactory<Ctx = unknown> {
  /** Build a seam set whose credential mint is bound to THIS server-resolved context (never a caller-trusted ref). */
  forContext(ctx: Ctx): ContextBoundSeams;
}

/**
 * The read/converge slice of `PowerControlV1` the worker's seam exposes — start/stop/read ONLY. It STRUCTURALLY lacks
 * every intent write (`casOverrideTag`/`setScheduleTag`) AND the W4 delegated user ops (`startAsUser`/`stopAsUser`/
 * `casOverrideTagAsUser`). `Pick`ing only these three means EVERY method added to `PowerControlV1` (a new intent write,
 * a new delegated op) is excluded by DEFAULT — the worker stays read-only + workload-only without per-method opt-out.
 * (The worker COMPOSES this with `InventoryV1` locally into the full `WorkerPowerPort`; the seam's `.power` is just this
 * slice, because `listManagedBoxes` lives on the seam's separate `.inventory`, not on `.power`.)
 */
export type WorkerPowerSlice = Pick<PowerControlV1, 'getManagedBox' | 'start' | 'stop'>;

/**
 * The WORKER's view of a context-bound seam set (AUTH-ARCHITECTURE §1/§6 T4+T7 — the durable compile-time boundary).
 * Its `power` is the NARROW `WorkerPowerSlice` (read/start/stop only), so a background/worker op CANNOT even NAME an
 * intent write or a user-delegated `*-AsUser` op through its seam — a future worker edit that tried fails `tsc`. It has
 * NO `cost` (the worker reads no cost through the seam). A full `ContextBoundSeams` is assignable to this (its
 * `PowerControlV1` is a `WorkerPowerSlice`), so the SAME `AzureSeamFactory` satisfies both — the worker just SEES less.
 */
export interface WorkerContextBoundSeams {
  power: WorkerPowerSlice;
  identity: IdentityModelV1;
  inventory: InventoryV1;
}
export interface WorkerSeamFactory<Ctx = unknown> {
  /** Build the WORKER's narrowed seam set (no intent writes, no delegated user ops) bound to this server-resolved ctx. */
  forContext(ctx: Ctx): WorkerContextBoundSeams;
}

// ── SEAM 4: IdentityModelV1 ──────────────────────────────────────────────────────────────────────────────────
/**
 * Generalizes Azure `AccountRef` + `credentialFor` to a SECRET-LESS, per-call credential mint. The adapter mints a
 * short-lived, customer-scoped credential carrying USABLE cloud-native material (NOT a phantom marker — AWS design
 * §2 codex F2); the vendor holds NO long-lived key for AWS/GCP (only non-secret identifiers: an assume-role ARN +
 * ExternalId, or a WIF audience + SA email). Customer-revocable: deleting the role/binding stops management,
 * customer data unaffected. Minting is ASYNC; the Azure adapter wraps its sync `credentialFor` in a resolved
 * Promise (the documented sync→async adaptation).
 */
export interface IdentityModelV1 {
  /** Mint a short-lived, account-scoped credential carrying SDK-consumable material. Customer-revocable. */
  credentialFor(acct: AccountRefV1): Promise<ProviderCredentialV1>;
  /**
   * Cheap health probe (BLOCKER, seam-rewire-DESIGN §2.2): can a credential be minted for the account? The worker
   * fails the WHOLE account fast (skips its boxes this cycle) on a dead session rather than per-box-erroring. It is
   * "try to mint, catch" folded behind the seam — `ok:false` carries a SANITIZED reason (never raw SDK/MSAL text,
   * which can echo credential material, §5.3); it NEVER throws and NEVER returns the credential itself.
   */
  checkSession(acct: AccountRefV1): Promise<{ ok: boolean; reason?: string }>;
}
