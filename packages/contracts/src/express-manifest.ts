import { requiredCapability, type AzureCapabilityBundleKey } from './azure-permission-model';

/**
 * GRANT-1 (approved 2026-10-08, `design/OAUTH-EXPRESS-CONNECT-DESIGN.md` top section) — what the EXPRESS connection
 * grants, as an explicit, reviewed list of capability bundles. It is NOT "every action the code calls": the call
 * inventory proves each Azure call maps to SOME bundle, and this manifest decides which bundles express grants. A
 * bundle left out is a feature that is visibly unavailable on express accounts, never a silent failure.
 *
 * The role action arrays are COMPUTED from this list (`expressRoleActions`); nothing else may hand-write them.
 */
export const EXPRESS_MANIFEST_VERSION = 2 as const;

/** At the resource group the administrator picks (owner answer SCOPE=RG: never the whole subscription for v2). */
export const EXPRESS_MACHINE_BUNDLES = [
  'observe', 'power', 'create', 'maintain', 'snapshots', 'network', 'bastion', 'governance', 'safety-reads',
] as const satisfies readonly AzureCapabilityBundleKey[];

/** At the subscription, read-only except the one scoring action the owner accepted (SCORE=INCLUDE). */
export const EXPRESS_SUBSCRIPTION_BUNDLES = [
  'cost-billed', 'catalog', 'monitoring', 'provider-status',
] as const satisfies readonly AzureCapabilityBundleKey[];

/** Bundles express deliberately does NOT grant, each with the reason shown to whoever asks. */
export const EXPRESS_EXCLUDED_BUNDLES: Readonly<Partial<Record<AzureCapabilityBundleKey, string>>> = {
  'run-command': 'Running code inside a machine is not part of this connection (owner decision RUNCOMMAND=HAYIR).',
  'operation-evidence': 'Regional operation-status reads may need subscription scope. They are not added to existing grants automatically; without an accepted permission decision, unsupported recovery stays unresolved.',
  'quota-request': 'A quota request writes at subscription scope; this connection keeps the subscription read-only. Request more quota in the Azure portal.',
  introspect: 'The connection does not ask to read all authorization data (owner decision D2=SELF).',
  events: 'Event Grid setup is an install-time step, not a standing permission.',
  'boot-diagnostics': 'Reading a machine\'s boot log is not added to existing grants automatically; without it the boot log says Azure refused the read.',
};

/** Providers registered with the ADMINISTRATOR's token when not registered — the namespaces the machine role writes. */
export const EXPRESS_PROVIDER_NAMESPACES = ['Microsoft.Compute', 'Microsoft.Network'] as const;

export type ExpressMachineBundle = (typeof EXPRESS_MACHINE_BUNDLES)[number];
export type ExpressSubscriptionBundle = (typeof EXPRESS_SUBSCRIPTION_BUNDLES)[number];

/** Sorted, de-duplicated union of the bundles' actions — the ONLY way the express role arrays are produced. */
export function expressRoleActions(bundles: readonly AzureCapabilityBundleKey[]): string[] {
  return [...new Set(bundles.flatMap((key) => [...requiredCapability(key).actions]))].sort();
}

/**
 * What the administrator reads in the preview, one plain line per granted bundle. A two-way parity test pins it to
 * the manifest: every granted bundle has a line, and every line belongs to a granted bundle.
 */
export const EXPRESS_BUNDLE_LINES: Readonly<Record<ExpressMachineBundle | ExpressSubscriptionBundle, string>> = {
  observe: 'See the machines in the resource group and whether they are running.',
  power: 'Start and stop machines, and write the app\'s own schedule and override tags.',
  create: 'Create machines and their disks, and delete them.',
  maintain: 'Redeploy, reimage and resize machines, and change a spot machine\'s maximum price.',
  snapshots: 'Take, list, restore and delete disk snapshots.',
  network: 'Create and delete the virtual network, network cards, public IP addresses and network security groups machines use, and change their rules.',
  bastion: 'Set up Azure Bastion for a machine without a public IP (billed by the hour, about $140 a month; asks first). The app cannot delete a Bastion: remove it in Azure.',
  governance: 'Mark an existing machine, its disks and its public IP as managed by this app.',
  'safety-reads': 'Read management locks and deny assignments, so a delete can stop before it starts.',
  'cost-billed': 'Read this subscription\'s billed costs.',
  catalog: 'Read the subscription\'s machine sizes, regions and quota usage, and ask Azure to score spot capacity.',
  monitoring: 'Read the subscription\'s activity log (evictions and other events).',
  'provider-status': 'Read whether resource providers are registered.',
};
