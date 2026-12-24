// M10 — Access modes & networking (public default / private variant) contracts.
// Build authority: design/track-b/m10-access-modes-DESIGN.md (Phase-1/GATE-B converged, codex "sufficient").
// Type-only shapes shared by api + web/mock; neither side owns the other (global §4.0). Versioned (`*V1`,
// `access.*.v1` events) so an additive change is non-breaking and a shape change is a new version (design §3.8).
//
// The headline (design §1): an access mode is the CONTRACT for how a request reaches a managed box. PUBLIC is the
// default (static public IP kept, app port locked to activator-only, SSH direct key-auth, IP cost disclosed);
// PRIVATE is the post-MVP variant (no public IP, reach via Bastion/SSM/PrivateLink/IAP/PSC).
//
// The anti-collapse rule (DOMAIN §4 family): the drift status enum is ONE definition reused verbatim by the store,
// the API, the events, and the UI — never re-spelled per layer. `bypass-open` (the dangerous one) ≠ `over-broad` ≠
// `cannot-lock-down` ≠ `unknown`; an unread NSG is NEVER silently `conformant` (fail-closed, design §2/§4).

// ── Access mode (reachability policy — NOT a power intent; lives in OUR DB, design §2) ──────────────────────────
export type AccessMode = 'public' | 'private';
export type MgmtAccessKind = 'ssh-key' | 'bastion' | 'none';

export interface AccessModeMetaV1 {
  setBy: string; // the user id that set the mode
  setAt: string; // ISO
  appPorts: number[]; // the app surface the anti-bypass lockdown protects (validated — never '*'/22/3389, design §3.1)
  mgmtAccess: MgmtAccessKind; // public → 'ssh-key'; private → 'bastion'/'none'
}

// ── The ONE drift status enum (design §2 — used end-to-end; status precedence in §2.2.1) ────────────────────────
// `conformant`        — observed effective rules match the intended lockdown; the app port is reachable ONLY via the activator.
// `bypass-open`       — the app port is reachable from OUTSIDE the activator source (the dangerous one; public mode alarms).
// `over-broad`        — a rule wider than intended (e.g. the activator-allow source widened).
// `missing-rule`      — an intended deny/allow is absent.
// `mgmt-exposed`      — SSH/RDP open to the internet (the `exposed` posture).
// `foreign-rule`      — a non-default rule we did NOT author (surfaced, never auto-deleted).
// `cannot-lock-down`  — single-box isolation / activator-source not provable (shared NSG/SG/firewall, or not onboarded).
// `invalid-app-ports` — the app-port surface is malformed.
// `unknown`           — the observe failed/forbidden — NEVER silently `conformant` (fail closed).
export type AccessDriftStatus =
  | 'conformant'
  | 'bypass-open'
  | 'over-broad'
  | 'missing-rule'
  | 'mgmt-exposed'
  | 'foreign-rule'
  | 'cannot-lock-down'
  | 'invalid-app-ports'
  | 'unknown';

// The category enum carried on a finding. The raw `ruleName`/`observedSource`/`intendedSource` are CONFINED
// (design §2 raw-detail confinement): persisted/served ONLY when the rule-container is proven single-box+this-org;
// otherwise just the category `kind` survives (a cross-org/unmanaged topology leak is structurally impossible).
export type AccessDriftFindingKind =
  | 'app-bypass-allow' // a non-activator source has a winning Allow on the app port (→ bypass-open)
  | 'activator-allow-too-broad' // the activator-allow source is wider than the onboarded activator identity (→ over-broad)
  | 'activator-allow-missing' // no activator-allow present on the app port (→ missing-rule)
  | 'deny-bypass-missing' // Azure/GCP: the source-`*` deny-bypass is absent (→ missing-rule)
  | 'mgmt-open-internet' // SSH/RDP open to 0.0.0.0/0 (→ mgmt-exposed)
  | 'foreign-rule' // a non-default rule we didn't author (→ foreign-rule)
  | 'public-ip-mismatch' // public mode w/o IP, or private mode WITH an IP (→ bypass-open/missing-rule context)
  | 'shared-nsg' // Azure: subnet-scoped/unmanaged/other-org NSG (→ cannot-lock-down)
  | 'shared-sg' // AWS: the SG is attached to other instances / count unproven (→ cannot-lock-down)
  | 'shared-firewall' // GCP: the firewall target tag is not box-exclusive / unproven (→ cannot-lock-down)
  | 'activator-not-onboarded' // no verified activator source for the account (→ cannot-lock-down)
  | 'invalid-app-ports' // the app-port surface is malformed (→ invalid-app-ports)
  | 'observe-failed'; // the observe was forbidden/transient (→ unknown)

export interface AccessDriftFindingV1 {
  kind: AccessDriftFindingKind;
  // Raw detail — CONFINED: present ONLY when the container is proven single-box+this-org (design §2). When ownership
  // is unproven or status ∈ {cannot-lock-down*, foreign-rule}, these are dropped (never stored, never served).
  ruleName?: string;
  observedSource?: string;
  intendedSource?: string;
  port?: string;
  sourceClass?: string; // the source CLASS that bypassed (e.g. '0.0.0.0/0', 'VirtualNetwork', 'other-asg') — a category, not raw detail
}

export interface AccessDriftReportV1 {
  status: AccessDriftStatus;
  findings: AccessDriftFindingV1[];
  intendedVersion: number; // the rule-model version the check was run against
  // Whether the rule-container is proven single-box+this-org (drives raw-detail confinement + the apply gate).
  ownershipProven: boolean;
}

// ── The NetSource / dest value type — shared by observed + intended rules (no per-layer re-spelling, design §2) ──
// `any` is a FIRST-CLASS variant (codex MED): the deny-bypass rule's source is the `*`/ALL class, which is NOT the
// same as `cidr:'0.0.0.0/0'` (a CIDR semantic) — the §2.2 per-source-class proof must match ALL explicitly.
export type NetSource =
  | { kind: 'any' } // `*` / ALL — every source class (Azure SecurityRule source '*'; the deny-bypass uses this)
  | { kind: 'cidr'; value: string } // e.g. "0.0.0.0/0" | "203.0.113.0/24" (a CIDR, NOT the ALL class)
  | { kind: 'asg'; ids: string[] } // the RESOLVED ASG resource ids (Azure)
  | { kind: 'sg'; ids: string[] } // AWS security-group ids (UserIdGroupPairs)
  | { kind: 'tag-or-sa'; values: string[] } // GCP network tags / service accounts
  | { kind: 'service-tag'; value: string }; // Azure service tag (e.g. "Internet", "VirtualNetwork", "AzureLoadBalancer")

// The DESTINATION predicate: a rule only counts if it APPLIES to this box's app surface (design §2 ObservedRuleV1).
export type NetDest =
  | { kind: 'any' } // dest '*' / 0.0.0.0/0 — applies to the box
  | { kind: 'cidr'; value: string } // dest CIDR — applies iff it contains the box's private/public IP
  | { kind: 'asg'; ids: string[] } // dest ASG — applies iff the box's NIC is in one of these (Azure)
  | { kind: 'tag-or-sa'; values: string[] }; // GCP target tags / SAs — applies iff the box carries one

export interface ObservedRuleV1 {
  name: string;
  direction: 'inbound' | 'outbound';
  protocol: 'tcp' | 'udp' | 'icmp' | '*';
  port: string; // dest port(s) | range | '*'
  dest: NetDest;
  source: NetSource; // IDENTITY-BEARING — NOT the lossy "(ASG)" literal — so "is THIS the activator's ASG?" is decidable
  access: 'Allow' | 'Deny';
  priority: number; // REQUIRED — the deny-bypass must out-prioritize any stray allow to actually win
}

// RULE-SET-level ownership (the rule-container the apply would mutate) — drives the apply isolation gate (design §5).
// A DISCRIMINATED, PER-CLOUD union (codex HIGH #2). `attachedInstanceCount`/`targetTagExclusive` are `null` when the
// enumeration was forbidden/partial/incomplete (design §3.0.1) — `null` ⇒ blast radius UNPROVEN ⇒ treated as SHARED.
export type RuleSetOwnershipV1 =
  | { cloud: 'azure'; nsgScope: 'nic' | 'subnet' | 'unknown'; nsgManaged: boolean; nsgOrgNonce: string | null }
  | { cloud: 'aws'; sgManaged: boolean; sgOrgNonce: string | null; attachedInstanceCount: number | null }
  | { cloud: 'gcp'; labelManaged: boolean; labelOrgNonce: string | null; targetTagExclusive: boolean | null };

export interface ObservedNetworkV1 {
  hasPublicIp: boolean;
  publicIpCidr: string | null; // the box's own public IP as /32, for the "is the app port open to non-activator?" check
  boxIdentity: { privateIp: string | null; nicAsgIds: string[]; tagsOrSas: string[] }; // re-assert dest applicability
  inbound: ObservedRuleV1[]; // the EFFECTIVE inbound rules (NIC+subnet combined), pre-filtered to rules applying to this box
  ruleSetOwnership: RuleSetOwnershipV1;
  posture: 'exposed' | 'restricted' | 'bastion' | 'unknown'; // reuses computePosture
  providerDefaultRuleNames: string[]; // the cloud's built-in/default effective rules — exempt from foreign-rule (design §2.2.1)
}

// ── The intended lockdown rule-set (the PURE model output) ──────────────────────────────────────────────────────
export interface IntendedRuleV1 {
  purpose: 'app-activator-allow' | 'app-deny-bypass' | 'ssh-allow' | 'mgmt-deny-internet';
  protocol: 'tcp' | 'udp' | '*';
  port: string; // app port(s) | 22 | 3389 (validated — never '*' or a mgmt port for app-*, design §3.1)
  source: NetSource; // the SAME identity-bearing union — activator ASG/SG/tag, the admin CIDR, or `any` for the deny-bypass
  access: 'Allow' | 'Deny'; // AWS allows ONLY 'Allow' (no deny rules) — a 'Deny' purpose is Azure/GCP only
  priority: number | null; // Azure/GCP: Allow-activator BEFORE the Deny-bypass. AWS: `null` (SGs have no priority)
  ownedRuleName: string; // the deterministic OUR-rule name (design §2.1) — the apply touches ONLY rules with this prefix
}

// PROVIDER-DISCRIMINATED enforcement model (codex MAJOR #3): explicit, priority-bearing deny is an Azure/GCP concept;
// AWS SGs are allow-only, default-deny, no priority — so the cloud-neutral model must NOT emit a synthetic AWS deny.
export type EnforcementV1 =
  | { kind: 'explicit-deny'; rules: IntendedRuleV1[] } // Azure NSG / GCP firewall: ordered, priority-bearing
  | {
      kind: 'default-deny-invariant';
      allows: IntendedRuleV1[];
      invariant: 'no-non-activator-ingress-allow-on-app-port'; // AWS SG: anti-bypass PROVEN by the §2.2(b) simulation
    };

export interface IntendedRuleSetV1 {
  accessMode: AccessMode;
  enforcement: EnforcementV1;
  expectsPublicIp: boolean; // public → true; private → false (drift if observed disagrees)
  modelVersion: number; // bumped when the rule model changes — drift is checked against a known version
  guaranteeScope: 'network-reachability'; // key-auth (guest cloud-init) is NOT network-verifiable (design §3 codex MED)
}

// The PURE output of the lockdown model — either a buildable rule-set OR an explicit fail-closed result (codex LOW):
// invalid app ports / a missing activator source / a shared rule-container CANNOT yield a rule-set, and must NEVER
// fall back to a permissive default. A discriminated result, never a half-built ruleSet.
export type IntendedRuleSetResultV1 =
  | { ok: true; ruleSet: IntendedRuleSetV1 }
  | { ok: false; reason: 'invalid-app-ports' | 'activator-not-onboarded' | 'shared-rule-container'; detail: string };

// The activator's network identity, supplied by M7 onboarding (the connector knows its own identity). M10 CONSUMES it.
export type ActivatorSourceV1 =
  | { cloud: 'azure'; asgIds: string[] } // preferred — survives the activator IP rotation
  | { cloud: 'azure'; publicIpCidr: string } // CIDR fallback (fragile — design §4 "activator IP rotation")
  | { cloud: 'aws'; sgIds: string[] }
  | { cloud: 'gcp'; tagsOrSas: string[] };

// The management policy the model uses for public-mode SSH (the admin CIDR is validated; never `/0`).
export interface MgmtPolicyV1 {
  mode: AccessMode;
  adminCidr: string | null; // public-mode SSH source; null → "SSH open" badge (still never emits a /0 allow)
}

// ── The provider seam M10 adds (the §3.6 narrow named seam) — the cloud-neutral DTOs it speaks ──────────────────
// The METHOD-bearing `NetworkControlV1` interface needs the api-side seam types (AccountRefV1/VmLocatorV1), so it
// lives beside the provider seam in the api package (org/mt-access/network-control.port.ts) — the CONTRACTS package
// stays dependency-light (type-only DTOs), exactly as the existing seams (PowerControlV1/CostReaderV1) live api-side.
// `CloudProvider` aliases the existing contracts `EventProvider` — one source, no drift.
import type { EventProvider } from './m5-event-ingestion';
export type CloudProvider = EventProvider; // 'azure' | 'aws' | 'gcp'

/** Per-cloud network capability flags the UI reads to hide/disable a control (design §3 — never a stubbed lie). */
export interface NetworkCapabilitiesV1 {
  cloud: CloudProvider;
  supportsAsgSource: boolean; // Azure yes / AWS via SG-id / GCP via tag
  supportsPrivateMode: boolean; // all three, different infra
  privateInfraKind: 'bastion' | 'ssm' | 'privatelink' | 'iap' | 'psc' | null; // null → "coming soon for <cloud>"
  perBoxIsolationKind: 'nic-nsg' | 'dedicated-sg' | 'unique-tag';
}

/** The private-access infra plan (PURE compute is SAFE; the deploy is GATE-D). */
export interface PrivateAccessPlanV1 {
  infraKind: 'bastion' | 'ssm' | 'privatelink' | 'iap' | 'psc';
  steps: string[]; // ordered, human-readable plan steps (provision before detach — design §4 "mode flip")
  detachPublicIp: boolean;
}
export interface PrivateAccessRefV1 {
  infraKind: string;
  resourceId: string;
}

// ── The typed error taxonomy (design §6 — carries op + ids, sanitized, never collapsed) ─────────────────────────
export type NetworkErrorCategory =
  | 'activator_source_unknown' // no verified activator source for the account
  | 'shared_nsg' // the rule-container's blast radius is not provably single-box+this-org
  | 'nsg_forbidden' // the role lacks network read (observe 403)
  | 'cidr_too_broad' // an admin/source CIDR is `/0`/`*`/Internet
  | 'cross_org_nsg' // a cross-org NSG mutation was attempted
  | 'mode_unsupported_on_cloud' // private mode on a cloud whose private kind isn't realized
  | 'private_infra_unavailable' // the private-infra kind is not available
  | 'apply_not_converged' // a live apply's post-observe didn't match intent
  | 'invalid_app_ports' // the app-port surface is malformed
  | 'gate_d_required' // a live mutator was invoked without the owner GATE-D flag
  | 'cross_org'; // a cross-org id reached a resolver (→ 404)

// ── Events (versioned, async east-west — design §7.4) ───────────────────────────────────────────────────────────
export type AccessEventReason =
  | 'observed' // a real, successful effective-rule read (status is trustworthy)
  | 'observe-forbidden' // role lacks network read → status='unknown', NOT conformant
  | 'observe-unavailable' // transient/timeout → status='unknown'
  | 'shared-rule-container' // cannot prove single-box blast radius → cannot-lock-down
  | 'activator-not-onboarded' // no verified activator source → cannot-lock-down
  | 'invalid-app-ports'; // bad appPorts → invalid-app-ports

export interface AccessModeSetEventV1 {
  type: 'access.mode-set.v1';
  orgId: string;
  accountId: string;
  boxAzureId: string;
  mode: AccessMode;
  setBy: string;
  correlationId: string;
  at: string;
}
export interface AccessDriftDetectedEventV1 {
  type: 'access.drift-detected.v1';
  orgId: string;
  accountId: string;
  boxAzureId: string;
  status: AccessDriftStatus;
  findingKinds: AccessDriftFindingKind[]; // CATEGORY enums only — NO raw NSG/source detail (no cross-org leak, §6)
  intendedVersion: number;
  reason: AccessEventReason;
  correlationId: string;
  at: string;
}
export interface AccessLockdownAppliedEventV1 {
  type: 'access.lockdown-applied.v1';
  orgId: string;
  accountId: string;
  boxAzureId: string;
  converged: boolean; // GATE-D live result — false reported loudly, never a silent "locked down"
  intendedVersion: number;
  correlationId: string;
  at: string;
}
export interface AccessPrivateProvisionedEventV1 {
  type: 'access.private-provisioned.v1';
  orgId: string;
  accountId: string;
  boxAzureId: string;
  infraKind: string;
  correlationId: string;
  at: string;
}
export type AccessEventV1 =
  | AccessModeSetEventV1
  | AccessDriftDetectedEventV1
  | AccessLockdownAppliedEventV1
  | AccessPrivateProvisionedEventV1;

// ── Org-scoped views (the human path — design §7) ───────────────────────────────────────────────────────────────
export interface AccessCostDisclosureV1 {
  // The honest IP/Bastion cost line (DOMAIN §3) — a stopped box is NEVER shown as free.
  line: string;
  hasStaticIpCost: boolean;
}
export interface AccessViewV1 {
  boxAzureId: string;
  accessMode: AccessMode;
  appPorts: number[];
  mgmtAccess: MgmtAccessKind;
  // The drift trust signal — the REAL verdict from the last observe, or a candid "not checked yet" (design §7.1).
  drift: { status: AccessDriftStatus | 'not-checked'; observedAt: string | null; intendedVersion: number | null } ;
  cost: AccessCostDisclosureV1;
  capabilities: NetworkCapabilitiesV1;
  // Raw rule detail is served ONLY when the container is proven single-box+this-org AND role is operator+ (§7.2).
  ruleDetailAvailable: boolean;
}

export interface SetAccessModeInputV1 {
  mode: AccessMode;
  appPorts?: number[];
  mgmtAccess?: MgmtAccessKind;
}
export interface SetAccessDefaultsInputV1 {
  defaultAccessMode: AccessMode;
  activatorSource?: ActivatorSourceV1;
  adminCidr?: string | null;
}
export interface LockdownPlanV1 {
  boxAzureId: string;
  result: IntendedRuleSetResultV1;
  intendedVersion: number | null;
}
export interface PrivatePlanV1 {
  boxAzureId: string;
  plan: PrivateAccessPlanV1 | null;
  unavailableReason: 'mode_unsupported_on_cloud' | null;
}
