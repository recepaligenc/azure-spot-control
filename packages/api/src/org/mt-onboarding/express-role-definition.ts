import { createHash } from 'node:crypto';
import {
  EXPRESS_MACHINE_BUNDLES, EXPRESS_SUBSCRIPTION_BUNDLES, expressRoleActions,
} from '../../../../contracts/src/express-manifest';
import type { AzureCapabilityBundleKey } from '../../../../contracts/src/azure-permission-model';
import { INSTALLED_NAMES, type NameGeneration } from '../../azure/ownership-names';

/**
 * PURE (§3.6) — the roles we ask a customer's administrator to grant us, and the assignments that carry them.
 *
 * GRANT-1 (approved 2026-10-08, `design/OAUTH-EXPRESS-CONNECT-DESIGN.md` top section): the action lists are COMPUTED
 * from the express permission manifest (`packages/contracts/src/express-manifest.ts`), which names capability
 * bundles from the canonical model (`azure-permission-model.ts`). Before GRANT-1 they were hand-written here, apart
 * from the model and from the code's Azure calls, and the three drifted: the 11-action role could not create a box,
 * could not delete one (no lock read, no disk/network delete) and lacked the tag write that start/stop performs.
 *
 * Still true from D5 (`D5=B; SCOPE=RG`, 2026-09-10): a role WE author, at the resource group the customer picks; a
 * SEPARATE subscription role that reads (cost, catalog, activity, provider status). New since GRANT-1, each stated
 * so a reviewer can object to it specifically:
 *  · the machine role holds disk, snapshot and network writes and deletes inside the group (create, delete, NSG
 *    rules, Bastion) — Azure cannot limit those deletes to resources the app created; the app's provenance checks do;
 *  · the subscription role holds ONE non-read action, the spot placement score (owner answer SCORE=INCLUDE);
 *  · the machine role is granted at a resource group only (owner answer SCOPE=RG).
 * Still absent: Run Command and extensions (RUNCOMMAND=HAYIR), any Authorization write, the Authorization read
 * wildcard (D2=SELF), quota writes, and any `*`.
 */

/** The current (manifest v2) machine role: computed from the manifest's resource-group bundles. */
export const EXPRESS_MACHINE_ACTIONS: readonly string[] = expressRoleActions(EXPRESS_MACHINE_BUNDLES);

/** Nothing is granted through this role that grants anything further. Stated as data so a test can assert it. */
export const EXPRESS_ROLE_NOT_ACTIONS: readonly string[] = [];

/** The current (manifest v2) subscription role: computed from the manifest's subscription bundles. */
export const EXPRESS_SUBSCRIPTION_ACTIONS: readonly string[] = expressRoleActions(EXPRESS_SUBSCRIPTION_BUNDLES);

/**
 * FROZEN — what express wrote before GRANT-1 (manifest v1). Never written again. Kept because older accounts still
 * hold these roles (the app never deletes a role it assigned) and the result screen states what they still grant
 * beyond v2 (`retainedBeyondCurrent`).
 */
export const EXPRESS_V1_MACHINE_ACTIONS: readonly string[] = [
  'Microsoft.Compute/virtualMachines/read',
  'Microsoft.Compute/virtualMachines/start/action',
  'Microsoft.Compute/virtualMachines/deallocate/action',
  'Microsoft.Compute/virtualMachines/write',
  'Microsoft.Compute/virtualMachines/delete',
  'Microsoft.Compute/virtualMachines/redeploy/action',
  'Microsoft.Compute/virtualMachines/reimage/action',
  'Microsoft.Compute/disks/read',
  'Microsoft.Network/publicIPAddresses/read',
  'Microsoft.Network/networkInterfaces/read',
  'Microsoft.Resources/subscriptions/resourceGroups/read',
];
export const EXPRESS_V1_COST_ACTIONS: readonly string[] = [
  'Microsoft.CostManagement/query/read',
  'Microsoft.Consumption/usageDetails/read',
  'Microsoft.Compute/locations/usages/read',
];

/**
 * GRANT-1 W4 — the bundles an express account on manifest v1 CERTAINLY cannot use, each for a reason that does not
 * depend on how Azure resolves an action string. Deliberately NOT computed as "required actions ⊄ v1 actions": Azure
 * authorises some operations through more than one action (a resource's own write also authorises tagging it), so a
 * string-subset test would report `power` and `observe` missing on v1 accounts that do work — and the reconcile
 * worker reads the same status, so that false "missing" would stop scale-to-zero. Only certainties are listed.
 */
export const EXPRESS_V1_CANNOT: Readonly<Partial<Record<AzureCapabilityBundleKey, string>>> = {
  create: 'creating a box writes a virtual network, network card, public IP and security group; the v1 role has no network write',
  governance: 'adopting stamps tags on the disks (a disk write) and the public IP (a public-IP write); the v1 role has neither',
};
// Only bundles the capability status SURFACES belong here (a kept test pins it), so every entry is observable. The
// other v1 gaps — snapshots, Bastion, NSG rules, the delete's lock read, the size/region catalog, provider status —
// are not per-capability rows; an account still on v1 is told so as a whole ("Permissions need updating",
// `express-account-status.ts`), which is how those gaps reach the operator.

/** The manifest version an express account demonstrably holds: the recorded one when bound to the current credential. */
export function installedExpressManifest(a: { expressManifest?: { version: number; credentialGeneration: number } | null; credentialGeneration?: number | null }): number {
  const m = a.expressManifest;
  return m && m.credentialGeneration === (a.credentialGeneration ?? null) ? m.version : 1;
}

/** Actions an older (v1) grant still holds that the current manifest does not — shown, never silently kept. */
export function retainedBeyondCurrent(): string[] {
  const current = new Set([...EXPRESS_MACHINE_ACTIONS, ...EXPRESS_SUBSCRIPTION_ACTIONS]);
  return [...new Set([...EXPRESS_V1_MACHINE_ACTIONS, ...EXPRESS_V1_COST_ACTIONS])].filter((a) => !current.has(a)).sort();
}

/** The subscription read role (manifest v2, role name v3). READ-ONLY except the placement score — see its test. */
export function expressCostRoleDefinition(subscriptionId: string, names: NameGeneration): RoleDefinitionSpec {
  const brand = INSTALLED_NAMES[names].azureRoleBrand;
  const scope = `/subscriptions/${subscriptionId}`;
  return {
    // A new name derives a new role/assignment ID. Never widen a shared older role in place: the `cost reader v2`
    // role stays exactly as an administrator approved it.
    roleName: `${brand} reader v3 ${scopeTag(scope)}`,
    description:
      `Lets ${brand} read this subscription's billed costs, machine sizes, regions, quota usage, activity log `
      + 'and resource provider status, and ask Azure to score spot capacity. It cannot see, start, stop or change '
      + 'any machine.',
    actions: EXPRESS_SUBSCRIPTION_ACTIONS,
    notActions: [],
    assignableScopes: [scope],
  };
}

/** FROZEN v1 cost role identity — never written again; kept so its name and assignment id stay derivable. */
export function expressCostRoleDefinitionV1(subscriptionId: string): RoleDefinitionSpec {
  const scope = `/subscriptions/${subscriptionId}`;
  return {
    roleName: `Spot Gatekeeper cost reader v2 ${scopeTag(scope)}`,
    description:
      'Lets Spot Gatekeeper read this subscription\'s billed costs and quota limits. It cannot see, start, stop '
      + 'or change any machine.',
    actions: EXPRESS_V1_COST_ACTIONS,
    notActions: [],
    assignableScopes: [scope],
  };
}

export interface RoleDefinitionSpec {
  roleName: string;
  description: string;
  actions: readonly string[];
  notActions: readonly string[];
  assignableScopes: readonly string[];
}

/** Thrown when a manifest-v2 machine grant is asked for at anything but a resource group (owner answer SCOPE=RG). */
export class ExpressScopeRefused extends Error {
  constructor() {
    super('This connection grants machine access inside one resource group only. An account connected to a whole '
      + 'subscription keeps its earlier, smaller role; to use the current permissions, connect again and choose a '
      + 'resource group.');
    this.name = 'ExpressScopeRefused';
  }
}

/**
 * The machine role definition (manifest v2) for one resource group. `names` chooses only the brand words, never the
 * actions or the role version.
 *
 * `assignableScopes` is the SAME scope it will be assigned at, deliberately. A definition assignable across the
 * subscription while assigned to one group would leave behind an artifact that a future administrator could
 * attach anywhere — a wider permission than the customer agreed to, sitting in their directory with our name on
 * it.
 */
export function expressRoleDefinition(scope: string, names: NameGeneration): RoleDefinitionSpec {
  if (!isResourceGroupScope(scope)) throw new ExpressScopeRefused();
  const brand = INSTALLED_NAMES[names].azureRoleBrand;
  return {
    /**
     * TENANT-UNIQUE, which the readable part alone is not.
     *
     * Azure requires a custom role's name to be unique within a directory, and "Spot Gatekeeper v2 (rg-prod)" is
     * not: two subscriptions in one tenant can each hold an `rg-prod` (independent review, 2026-09-10). The scope
     * digest makes it unique while the readable part keeps it meaningful to the administrator who reads the list.
     * The `v2` derives a NEW definition and assignment id, so the older role is never edited in place.
     */
    roleName: `${brand} v2 (${shortScope(scope)}) ${scopeTag(scope)}`,
    description:
      `Lets ${brand} create, start, stop, maintain and delete the virtual machines in this resource group, `
      + 'with their disks, snapshots and network resources, and read the locks on them. Azure lets this role delete '
      + 'such resources anywhere in the group; the app only deletes what it created. It grants no other access.',
    actions: EXPRESS_MACHINE_ACTIONS,
    notActions: EXPRESS_ROLE_NOT_ACTIONS,
    assignableScopes: [scope],
  };
}

/** FROZEN v1 machine role identity — never written again; kept so its name and assignment id stay derivable. */
export function expressRoleDefinitionV1(scope: string): RoleDefinitionSpec {
  return {
    roleName: `Spot Gatekeeper (${shortScope(scope)}) ${scopeTag(scope)}`,
    description:
      'Lets Spot Gatekeeper start, stop and manage the virtual machines in this scope, and read their disk and '
      + 'network details for cost reporting. It grants no other access.',
    actions: EXPRESS_V1_MACHINE_ACTIONS,
    notActions: EXPRESS_ROLE_NOT_ACTIONS,
    assignableScopes: [scope],
  };
}

/**
 * The scope an assignment is written at.
 *
 * A resource group unless the customer explicitly chose their whole subscription. Getting this backwards is not a
 * small mistake: a subscription-wide assignment reaches every box the customer has, including ones this product
 * was never meant to see.
 */
export function grantScope(subscriptionId: string, resourceGroup: string | null): string {
  const base = `/subscriptions/${subscriptionId}`;
  return resourceGroup ? `${base}/resourceGroups/${resourceGroup}` : base;
}

/** True when this scope covers a whole subscription — the case that deserves saying out loud in an audit row. */
export function isSubscriptionWide(scope: string): boolean {
  return /^\/subscriptions\/[^/]+$/.test(scope.trim());
}

/** True only for `/subscriptions/{id}/resourceGroups/{name}` — the one scope a manifest-v2 machine grant accepts. */
export function isResourceGroupScope(scope: string): boolean {
  return /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+$/i.test(scope.trim());
}

/**
 * A short, human label for the role's name. Azure role names are visible to the customer's administrators, so
 * "Spot Gatekeeper (rg-prod)" tells them what it is and where it applies at a glance.
 */
/** A short, stable digest of the exact scope — the part that makes the role name unique in a directory. */
function scopeTag(scope: string): string {
  return createHash('sha256').update(scope.trim().toLowerCase()).digest('hex').slice(0, 8);
}

function shortScope(scope: string): string {
  const rg = /\/resourceGroups\/([^/]+)/i.exec(scope);
  if (rg) return rg[1];
  const sub = /^\/subscriptions\/([^/]+)$/.exec(scope.trim());
  return sub ? 'subscription' : 'scope';
}
