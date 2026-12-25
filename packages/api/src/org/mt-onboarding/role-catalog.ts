/**
 * PURE domain (§3.6) — the golden-pinned least-privilege role catalog per cloud × tier (design §4 / §5 A5, A7).
 *
 * DOMAIN §7 calls the per-capability RBAC matrix an explicit UNBUILT gap; this module fills it with a golden-file
 * role document per (provider, tier). The documents below are the least-priv SHAPE, golden-pinned at BUILD and
 * string-confirmed at GATE-B (Q3) against live clouds — NOT claimed "EXACT" until that confirm (design §4 header).
 *
 * Two security invariants this module GUARANTEES by construction (asserted by the golden-file tests, A5/A7):
 *   - NO forbidden action: never terminate/delete, never IAM-admin / role-assignment, never Owner/Contributor at
 *     account scope, never data-disk/snapshot/data read. A drift that adds one FAILS the golden test (A5).
 *   - DNS-FREE: no tier on any cloud carries a DNS / zone / `_acme-challenge` permission — the per-domain,
 *     post-verification DNS delegation is M8's, never M7's (design §0/§5 A7). A drift that adds DNS FAILS the test.
 *
 * The role JSON is also the input to the permission checker's golden-digest compare (`policyConformsToPinnedDigest`,
 * design §4.5): the granted policy's statements outside this golden set ⇒ `excessive`.
 */
import type { OnboardingProvider, OnboardingTier } from '../../../../contracts/src/m7-onboarding';
import { NAME_GENERATIONS, OWNERSHIP_NAMES, type NameGeneration } from '../../azure/ownership-names';
import { requiredCapability } from '../../../../contracts/src/azure-permission-model';

/** A single least-priv statement — the cloud-agnostic shape the catalog + the golden digest both speak. */
export interface RoleStatement {
  actions: string[];
  /** A coarse resource/scope marker (the EXACT ARN/RG/project scope is GATE-B-confirmed — design §4 header). */
  scope: string;
  /** The tag/condition gate (AWS double-condition + tag-key restriction; Azure RG-scope; GCP label gate). */
  condition?: string;
}
export interface RolePolicyDoc {
  provider: OnboardingProvider;
  tier: OnboardingTier;
  statements: RoleStatement[];
}

// ── Forbidden actions — the deny-list the golden test asserts is ABSENT from EVERY document (A5) ──────────────────
export const FORBIDDEN_ACTION_SUBSTRINGS: readonly string[] = [
  // never destroy
  'TerminateInstances', 'DeleteVolume', 'DeleteSnapshot', 'virtualMachines/delete', 'instances.delete', 'disks.delete',
  // never IAM-admin / role assignment (can't widen its own scope). REFINED 2026-07-26 (capability-mgmt §15R F1,
  // owner-approved): the Authorization namespace is no longer forbidden WHOLESALE — every Authorization WRITE /
  // escalation stays forbidden (below), but the READ `Microsoft.Authorization/*/read` is ALLOWED so the checkAccess
  // write-verification probe can self-query the SP's effective access. A read cannot widen scope, so the deny-list's
  // "can't widen its own scope" intent is preserved.
  'iam:CreateRole', 'iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:PassRole',
  'Microsoft.Authorization/roleAssignments/write', 'Microsoft.Authorization/roleAssignments/delete',
  'Microsoft.Authorization/roleDefinitions/write', 'Microsoft.Authorization/roleDefinitions/delete',
  'Microsoft.Authorization/denyAssignments/write', 'Microsoft.Authorization/elevateAccess/action',
  'iam.serviceAccounts.setIamPolicy', 'resourcemanager.projects.setIamPolicy',
  'iam.roles.create',
  // never account-scope owner/contributor
  'Owner', 'Contributor', 'resourcemanager.projects.delete',
  // never read customer data
  'GetObject', 's3:', 'storage.objects.get', 'blob',
];
/** DNS / cert-primitive substrings — A7: M7 grants NO DNS at any tier (M8 owns post-verification DNS delegation). */
export const DNS_ACTION_SUBSTRINGS: readonly string[] = [
  'dns', 'DNS', 'route53', 'Route53', 'zone', 'Zone', '_acme-challenge', 'acme', 'dnsZones', 'ChangeResourceRecordSets',
];

// ── The golden documents (least-priv SHAPE, golden-pinned at build; exact strings GATE-B Q3) ──────────────────────
// The conditions name the marks of the connection's own generation; the action strings are the same in both.
const awsOwned = (generation: NameGeneration): string => {
  const n = OWNERSHIP_NAMES[generation];
  return `${n.managedBy}=${n.managedValue} AND ${n.owner}=<nonce>`;
};

// Per-cloud builders. A tier's document is its own statements PLUS every lower tier's (additive ladder, design §4.0).

const AWS_READONLY: RoleStatement[] = [
  { actions: ['ec2:DescribeInstances'], scope: '*' },
  { actions: ['ce:GetCostAndUsage'], scope: '*' },
];
const awsPower = (generation: NameGeneration): RoleStatement[] => [
  // DOUBLE-conditioned: managedBy AND the org's spotOrg nonce (A5b) — managedBy-alone is NOT isolation
  { actions: ['ec2:StartInstances', 'ec2:StopInstances'], scope: '*', condition: awsOwned(generation) },
  // tag write restricted to override-intent keys via aws:TagKeys — CANNOT touch managedBy/spotOrg (claim/release guard, A5b)
  { actions: ['ec2:CreateTags', 'ec2:DeleteTags'], scope: '*', condition: `${awsOwned(generation)} AND aws:TagKeys IN [manualOverride,manualOverrideUntil,manualOverrideMeta]` },
];
const awsActivator = (generation: NameGeneration): RoleStatement[] => [
  // read/consume ONLY on the install-created channel (the rule/target is created by the INSTALL IaC, NOT the runtime role — A/codex2 MAJOR-2)
  { actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'], scope: '<install-created-queue>', condition: awsOwned(generation) },
];

const GCP_READONLY: RoleStatement[] = [
  { actions: ['compute.instances.get', 'compute.instances.list'], scope: 'project:<projectId>' },
  // the BigQuery billing-export grant is SEPARATE (m4-gcp §4.2), on the export project which may differ
  { actions: ['bigquery.datasets.get', 'bigquery.jobs.create'], scope: 'project:<billingExportProjectId>' },
];
const GCP_POWER: RoleStatement[] = [
  // project-scope (GCP IAM cannot condition on labels) — isolation is the app-side vmBelongsToOrgAccount gate (A5d)
  { actions: ['compute.instances.start', 'compute.instances.stop'], scope: 'project:<projectId>', condition: 'app-side label gate vmBelongsToOrgAccount' },
];
const GCP_ACTIVATOR: RoleStatement[] = [
  // PUSH+OIDC needs NO pubsub.subscriber; the read/consume grant only for the pull variant (m4-gcp §4.2)
  { actions: ['pubsub.subscriptions.consume'], scope: 'subscription:<install-created-sub>' },
];

// A4 (GAP-CONN 2026-07-19): the Azure statements DERIVE from the canonical permission model
// (contracts/azure-permission-model.ts) — one source for "what does the app need". The scope marker maps the
// model's scopeLevel: 'rg' → rg:<managedRG>, 'subscription' → sub:<subscription> (billed cost is
// SUBSCRIPTION-level — the earlier rg-scoped cost pin contradicted the wizard and Cost Management reality).
const azureScope = (key: Parameters<typeof requiredCapability>[0]): string =>
  requiredCapability(key).scopeLevel === 'subscription' ? 'sub:<subscription>' : 'rg:<managedRG>';
const AZURE_READONLY: RoleStatement[] = [
  { actions: [...requiredCapability('observe').actions], scope: azureScope('observe') },
  { actions: [...requiredCapability('cost-billed').actions], scope: azureScope('cost-billed') },
];
const azurePower = (generation: NameGeneration): RoleStatement[] => {
  const power = requiredCapability('power');
  const tagWrite = 'Microsoft.Resources/tags/write';
  return [
    { actions: power.actions.filter((a) => a !== tagWrite), scope: azureScope('power') },
    // tags/write SCOPED to the managed RG only; the role carries NO Microsoft.Authorization/* (A5c claim/release guard)
    { actions: [tagWrite], scope: azureScope('power'), condition: 'vendor-code emits only manualOverride* keys; managedBy/' + OWNERSHIP_NAMES[generation].owner + ' via Azure-Policy deny' },
  ];
};
const AZURE_ACTIVATOR: RoleStatement[] = [
  // CORRECTION (codex 2026-07-23): the STANDING activator tier carries NO EventGrid action at all — the
  // running app receives webhook PUSHES (no Azure RBAC needed), and the install-time subscription/topic
  // writes belong to the one-time installer identity, never to a standing role (the earlier `systemTopics/read`
  // was modeled on a runtime read the code never performs). Activator therefore adds nothing over power on Azure.
];

type Catalog = Record<OnboardingProvider, Record<OnboardingTier, RoleStatement[]>>;
const catalogFor = (generation: NameGeneration): Catalog => ({
  aws: {
    readonly: AWS_READONLY,
    power: [...AWS_READONLY, ...awsPower(generation)],
    activator: [...AWS_READONLY, ...awsPower(generation), ...awsActivator(generation)],
  },
  gcp: {
    readonly: GCP_READONLY,
    power: [...GCP_READONLY, ...GCP_POWER],
    activator: [...GCP_READONLY, ...GCP_POWER, ...GCP_ACTIVATOR],
  },
  azure: {
    readonly: AZURE_READONLY,
    power: [...AZURE_READONLY, ...azurePower(generation)],
    activator: [...AZURE_READONLY, ...azurePower(generation), ...AZURE_ACTIVATOR],
  },
});
const CATALOG = Object.fromEntries(NAME_GENERATIONS.map((g) => [g, catalogFor(g)])) as Record<NameGeneration, Catalog>;

/** The golden least-priv role document for one (provider, tier). The single source the plan + the digest read. */
export function rolePolicyFor(provider: OnboardingProvider, tier: OnboardingTier, generation: NameGeneration): RolePolicyDoc {
  // DEEP copy (actions array too) so a caller mutating the returned doc can never poison the golden catalog.
  return { provider, tier, statements: CATALOG[generation][provider][tier].map((s) => ({ ...s, actions: [...s.actions] })) };
}

/**
 * Every distinct action string a tier's golden document grants (the "expected present" set for the dry probe). The
 * generation changes only the conditions, never the actions, so any generation gives the same list.
 */
export function expectedActions(provider: OnboardingProvider, tier: OnboardingTier): string[] {
  const seen = new Set<string>();
  for (const s of CATALOG[1][provider][tier]) for (const a of s.actions) seen.add(a);
  return [...seen];
}

/**
 * True iff `action` is on the deny-list (A5). CASE-INSENSITIVE (impl review: `policyAssignments/Write` casing must
 * not slip through). The Authorization namespace has a CATCH-ALL rule (capability-mgmt §15R F1 hardening): EVERY
 * `Microsoft.Authorization/*` action is forbidden EXCEPT one ending exactly in `/read` — so the checkAccess READ is
 * allowed while every Authorization write/escalation (roleAssignments/policyAssignments/denyAssignments/elevateAccess
 * /… any current or FUTURE Authorization mutation) stays forbidden, not just the six we enumerated. A wildcard
 * `Microsoft.Authorization/*` (not ending in `/read`) is also forbidden (it would include writes).
 */
export function isForbiddenAction(action: string): boolean {
  const a = action.toLowerCase();
  if (a.startsWith('microsoft.authorization/')) {
    return !a.endsWith('/read'); // allow ONLY the read; forbid every other Authorization action (incl. `*`)
  }
  return FORBIDDEN_ACTION_SUBSTRINGS.some((f) => a.includes(f.toLowerCase()));
}

/** True iff `action` is a DNS / cert primitive (A7) — must NEVER appear in any M7 role. */
export function isDnsAction(action: string): boolean {
  return DNS_ACTION_SUBSTRINGS.some((d) => action.includes(d));
}
