/**
 * GAP-CONN A4 — the CANONICAL Azure permission model, in TWO deliberately distinct concepts (codex r1:
 * one concept cannot answer both questions truthfully):
 *
 *  - REQUIRED capability (`RequiredCapabilityV1`): the MINIMAL action set the app NEEDS for one capability
 *    bundle, at which scope level, and how honestly we can PROVE it today. "What does the app need?"
 *  - ASSIGNED role (`CONNECT_GRANT_ROLES` in index.ts, extended with `coversBundles`): the BUILT-IN Azure
 *    role our grant flow instructs the operator to assign. "What does the operator grant?" A built-in role
 *    always grants MORE than the required set (`grantsBeyondRequired`), so no test may pretend
 *    role-name ≡ action-set — the parity suites map each concept to its own consumers.
 *
 * Consumers (kept parity tests cite this module as the single source):
 *  - api `org/mt-onboarding/role-catalog.ts` — the WIF tier documents DERIVE their Azure statements here.
 *  - web `GrantStepsV1` / wizard grant commands / Permissions screen — required-permission TEXT from
 *    RequiredCapabilityV1; grant COMMANDS from the assigned-role canon.
 *  - docs/AZURE-RBAC-CREATE.md — the create/network bundles' separate, owner-granted role document.
 *
 * SCOPE truth fixed here (the A4 trigger): billed-cost queries need SUBSCRIPTION-scope Cost Management
 * access — the earlier catalog pinned it at RG scope, contradicting the wizard. `cost-billed` is
 * subscription-level by definition now; RG-level cost filtering alone cannot serve subscriptionTotal.
 *
 * Exact live Azure action-string validation remains GATE-B/D (owner cloud) — this module fixes INTERNAL
 * consistency; it does not claim live-confirmed strings.
 */

export type AzureCapabilityBundleKey = 'observe' | 'cost-billed' | 'power' | 'events' | 'create' | 'network' | 'monitoring' | 'run-command' | 'introspect' | 'governance'
  | 'maintain' | 'snapshots' | 'bastion' | 'catalog' | 'safety-reads' | 'provider-status' | 'quota-request' | 'operation-evidence'
  | 'boot-diagnostics';

export interface RequiredCapabilityV1 {
  key: AzureCapabilityBundleKey;
  title: string;
  /** The minimal Azure actions the app actually calls for this bundle (least-priv SHAPE, GATE-B confirm pending). */
  actions: readonly string[];
  /** The scope LEVEL the grant must cover: 'rg' = the managed resource group suffices; 'subscription' = RG is NOT enough. */
  scopeLevel: 'rg' | 'subscription';
  /**
   * How the app can HONESTLY evidence the grant today: 'live-probe' = a real read exercises it (inventory /
   * cost / activity probes); 'declared-only' = no non-mutating probe exists — the operator's declaration is
   * recorded and rendered DISTINCTLY from live-proven green (never conflated).
   */
  provableBy: 'live-probe' | 'declared-only';
  /**
   * The connect-flow built-in role (CONNECT_GRANT_ROLES.roleKey) whose assignment covers this bundle;
   * null = covered by a SEPARATE owner-granted role document (the onboarding tier role / the create-role doc),
   * explicitly OUTSIDE the connect grant ladder.
   */
  coveredByRoleKey: 'vmc' | 'cmr' | 'netc' | 'monreader' | null;
  /** Why the bundle exists / what breaks without it — the UI's consequence text derives from this. */
  note: string;
}

export const AZURE_REQUIRED_CAPABILITIES: readonly RequiredCapabilityV1[] = [
  {
    key: 'observe',
    title: 'See VMs (inventory + power state)',
    // The resource group read is the scope itself (the express v1 role held it; no call site reads the group today —
    // kept because creating into a group a role cannot even read is a failure mode not worth discovering live).
    actions: ['Microsoft.Compute/virtualMachines/read', 'Microsoft.Compute/virtualMachines/instanceView/read',
      'Microsoft.Resources/subscriptions/resourceGroups/read'],
    scopeLevel: 'rg',
    provableBy: 'live-probe', // VM list proves read only; instanceView needs its own scoped evidence
    coveredByRoleKey: 'vmc',
    note: 'Without it nothing renders: fleet lists, box detail, unmanaged discovery all read VMs.',
  },
  {
    key: 'cost-billed',
    title: 'Billed spend (Cost Management actuals)',
    actions: ['Microsoft.CostManagement/query/read'],
    scopeLevel: 'subscription', // an RG grant is NOT enough — subscriptionTotal/month queries are subscription-level
    provableBy: 'live-probe', // the cost verify check runs a real bounded query
    coveredByRoleKey: 'cmr',
    note: 'Without it billed actuals degrade to a disclosed "forbidden" reason; live estimates still work.',
  },
  {
    key: 'power',
    title: 'Start / deallocate + override tags',
    actions: [
      'Microsoft.Compute/virtualMachines/start/action',
      'Microsoft.Compute/virtualMachines/deallocate/action',
      'Microsoft.Resources/tags/write',
    ],
    scopeLevel: 'rg',
    // no non-mutating probe can exercise start/stop — presence is inferred from the assigned role, recorded
    // as declared; the first real converge is the honest proof (A4: usability-probe ≠ role proof).
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc',
    note: 'The scale-to-zero core: the worker converges power and writes ONLY manual-override/schedule tag keys.',
  },
  {
    key: 'governance',
    title: 'Adopt / stamp org-ownership tags (VM + disks + public IP)',
    // DERIVED FROM THE REAL CALL SITES, not hand-listed (design §8's rule, applied to §6b.1's new bundle):
    // MtGovernanceService.adopt → compute.claimUnmanagedVm (VM tags) · disk.stampOrgOnVmDisks (disk tags) ·
    // compute.getPrimaryNicId (NIC read) → network.stampOrgOnPublicIp (public-IP tags).
    actions: [
      'Microsoft.Resources/tags/write', // the VM leg goes through the Tags API
      'Microsoft.Compute/virtualMachines/read',
      'Microsoft.Compute/disks/read',
      'Microsoft.Compute/disks/write', // stampOrgOnVmDisks calls disks.beginUpdateAndWait — a resource UPDATE, not a Tags-API write
      'Microsoft.Network/networkInterfaces/read',
      'Microsoft.Network/publicIPAddresses/read',
    ],
    scopeLevel: 'rg', // the tagged resources live in the resource group; subscription scope would be wider than the work
    // No FUNCTIONAL read-probe exists — nothing proves a tag write without performing one. `checkAccess` still
    // applies as a live AUTHORIZATION probe (§15R); the two are different axes (§6b.1).
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc',
    note:
      'Its OWN capability (owner decision 2026-07-27, §6b.1) rather than folded into `power` or `create+network`: ' +
      'tag hygiene is neither "may start and stop machines" nor "may build infrastructure", so folding it in would ' +
      'give the operator a switch with a side effect they did not ask for. Note the ACTION overlaps `power` ' +
      '(both write tags) while the CAPABILITY does not — the bundle is what an operator switches off as a unit. ' +
      'SCOPE CORRECTION (codex, 2026-07-27): adopt also stamps the PUBLIC IP, and that is a publicIPAddresses WRITE ' +
      'which Virtual Machine Contributor does NOT include (it grants PIP read/join only). The first version listed ' +
      'the PIP write here under coveredByRoleKey vmc, which was simply false. The PIP leg therefore rides the ' +
      'EXISTING `network` bundle (Network Contributor) — the same two-role split `create` and `network` already use ' +
      'rather than a bundle pretending one role covers it. Adopt is a multi-capability operation: governance for ' +
      'the VM and its disks, network for the public IP.',
  },
  {
    key: 'events',
    title: 'Spot eviction webhook INSTALL (Event Grid — install-time IaC, never a standing grant)',
    // CORRECTION (codex 2026-07-23, AZURE-RBAC-MATRIX): the running api never reads systemTopics — eviction
    // events arrive as Event Grid webhook PUSHES (receiving needs no Azure RBAC at all). The Azure-side need
    // is the INSTALLER's, one-time: create the event subscription (+ the system topic where absent).
    actions: ['Microsoft.EventGrid/eventSubscriptions/write', 'Microsoft.EventGrid/systemTopics/write'],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: null, // install-time IaC only — NEVER part of any standing tier/connect role
    note: 'Install-time only: the org identity used for the one-time webhook install needs these; the STANDING connection needs nothing for events (webhook pushes authenticate at our edge).',
  },
  {
    key: 'create',
    title: 'Create box (VM + disk lifecycle incl. compensation delete)',
    actions: [
      'Microsoft.Compute/virtualMachines/write',
      'Microsoft.Compute/virtualMachines/delete', // saga COMPENSATION on a failed create — deliberately outside the tier ladder
      'Microsoft.Compute/disks/read', // GRANT-1: every disk flow reads first; only `governance` declared it before
      'Microsoft.Compute/disks/write',
      'Microsoft.Compute/disks/delete',
    ],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc', // VM Contributor covers compute lifecycle; docs/AZURE-RBAC-CREATE.md is the full doc
    note: 'Create/delete never enter the graduated onboarding tiers (their deny-list forbids delete by design); the create-capable connection is a separate, explicitly documented grant.',
  },
  {
    key: 'monitoring',
    title: 'Activity/eviction history (Azure Monitor Activity Log read)',
    // `Microsoft.Insights/metrics/read` was listed here for idle-CPU metrics, but its only caller (`getCpuIdle`,
    // azure-metrics.service.ts) has no production caller (GRANT-1 inventory, 2026-10-08). Declaring an action no code
    // uses made every role derived from this bundle ask for it; it returns with the feature that needs it.
    actions: ['Microsoft.Insights/eventtypes/values/read'],
    scopeLevel: 'subscription', // Activity Log queries run at subscription scope
    provableBy: 'live-probe', // the monitoring verify check runs a real bounded Activity Log query
    coveredByRoleKey: 'monreader',
    note: 'Without it the Activity/eviction history degrades to a disclosed "needs Monitoring Reader" reason.',
  },
  {
    key: 'run-command',
    title: 'Run command inside a box (org-admin-gated route)',
    actions: ['Microsoft.Compute/virtualMachines/runCommand/action'],
    scopeLevel: 'rg',
    provableBy: 'declared-only', // exercising it EXECUTES a script in the customer VM — never probed
    coveredByRoleKey: 'vmc',
    note: 'Org-admin-gated; executes with the org\'s connected credential. Absent → the route fails with a permission error, everything else unaffected.',
  },
  {
    key: 'introspect',
    title: 'Verify write grants (Azure authorization checkAccess — READ only)',
    // capability-mgmt §15R F1 (owner-approved 2026-07-26): the READ that lets the app self-query the SP's effective
    // access via checkAccess, so WRITE capabilities (power/create/run-command) verify against the REAL account WITHOUT
    // a mutation. READ-ONLY — the deny-list still forbids every Authorization WRITE/escalation (no self-escalation).
    // Absent → write bundles fail-open to `declared`-until-mutation (the probe just can't introspect).
    actions: ['Microsoft.Authorization/*/read'],
    scopeLevel: 'subscription',
    provableBy: 'live-probe', // a successful checkAccess call IS its proof
    coveredByRoleKey: null, // covered by Reader (or a custom read role) — documented in the grant flow, not a tier
    note: 'Without it, checkAccess cannot self-introspect, so start/stop/create/run-command stay “declared — not live-verified” until the first real operation proves them (fail-open). It never grants write access — it only READS authorization.',
  },
  {
    key: 'network',
    title: 'NIC / NSG / public-IP + vnet/subnet management',
    // CORRECTION (codex CAPABILITY-MGMT round-1 F8, 2026-07-25): the earlier list under-represented the live
    // create saga (mt-vm-provisioner.liveFlow + compensate) — it omitted the vnet/subnet bootstrap, the join
    // actions, and the NIC/NSG DELETE compensations. A green grant over the old subset could authorize a create
    // that then cannot COMPENSATE its own partial failure. The set below is the UNION of every network action the
    // saga performs (ensureVnetSubnet · createNsgWithSshRule · createNic · attachPublicIp) PLUS its reverse-order
    // compensation deletes (deleteNic · deletePublicIp · deleteNsg) — and matches docs/AZURE-RBAC-CREATE.md.
    actions: [
      'Microsoft.Network/virtualNetworks/read',
      'Microsoft.Network/virtualNetworks/write',
      'Microsoft.Network/virtualNetworks/subnets/read',
      'Microsoft.Network/virtualNetworks/subnets/write',
      'Microsoft.Network/virtualNetworks/subnets/join/action',
      'Microsoft.Network/networkInterfaces/read',
      'Microsoft.Network/networkInterfaces/write',
      'Microsoft.Network/networkInterfaces/delete', // compensation (deleteNic)
      'Microsoft.Network/networkInterfaces/join/action',
      'Microsoft.Network/publicIPAddresses/read',
      'Microsoft.Network/publicIPAddresses/write',
      'Microsoft.Network/publicIPAddresses/delete', // compensation (deletePublicIp)
      'Microsoft.Network/publicIPAddresses/join/action',
      'Microsoft.Network/networkSecurityGroups/read',
      'Microsoft.Network/networkSecurityGroups/write',
      'Microsoft.Network/networkSecurityGroups/join/action', // createNic references the NSG (a join)
      'Microsoft.Network/networkSecurityGroups/delete', // compensation (deleteNsg)
      // NSG restrict (azure-network.service.ts securityRules get + createOrUpdate). Already in the documented tight
      // custom role (docs/AZURE-RBAC-CREATE.md), so adding them here changes no documented grant.
      'Microsoft.Network/networkSecurityGroups/securityRules/read',
      'Microsoft.Network/networkSecurityGroups/securityRules/write',
    ],
    scopeLevel: 'rg',
    provableBy: 'declared-only', // write access is not live-provable without mutating the customer network
    coveredByRoleKey: 'netc',
    note: 'Without it vnet/subnet bootstrap, NSG restrict, NIC/public-IP attach-detach, AND the compensation deletes fail — a create that cannot compensate must be treated as NOT granted (capability-mgmt §8).',
  },
  // ── GRANT-1 (2026-10-08): bundles for operations the code already performs but no bundle declared ───────────────
  {
    key: 'maintain',
    title: 'Maintain a box (redeploy, reimage, resize, max price)',
    // redeploy/reimage are their own actions; resize and max price are VM updates (virtualMachines/write).
    actions: [
      'Microsoft.Compute/virtualMachines/redeploy/action',
      'Microsoft.Compute/virtualMachines/reimage/action',
      'Microsoft.Compute/virtualMachines/write',
    ],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc', // Virtual Machine Contributor holds Microsoft.Compute/virtualMachines/*
    note: 'Without it redeploy, reimage, resize and the max-price change fail with a permission error; nothing else is affected.',
  },
  {
    key: 'snapshots',
    title: 'Disk snapshots (take, list, restore, delete)',
    actions: [
      'Microsoft.Compute/snapshots/read',
      'Microsoft.Compute/snapshots/write',
      'Microsoft.Compute/snapshots/delete',
    ],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    // Virtual Machine Contributor does NOT include snapshots (checked against the built-in definition 2026-10-08);
    // the built-in that does is Disk Snapshot Contributor. Not part of the connect ladder, so null.
    coveredByRoleKey: null,
    note: 'Without it the storage card cannot list snapshots and taking, restoring or deleting one fails with a permission error.',
  },
  {
    key: 'bastion',
    title: 'Provision an Azure Bastion for a private box',
    // Its own bundle, NOT inside `network`: the create write-check requires every `network` action
    // (capability-status.ts, accounts.repo.ts), so folding Bastion in would mark create as un-granted on accounts
    // whose documented create role has no Bastion right.
    actions: [
      'Microsoft.Network/bastionHosts/read',
      'Microsoft.Network/bastionHosts/write',
      'Microsoft.Network/virtualNetworks/subnets/write',
      'Microsoft.Network/virtualNetworks/subnets/join/action',
      'Microsoft.Network/publicIPAddresses/write',
      'Microsoft.Network/publicIPAddresses/join/action',
    ],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: 'netc',
    note: 'Bastion bills by the hour and adds a public IP; the action is money-gated. Without the grant it fails with a permission error.',
  },
  {
    key: 'catalog',
    title: 'Size, region and capacity catalog (subscription reads + the spot placement score)',
    actions: [
      'Microsoft.Compute/skus/read',
      'Microsoft.Compute/locations/usages/read',
      'Microsoft.Resources/subscriptions/locations/read',
      // NOT the subscription-level resource-group list: an express account is always bound to one group
      // (owner answer SCOPE=RG) and the picker returns that group directly, so the wide list would be a read the
      // product never needs — and the one action both express roles would share (GRANT-1 build, 2026-10-08).
      // The one non-read action in a subscription-wide grant: asks Azure to SCORE spot capacity, creates or changes no
      // resource. Owner answer SCORE=INCLUDE (GRANT-1, 2026-10-08) accepted it explicitly.
      'Microsoft.Compute/locations/placementScores/generate/action',
    ],
    scopeLevel: 'subscription',
    provableBy: 'declared-only',
    coveredByRoleKey: null, // no connect-ladder role covers skus/read at subscription scope
    note: 'Without it the size list, region list, quota pre-read and spot placement hint degrade to their documented unavailable states.',
  },
  {
    key: 'safety-reads',
    title: 'Safety reads before deleting (management locks, deny assignments)',
    // NARROW named reads, not the `Microsoft.Authorization/*/read` wildcard owner decision D2=SELF declined.
    actions: ['Microsoft.Authorization/locks/read', 'Microsoft.Authorization/denyAssignments/read'],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc', // Virtual Machine Contributor holds Microsoft.Authorization/*/read
    note: 'Without the lock read a box delete stops before any Azure write (a failed lock read blocks the delete); without the deny read the access re-check cannot see deny assignments.',
  },
  {
    key: 'provider-status',
    title: 'Resource provider registration status (read)',
    actions: ['Microsoft.Resources/subscriptions/providers/read'],
    scopeLevel: 'subscription',
    provableBy: 'declared-only',
    coveredByRoleKey: null,
    note: 'Lets the app see that a provider registration finished without holding an administrator token. Without it the status reads "unavailable", never "not registered".',
  },
  {
    key: 'operation-evidence',
    title: 'Recover accepted Azure operation status',
    actions: [
      'Microsoft.Compute/locations/operations/read',
      'Microsoft.Network/locations/operations/read',
      'Microsoft.Network/locations/operationResults/read',
    ],
    scopeLevel: 'subscription',
    provableBy: 'declared-only',
    coveredByRoleKey: null,
    note: 'Read accepted create/attach/cleanup operation status after interruption. Regional provider endpoints may require subscription-level read access beyond a resource-group grant. This bundle is not automatically granted; denied or unavailable reads keep the attempt unresolved.',
  },
  {
    key: 'quota-request',
    title: 'Ask Azure for more quota (subscription-wide WRITE)',
    actions: ['Microsoft.Quota/quotas/write'],
    scopeLevel: 'subscription',
    provableBy: 'declared-only',
    // Deliberately outside the express grant: the express subscription role must stay read-only (owner decision
    // SCOPE=RG+SUB), so express accounts are sent to the Azure portal for a quota request instead.
    coveredByRoleKey: null,
    note: 'A quota request is a write at subscription scope. Without it the quota-increase action points the operator to the Azure portal.',
  },
  {
    key: 'boot-diagnostics',
    title: 'Read a machine\'s boot log (boot diagnostics, READ-only)',
    // UI-P1-003 wave 8: the per-VM boot-log route and the Assistant's boot-log source call
    // virtualMachines.retrieveBootDiagnosticsData, which returns short-lived read URLs for the serial log. Declared on
    // its own so no existing grant changes: express does not ask for it (EXPRESS_EXCLUDED_BUNDLES). A connection that
    // holds Virtual Machine Contributor already has it (virtualMachines/*).
    actions: ['Microsoft.Compute/virtualMachines/retrieveBootDiagnosticsData/action'],
    scopeLevel: 'rg',
    provableBy: 'declared-only',
    coveredByRoleKey: 'vmc',
    note: 'Without it the boot log reads "Azure refused this account the read"; nothing else is affected. The log text is reduced to error lines and redacted before it is shown or sent anywhere.',
  },
];

/** Lookup by bundle key (throws on an unknown key — a consumer typo is a build/test failure, not a silent null). */
export function requiredCapability(key: AzureCapabilityBundleKey): RequiredCapabilityV1 {
  const found = AZURE_REQUIRED_CAPABILITIES.find((b) => b.key === key);
  if (!found) throw new Error(`unknown Azure capability bundle: ${key}`);
  return found;
}
