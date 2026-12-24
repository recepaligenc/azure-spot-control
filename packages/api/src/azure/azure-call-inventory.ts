import type { AzureCapabilityBundleKey } from '../../../contracts/src/azure-permission-model';

/**
 * GRANT-1 W1 (approved 2026-10-08, `design/OAUTH-EXPRESS-CONNECT-DESIGN.md` top section) — EVERY Azure management call
 * this API makes, at the level of the service method that makes it.
 *
 * WHY THIS EXISTS. The express role, the capability model (`contracts/src/azure-permission-model.ts`) and the code's
 * Azure calls were three hand-kept lists that no test compared, and they drifted: shipped features needed actions the
 * role did not hold. This file is the third list made checkable. `azure-call-inventory.gate.spec.ts` parses the source
 * with the TypeScript compiler and fails when a call exists that is not listed here, when a listed call no longer
 * exists, and when a listed action is not in the bundle it names. The manifest (`contracts/src/express-manifest.ts`)
 * then decides which bundles the express connection grants; this file only proves each call maps to SOME bundle.
 *
 * WHAT AN ENTRY SAYS:
 *  - `operations[].call` — SDK: `collection.operation` exactly as the code calls it on the ARM client (`disks.get`);
 *    raw `armFetch`: `VERB route`, with the origin and query removed and every variable part written `{name}`.
 *    A continuation page is `GET <nextLink>`: a link taken from the previous page, validated by `continuationLink`
 *    (→ `assertArmUrl`) to be ARM itself, continuing the same listing.
 *  - `needs` — the RBAC action Azure checks, as we understand it, and the bundle that declares it. `unsure` marks a
 *    string not yet confirmed against Azure (plan GRANT-1 "Action strings still to be confirmed"): until a call has
 *    succeeded once, it stays declared, not proven.
 *  - `identity` — whose token makes the call. Only `app` (the account's runtime credential) is mapped to the bundles
 *    the manifest grants. `administrator` (the customer administrator's token during express setup) and
 *    `signed-in-user` (the user's own delegated Azure RBAC) are listed so the inventory is complete, never mapped.
 *  - `usedBy` — the features and routes that reach the method. Written by hand; the gate does not check it.
 *  - `noProductionCaller` — a helper nothing in production calls. Excluded from the manifest with bundle null: nothing
 *    is granted merely to make a check pass. The gate checks the claim (no call by that name anywhere else).
 *  - `wrapper` — a REVIEWED EXCEPTION: a method that forwards a URL it was handed, so its own call cannot be resolved
 *    to a route. The gate resolves each call TO the wrapper instead, at the caller, so the routes are still checked.
 *    The exception covers the URL only: the gate checks that the wrapper really forwards its URL parameter, that the
 *    HTTP verb it forwards with is the `verb` declared here (a fixed verb, or the named parameter), and that neither
 *    parameter is written before it is sent. Paging is the one exception, and only for a wrapper that declares `pages`:
 *    its URL may be replaced by the link ITS OWN previous request returned (read at the declared place in that
 *    response, which nothing may change first) — never by a `.nextLink` from anywhere else. A declared pager that
 *    never pages fails as stale.
 *  - `AZURE_REVIEWED_HANDOFFS` (below) — the OTHER reviewed exception: a place where an object whose property feeds a
 *    request is handed to code the gate cannot resolve to one body (a callback known only by its type, a field or
 *    collection other code reads). Everything not listed there fails closed; an entry matching no place fails as stale.
 */

export type AzureCallIdentity = 'app' | 'administrator' | 'signed-in-user';

export interface AzurePermissionNeed {
  /** The RBAC action Azure checks for the call. */
  action: string;
  /** The capability bundle that declares `action`; null only for an entry with no production caller, or a non-app identity. */
  bundle: AzureCapabilityBundleKey | null;
  /** The action string (or whether Azure checks it for this call at all) is not confirmed against Azure yet. */
  unsure?: string;
}

export interface AzureCallOperation {
  /** SDK `collection.operation`, or raw `VERB route` (see the file comment). */
  call: string;
  /** Raw calls: the `api-version` exactly as written (a `{placeholder}` when it is a variable); null when none. */
  apiVersion?: string | null;
  /** The level Azure authorizes it at; `account-scope` = the account's stored scope (its group when bound, else the subscription). */
  scopeLevel: 'rg' | 'subscription' | 'account-scope' | 'tenant';
  /** What Azure checks. Empty only with `noActionNeeded`. */
  needs: readonly AzurePermissionNeed[];
  /** Why no RBAC action is needed (e.g. a principal reading its own effective permissions). */
  noActionNeeded?: string;
  /** SDK long-running operation: the SDK also GETs the status URL Azure returns until the operation finishes. */
  lro?: true;
  note?: string;
}

export interface AzureCallWrapper {
  /** Index of the argument that carries the URL (or ARM path). */
  urlArg: number;
  /** `absolute`: a full `https://management.azure.com/...` URL; `arm-path`: a path resolved against ARM's origin. */
  urlKind: 'absolute' | 'arm-path';
  /** A fixed HTTP verb, or the index of the argument that carries it. */
  verb: string | { arg: number };
  /**
   * PAGING, declared: the wrapper replaces its URL parameter with the next page's link, read at `nextLink` (a property
   * path) on what its own request — sent with that parameter — returned: `['nextLink']` for a parsed body,
   * `['body', 'nextLink']` for a `{ body }` envelope. Only a wrapper declaring this may write its URL parameter at all.
   */
  pages?: { nextLink: readonly string[] };
  reason: string;
}

export interface AzureCallInventoryEntry {
  /** Path under `packages/api/src`. */
  module: string;
  /** `Class.method`, or a function name. */
  method: string;
  identity: AzureCallIdentity;
  operations: readonly AzureCallOperation[];
  usedBy: readonly string[];
  noProductionCaller?: string;
  wrapper?: AzureCallWrapper;
}

/**
 * Express manifest bundles no inventory operation uses, each with the reason it is still granted. The gate fails on a
 * manifest bundle that is neither used here nor listed here.
 */
export const EXPRESS_BUNDLES_WITHOUT_A_CALL: Readonly<Partial<Record<AzureCapabilityBundleKey, string>>> = {};

/**
 * A REVIEWED HAND-OFF (round 8G2, owner decision): a place where an object whose property feeds an Azure request is
 * handed to code the gate cannot resolve to ONE body — a callback known only by its type (an interface member, a
 * callback parameter, a mutable field), a library call not on the gate's reviewed list, or a field or collection kept
 * on `this` that other code reads later. The gate fails closed on every such place unless it is listed here, with a
 * reason saying what the gate does NOT prove there. Each entry is bound to EXACTLY ONE place: the one call or assignment
 * with that text, in that function, whose handed names resolve as `handedIs` says. None is `stale-handoff`; two or
 * more is `ambiguous-handoff` (round 8G3) — an exception never stretches to a second place by spelling.
 */
export interface AzureReviewedHandoff {
  /** Path under `packages/api/src`. */
  module: string;
  /** The function the hand-off is written in, named as the scan names it (a `const f = () => …` inside a method is `f`). */
  method: string;
  /** The call or assignment that hands it over, exactly as written (whitespace collapsed). */
  site: string;
  /** The expression handed over, exactly as written. */
  handed: string;
  /**
   * What every name in `handed` must RESOLVE to at the site (round 8G3): a parameter of, or a local declared in, the
   * function `of` (named as the scan names it), or a field of `this`. A same-spelled name that resolves anywhere else — a
   * shadowing local, an inner callback's parameter — is a different object, so the entry does not match it.
   */
  handedIs: { kind: 'parameter' | 'local' | 'this-field'; of: string };
  /** Why it is acceptable, and what the gate does not prove there. */
  reason: string;
}


// ── action strings (one spelling each, so a typo is one diff) ───────────────────────────────────────────────────────
const VM_READ = 'Microsoft.Compute/virtualMachines/read';
const VM_INSTANCE_VIEW = 'Microsoft.Compute/virtualMachines/instanceView/read';
const VM_WRITE = 'Microsoft.Compute/virtualMachines/write';
const VM_DELETE = 'Microsoft.Compute/virtualMachines/delete';
const VM_START = 'Microsoft.Compute/virtualMachines/start/action';
const VM_DEALLOCATE = 'Microsoft.Compute/virtualMachines/deallocate/action';
const VM_REDEPLOY = 'Microsoft.Compute/virtualMachines/redeploy/action';
const VM_REIMAGE = 'Microsoft.Compute/virtualMachines/reimage/action';
const VM_RUN_COMMAND = 'Microsoft.Compute/virtualMachines/runCommand/action';
const VM_BOOT_DIAGNOSTICS = 'Microsoft.Compute/virtualMachines/retrieveBootDiagnosticsData/action';
const DISK_READ = 'Microsoft.Compute/disks/read';
const DISK_WRITE = 'Microsoft.Compute/disks/write';
const DISK_DELETE = 'Microsoft.Compute/disks/delete';
const SNAPSHOT_READ = 'Microsoft.Compute/snapshots/read';
const SNAPSHOT_WRITE = 'Microsoft.Compute/snapshots/write';
const SNAPSHOT_DELETE = 'Microsoft.Compute/snapshots/delete';
const USAGES_READ = 'Microsoft.Compute/locations/usages/read';
const SKUS_READ = 'Microsoft.Compute/skus/read';
const PLACEMENT_SCORE = 'Microsoft.Compute/locations/placementScores/generate/action';
const TAGS_WRITE = 'Microsoft.Resources/tags/write';
const GROUPS_READ = 'Microsoft.Resources/subscriptions/resourceGroups/read';
const LOCATIONS_READ = 'Microsoft.Resources/subscriptions/locations/read';
const PROVIDERS_READ = 'Microsoft.Resources/subscriptions/providers/read';
const NIC_READ = 'Microsoft.Network/networkInterfaces/read';
const NIC_WRITE = 'Microsoft.Network/networkInterfaces/write';
const NIC_DELETE = 'Microsoft.Network/networkInterfaces/delete';
const NIC_JOIN = 'Microsoft.Network/networkInterfaces/join/action';
const PIP_READ = 'Microsoft.Network/publicIPAddresses/read';
const PIP_WRITE = 'Microsoft.Network/publicIPAddresses/write';
const PIP_DELETE = 'Microsoft.Network/publicIPAddresses/delete';
const PIP_JOIN = 'Microsoft.Network/publicIPAddresses/join/action';
const NSG_READ = 'Microsoft.Network/networkSecurityGroups/read';
const NSG_WRITE = 'Microsoft.Network/networkSecurityGroups/write';
const NSG_DELETE = 'Microsoft.Network/networkSecurityGroups/delete';
const NSG_JOIN = 'Microsoft.Network/networkSecurityGroups/join/action';
const RULE_READ = 'Microsoft.Network/networkSecurityGroups/securityRules/read';
const RULE_WRITE = 'Microsoft.Network/networkSecurityGroups/securityRules/write';
const VNET_READ = 'Microsoft.Network/virtualNetworks/read';
const VNET_WRITE = 'Microsoft.Network/virtualNetworks/write';
const SUBNET_READ = 'Microsoft.Network/virtualNetworks/subnets/read';
const SUBNET_WRITE = 'Microsoft.Network/virtualNetworks/subnets/write';
const SUBNET_JOIN = 'Microsoft.Network/virtualNetworks/subnets/join/action';
const BASTION_READ = 'Microsoft.Network/bastionHosts/read';
const BASTION_WRITE = 'Microsoft.Network/bastionHosts/write';
const LOCKS_READ = 'Microsoft.Authorization/locks/read';
const DENY_READ = 'Microsoft.Authorization/denyAssignments/read';
const ACTIVITY_READ = 'Microsoft.Insights/eventtypes/values/read';
const METRICS_READ = 'Microsoft.Insights/metrics/read';
const POLICY_STATES_READ = 'Microsoft.PolicyInsights/policyStates/queryResults/read';
const COST_QUERY = 'Microsoft.CostManagement/query/read';
const QUOTA_WRITE = 'Microsoft.Quota/quotas/write';
const ROLE_DEFINITION_READ = 'Microsoft.Authorization/roleDefinitions/read';
const ROLE_DEFINITION_WRITE = 'Microsoft.Authorization/roleDefinitions/write';
const ROLE_ASSIGNMENT_READ = 'Microsoft.Authorization/roleAssignments/read';
const ROLE_ASSIGNMENT_WRITE = 'Microsoft.Authorization/roleAssignments/write';
/** Registering a namespace is checked as `<namespace>/register/action` (e.g. `Microsoft.Compute/register/action`). */
const PROVIDER_REGISTER = '{namespace}/register/action';

const need = (action: string, bundle: AzureCapabilityBundleKey | null, unsure?: string): AzurePermissionNeed =>
  (unsure ? { action, bundle, unsure } : { action, bundle });
/** For entries with no production caller and for non-app identities: the action is recorded, no bundle is named. */
const recorded = (action: string, unsure?: string): AzurePermissionNeed => need(action, null, unsure);

const UNSURE_INSTANCE_VIEW = 'GET with $expand=instanceView — whether Azure also checks instanceView/read (beside virtualMachines/read) is unconfirmed';
const UNSURE_IMPLICIT_DISK = 'whether a VM create with an implicit OS disk also checks disks/write is unconfirmed';
const UNSURE_COPY = 'a copy from a managed disk or snapshot: whether Azure also checks the source\'s beginGetAccess/action is unconfirmed';
const LRO = { lro: true } as const;
/** The DISK read lives only in `governance` today; the storage card, delete and grow flows rely on the same action. */
const DISK_READ_NOTE = 'disks/read is declared only by the governance bundle; it is granted to express because governance is in the machine manifest';
const NOT_FOR_BOUND_EXPRESS = 'not called for an express account bound to a resource group (GRANT-1 listing policy) — that role holds no subscription-wide read';

const COMPUTE = 'azure/azure-compute.service.ts';
const DISK = 'azure/azure-disk.service.ts';
const NETWORK = 'azure/azure-network.service.ts';
const DELETE_OPS = 'azure/azure-delete-ops.service.ts';
const INVENTORY = 'providers/azure/azure-inventory.ts';
const EXPRESS_ADAPTER = 'org/mt-onboarding/express-arm.adapter.ts';
const INTERACTIVE = 'org/mt-onboarding/azure-interactive-connect.service.ts';

const NO_CALLER = 'no production caller — excluded from the manifest (nothing is granted merely to make the inventory check pass)';

export const AZURE_CALL_INVENTORY: readonly AzureCallInventoryEntry[] = [
  {
    module: 'mt-activator/domain-binding-materializer.ts', method: 'AzureDomainBindingMaterializer.read', identity: 'app',
    operations: [{ call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] }],
    usedBy: ['M6 consumer: scoped cloud-derived private upstream, exact VM/NIC ownership and independent account CIDRs/port policy'],
  },
  {
    module: 'azure/azure-create-operation.ts', method: 'readValidatedCreateOperation', identity: 'app',
    operations: [
      { call: 'GET /subscriptions/{subscriptionId}/resourceGroups/{resourceGroup}/providers/{provider}/{resourceType}/{resourceName}', scopeLevel: 'rg',
        needs: [need(VM_READ, 'observe'), need(DISK_READ, 'governance'), need(NIC_READ, 'network'), need(NSG_READ, 'network'), need(PIP_READ, 'network')],
        note: 'The validated query carries api-version (opaque to the static scanner). Body-mode read of the exact intended target. Conditional resource family; no role changes.' },
      { call: 'GET /subscriptions/{subscriptionId}/resourceGroups/{resourceGroup}/providers/{provider}/locations/{location}/{operationType}/{operationId}', scopeLevel: 'rg', needs: [need('Microsoft.Compute/locations/operations/read', 'operation-evidence'), need('Microsoft.Network/locations/operations/read', 'operation-evidence'), need('Microsoft.Network/locations/operationResults/read', 'operation-evidence')],
        note: 'Conditional provider/action mapping; exact required scope and grant compatibility remain live-unconfirmed. Declared-only operation-evidence bundle is excluded from automatic express grants.' },
      { call: 'GET /subscriptions/{subscriptionId}/providers/{provider}/locations/{location}/{operationType}/{operationId}', scopeLevel: 'subscription', needs: [need('Microsoft.Compute/locations/operations/read', 'operation-evidence'), need('Microsoft.Network/locations/operations/read', 'operation-evidence'), need('Microsoft.Network/locations/operationResults/read', 'operation-evidence')],
        note: 'Regional status/result reads are separately authorized; a resource-group write grant does not establish these reads. No Azure role is changed by recording this requirement.' },
    ],
    usedBy: ['PRD-P2-003 create-attempt and reaped-record GET-only recovery'],
  },
  // ── azure/azure-activity.service.ts ─────────────────────────────────────────────────────────────────────────────
  {
    module: 'azure/azure-activity.service.ts', method: 'AzureActivityService.probeActivityRead', identity: 'app',
    operations: [{ call: 'activityLogs.list', scopeLevel: 'subscription', needs: [need(ACTIVITY_READ, 'monitoring')] }],
    usedBy: ['account re-check monitoring probe (MtAccountsService.probeMonitoringAccess via AzureMonitoringReader) — POST mt/accounts/:id/recheck'],
  },
  {
    module: 'azure/azure-activity.service.ts', method: 'AzureActivityService.getRecentActivity', identity: 'app',
    operations: [{ call: 'activityLogs.list', scopeLevel: 'subscription', needs: [need(ACTIVITY_READ, 'monitoring')] }],
    usedBy: ['per-VM Azure activity log (VmDiagnosticsService.activityLog) — GET mt/vms/:id/activity-log and the Assistant source vm-activity-log'],
  },

  // ── azure/azure-compute.service.ts ──────────────────────────────────────────────────────────────────────────────
  {
    module: COMPUTE, method: 'AzureComputeService.applyTagPatch', identity: 'app',
    operations: [{
      call: 'PATCH /subscriptions/{subscriptionId}/resourceGroups/{rg}/providers/Microsoft.Compute/virtualMachines/{name}/providers/Microsoft.Resources/tags/default',
      apiVersion: '2021-04-01', scopeLevel: 'rg', needs: [need(TAGS_WRITE, 'power')],
      note: 'the one live tag write (ALLOW_LIVE_TAG_WRITES); the same action is also declared by governance (adopt)',
    }],
    usedBy: ['mergeTags (set project)', 'casOverrideTag (manual start/stop/clear-override, wake, wake expiry)', 'mergeScheduleTags (PUT mt/vms/:id/schedule)',
      'claimUnmanagedVm (POST mt/governance/adopt)', 'recoverOwnershipTags (POST mt/vms/:id/re-adopt, tag-drift recovery)', 'removeTags (POST mt/vms/:id/release, set project)'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.vmIterFor', identity: 'app',
    operations: [
      { call: 'virtualMachines.list', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')], note: 'when the account is bound to a resource group (scopeRg)' },
      { call: 'virtualMachines.listAll', scopeLevel: 'subscription', needs: [need(VM_READ, 'observe')], note: 'only for an account with no stored resource group' },
    ],
    usedBy: ['reconcile worker + account re-check inventory (listManagedVmRefsWithTags via AzureInventory.listManagedBoxes)',
      'unmanaged report and adopt (listUnmanagedVms) — GET mt/governance/unmanaged-report, POST mt/governance/adopt'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getVmIdentityTags', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] }],
    usedBy: ['the release operation\'s proof and tag step (MtVmOpsService.release) — POST mt/vms/:id/release', 'the SETTLE / legacy-conversion fresh read and abandon (observeVm, OwnershipAdminService) — POST mt/ownership/:azureId/abandon'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getManagedVm', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe'), need(VM_INSTANCE_VIEW, 'observe', UNSURE_INSTANCE_VIEW)] }],
    usedBy: ['the live ownership re-gate before every box action (AzurePowerControl.getManagedBox)', 'reconcile worker', 'event drain (MtEventsService.drainRecord)', 'adopt'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getPrimaryNicId', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] }],
    usedBy: ['network card and actions (MtVmOpsService.nicIdFor) — mt/vms/:id/network*', 'storage cost sync (MtCostService.syncStorage)', 'adopt (propagateClaimToChildren)'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getVcpuUsage', identity: 'app',
    operations: [{ call: 'usageOperations.list', scopeLevel: 'subscription', needs: [need(USAGES_READ, 'catalog')] }],
    usedBy: ['quota-increase family lookup (MtVmOpsService.requestQuotaIncrease; refused before any Azure call for express accounts)'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getAllNicIds', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [recorded(VM_READ)] }],
    usedBy: [], noProductionCaller: NO_CALLER,
  },
  {
    module: COMPUTE, method: 'AzureComputeService.start', identity: 'app',
    operations: [{ call: 'virtualMachines.beginStart', scopeLevel: 'rg', needs: [need(VM_START, 'power')], ...LRO }],
    usedBy: ['manual start (POST mt/vms/:id/start), schedule/reconcile converge, wake (AzurePowerControl.start)',
      'ALSO under the signed-in user\'s delegated credential: OBO interactive start (AzurePowerControl.startAsUser) — the user\'s own RBAC applies there'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.deallocate', identity: 'app',
    operations: [{ call: 'virtualMachines.beginDeallocate', scopeLevel: 'rg', needs: [need(VM_DEALLOCATE, 'power')], ...LRO }],
    usedBy: ['manual stop (POST mt/vms/:id/stop), schedule/reconcile converge (AzurePowerControl.stop)',
      'ALSO under the signed-in user\'s delegated credential: OBO interactive stop (AzurePowerControl.stopAsUser)'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.redeploy', identity: 'app',
    operations: [{ call: 'virtualMachines.beginRedeploy', scopeLevel: 'rg', needs: [need(VM_REDEPLOY, 'maintain')], ...LRO }],
    usedBy: ['POST mt/vms/:id/redeploy'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.reimage', identity: 'app',
    operations: [{ call: 'virtualMachines.beginReimage', scopeLevel: 'rg', needs: [need(VM_REIMAGE, 'maintain')], ...LRO }],
    usedBy: ['POST mt/vms/:id/reimage'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.resize', identity: 'app',
    operations: [{ call: 'virtualMachines.beginUpdate', scopeLevel: 'rg', needs: [need(VM_WRITE, 'maintain')], ...LRO }],
    usedBy: ['POST mt/vms/:id/resize'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.updateMaxPrice', identity: 'app',
    operations: [{ call: 'virtualMachines.beginUpdateAndWait', scopeLevel: 'rg', needs: [need(VM_WRITE, 'maintain')], ...LRO }],
    usedBy: ['POST mt/vms/:id/max-price'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getBootDiagnostics', identity: 'app',
    operations: [{ call: 'virtualMachines.retrieveBootDiagnosticsData', scopeLevel: 'rg', needs: [need(VM_BOOT_DIAGNOSTICS, 'boot-diagnostics')] }],
    usedBy: ['per-VM boot log (VmDiagnosticsService.bootLogRaw) — GET mt/vms/:id/boot-log and the Assistant source vm-serial-log'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.getOsType', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [recorded(VM_READ)] }],
    usedBy: [], noProductionCaller: NO_CALLER,
  },
  {
    module: COMPUTE, method: 'AzureComputeService.vmExists', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] }],
    usedBy: ['live create preflight (MtVmProvisioner.liveFlow; ALLOW_LIVE_VM_CREATE) — POST mt/vms'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.createSpotVm', identity: 'app',
    operations: [{
      call: 'virtualMachines.beginCreateOrUpdate', scopeLevel: 'rg', ...LRO,
      needs: [need(VM_WRITE, 'create'), need(NIC_JOIN, 'network'), need(DISK_WRITE, 'create', UNSURE_IMPLICIT_DISK)],
    }],
    usedBy: ['live create (MtVmProvisioner.liveFlow; money switch ALLOW_LIVE_VM_CREATE) — POST mt/vms'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.runCommand', identity: 'app',
    operations: [{ call: 'virtualMachines.beginRunCommand', scopeLevel: 'rg', needs: [need(VM_RUN_COMMAND, 'run-command')], ...LRO }],
    usedBy: ['POST mt/vms/:id/run-command (org-admin; refused before any Azure call for express accounts, RUNCOMMAND=HAYIR)'],
  },
  {
    module: COMPUTE, method: 'AzureComputeService.deleteVm', identity: 'app',
    operations: [{ call: 'virtualMachines.beginDelete', scopeLevel: 'rg', needs: [need(VM_DELETE, 'create')], ...LRO }],
    usedBy: ['create-saga compensation (MtVmProvisioner.compensate) — only what the same attempt created'],
  },
  ...['mergeTags', 'casOverrideTag', 'mergeScheduleTags', 'claimUnmanagedVm', 'recoverOwnershipTags', 'removeTags'].map((m): AzureCallInventoryEntry => ({
    module: COMPUTE, method: `AzureComputeService.${m}`, identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')], note: 'the read before a tag write; the write itself is applyTagPatch' }],
    usedBy: [`see applyTagPatch (${m})`],
  })),

  // ── azure/azure-delete-ops.service.ts (the journaled box delete, LIFE-1) ────────────────────────────────────────
  {
    module: DELETE_OPS, method: 'AzureDeleteOps.readVm', identity: 'app',
    operations: [{ call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] }],
    usedBy: ['box delete inventory/observe (BoxDeleteExecutor) — DELETE mt/vms/:id', 'delete accept/cancel (BoxOperationsService)', 'kept disk attach', 'create identity capture (MtVmProvisioner)'],
  },
  {
    module: DELETE_OPS, method: 'AzureDeleteOps.readNic', identity: 'app',
    operations: [{ call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] }],
    usedBy: ['box delete inventory/observe/cascade check (BoxDeleteExecutor) — DELETE mt/vms/:id'],
  },
  {
    module: DELETE_OPS, method: 'AzureDeleteOps.readResource', identity: 'app',
    operations: [
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
      { call: 'publicIPAddresses.get', scopeLevel: 'rg', needs: [need(PIP_READ, 'network')] },
      { call: 'networkSecurityGroups.get', scopeLevel: 'rg', needs: [need(NSG_READ, 'network')] },
    ],
    usedBy: ['box delete inventory/observe (BoxDeleteExecutor)', 'kept disks: status, delete, attach (KeptDisksService) — mt/disks', 'create identity capture'],
  },
  {
    module: DELETE_OPS, method: 'AzureDeleteOps.listDisksInGroup', identity: 'app',
    operations: [{ call: 'disks.listByResourceGroup', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE }],
    usedBy: ['kept disks list (KeptDisksService.list) — GET mt/disks'],
  },
  {
    module: DELETE_OPS, method: 'AzureDeleteOps.begin', identity: 'app',
    operations: [
      { call: 'virtualMachines.beginDelete', scopeLevel: 'rg', needs: [need(VM_DELETE, 'create')], ...LRO },
      { call: 'disks.beginDelete', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO },
      { call: 'networkInterfaces.beginDelete', scopeLevel: 'rg', needs: [need(NIC_DELETE, 'network')], ...LRO },
      { call: 'publicIPAddresses.beginDelete', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO },
      { call: 'networkSecurityGroups.beginDelete', scopeLevel: 'rg', needs: [need(NSG_DELETE, 'network')], ...LRO },
    ],
    usedBy: ['box delete send/resume (BoxDeleteExecutor via deleteResource/resumeDelete) — DELETE mt/vms/:id', 'kept disk delete (KeptDisksService.delete)'],
  },

  // ── azure/azure-disk.service.ts ─────────────────────────────────────────────────────────────────────────────────
  {
    module: DISK, method: 'AzureDiskService.listDisks', identity: 'app',
    operations: [
      { call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] },
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
    ],
    usedBy: ['storage card (GET mt/vms/:id/disks)', 'disk grow/detach checks', 'storage cost sync (MtCostService.syncStorage)', 'adopt (stampOrgOnVmDisks)'],
  },
  {
    module: DISK, method: 'AzureDiskService.growDisk', identity: 'app',
    operations: [
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
      { call: 'disks.beginUpdateAndWait', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'create')], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/disks/grow'],
  },
  {
    module: DISK, method: 'AzureDiskService.attachDisk', identity: 'app',
    operations: [
      { call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] },
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
      { call: 'disks.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'create')], ...LRO },
      { call: 'disks.beginCreateOrUpdate', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'create')], ...LRO },
      { call: 'virtualMachines.beginUpdateAndWait', scopeLevel: 'rg', needs: [need(VM_WRITE, 'create')], ...LRO, note: 'the narrow data-disk attach PATCH' },
      { call: 'virtualMachines.beginUpdate', scopeLevel: 'rg', needs: [need(VM_WRITE, 'create')], ...LRO, note: 'the narrow data-disk attach PATCH' },
      { call: 'disks.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO, note: 'compensation: only the disk this call created' },
      { call: 'disks.beginDelete', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO, note: 'compensation: only the disk this call created' },
    ],
    usedBy: ['POST mt/vms/:id/disks', 'live create saga data disk (MtVmProvisioner.liveFlow)'],
  },
  {
    module: DISK, method: 'AzureDiskService.attachExistingDisk', identity: 'app',
    operations: [
      { call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] },
      { call: 'virtualMachines.beginUpdateAndWait', scopeLevel: 'rg', needs: [need(VM_WRITE, 'create')], ...LRO },
      { call: 'virtualMachines.beginUpdate', scopeLevel: 'rg', needs: [need(VM_WRITE, 'create')], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/disks/attach-existing', 'kept disk attach (KeptDisksService.attachToBox)', 'live create with a kept disk'],
  },
  {
    module: DISK, method: 'AzureDiskService.stampOrgOnVmDisks', identity: 'app',
    operations: [
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')] },
    ],
    usedBy: ['adopt (MtGovernanceService.propagateClaimToChildren) — POST mt/governance/adopt'],
  },
  {
    module: DISK, method: 'AzureDiskService.writeDiskTags', identity: 'app',
    operations: [
      { call: 'disks.beginUpdate', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'governance')], ...LRO, note: 'a tag-only update through the ownership write ledger (ALLOW_LIVE_TAG_WRITES); beginUpdate, not beginUpdateAndWait, so the poller can be stored and resumed' },
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: 'the fresh read that verifies the claim after the write' },
    ],
    usedBy: ['adopt (stampOrgOnVmDisks) — POST mt/governance/adopt'],
  },
  {
    module: DISK, method: 'AzureDiskService.resumeDiskTagPoller', identity: 'app',
    operations: [
      { call: 'disks.beginUpdate', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'governance')], ...LRO, note: 'resumeFrom a stored poller: restores the state and only polls the status URL — sends no write' },
    ],
    usedBy: ['takeover of an adopt / repair / re-adopt with an accepted disk-tag poller (OwnershipOperationsService.resumeAcceptedPollers) — POST mt/governance/adopt, POST mt/vms/:id/re-adopt'],
  },
  {
    module: DISK, method: 'AzureDiskService.detachDisk', identity: 'app',
    operations: [
      { call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] },
      { call: 'virtualMachines.beginUpdateAndWait', scopeLevel: 'rg', needs: [need(VM_WRITE, 'create')], ...LRO },
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
      { call: 'disks.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO, note: 'only with a proven creation marker' },
    ],
    usedBy: ['POST mt/vms/:id/disks/detach'],
  },
  {
    module: DISK, method: 'AzureDiskService.listSnapshots', identity: 'app',
    operations: [
      { call: 'snapshots.listByResourceGroup', scopeLevel: 'rg', needs: [need(SNAPSHOT_READ, 'snapshots')], note: 'an express account bound to a resource group (GRANT-1 listing policy)' },
      { call: 'snapshots.list', scopeLevel: 'subscription', needs: [need(SNAPSHOT_READ, 'snapshots')], note: NOT_FOR_BOUND_EXPRESS },
    ],
    usedBy: ['GET mt/vms/:id/snapshots', 'take/restore/delete membership checks (MtVmOpsService)'],
  },
  {
    module: DISK, method: 'AzureDiskService.createSnapshot', identity: 'app',
    operations: [
      { call: 'virtualMachines.get', scopeLevel: 'rg', needs: [need(VM_READ, 'observe')] },
      { call: 'snapshots.get', scopeLevel: 'rg', needs: [need(SNAPSHOT_READ, 'snapshots')], note: 'the exact-destination name-clash check' },
      { call: 'snapshots.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(SNAPSHOT_WRITE, 'snapshots', UNSURE_COPY)], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/snapshots'],
  },
  {
    module: DISK, method: 'AzureDiskService.restoreSnapshot', identity: 'app',
    operations: [
      { call: 'disks.get', scopeLevel: 'rg', needs: [need(DISK_READ, 'governance')], note: DISK_READ_NOTE },
      { call: 'disks.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(DISK_WRITE, 'create'), need(SNAPSHOT_READ, 'snapshots', UNSURE_COPY)], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/snapshots/restore'],
  },
  {
    module: DISK, method: 'AzureDiskService.createDiskFromSnapshot', identity: 'app',
    operations: [
      { call: 'disks.get', scopeLevel: 'rg', needs: [recorded(DISK_READ)] },
      { call: 'disks.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [recorded(DISK_WRITE), recorded(SNAPSHOT_READ, UNSURE_COPY)], ...LRO },
    ],
    usedBy: [], noProductionCaller: NO_CALLER,
  },
  {
    module: DISK, method: 'AzureDiskService.changeDiskTier', identity: 'app',
    operations: [{ call: 'disks.beginUpdateAndWait', scopeLevel: 'rg', needs: [recorded(DISK_WRITE)], ...LRO }],
    usedBy: [], noProductionCaller: NO_CALLER,
  },
  {
    module: DISK, method: 'AzureDiskService.deleteDisk', identity: 'app',
    operations: [{ call: 'disks.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO },
      { call: 'disks.beginDelete', scopeLevel: 'rg', needs: [need(DISK_DELETE, 'create')], ...LRO },],
    usedBy: ['create-saga compensation (MtVmProvisioner.compensate)'],
  },
  {
    module: DISK, method: 'AzureDiskService.deleteSnapshot', identity: 'app',
    operations: [
      { call: 'snapshots.get', scopeLevel: 'rg', needs: [need(SNAPSHOT_READ, 'snapshots')] },
      { call: 'snapshots.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(SNAPSHOT_DELETE, 'snapshots')], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/snapshots/delete'],
  },

  // ── azure/azure-lock.service.ts / azure-metrics.service.ts / azure-policy.service.ts ────────────────────────────
  {
    module: 'azure/azure-lock.service.ts', method: 'AzureLockService.getEffectiveLock', identity: 'app',
    operations: [{ call: 'managementLocks.listByScope', scopeLevel: 'rg', needs: [need(LOCKS_READ, 'safety-reads')], note: 'at the box\'s own id, atScope() includes locks inherited from its group and subscription' }],
    usedBy: ['GET mt/vms/:id/locks', 'the delete preflight (MtVmOpsService.deleteVm) — a failed lock read stops the delete before any write'],
  },
  {
    module: 'azure/azure-metrics.service.ts', method: 'AzureMetricsService.getCpuIdle', identity: 'app',
    operations: [{ call: 'metrics.list', scopeLevel: 'rg', needs: [recorded(METRICS_READ)] }],
    usedBy: [], noProductionCaller: NO_CALLER,
  },
  {
    module: 'azure/azure-policy.service.ts', method: 'AzurePolicyService.getCompliance', identity: 'app',
    operations: [{ call: 'policyStates.listQueryResultsForResource', scopeLevel: 'rg', needs: [recorded(POLICY_STATES_READ, 'the query is a POST; read vs action is unconfirmed')] }],
    usedBy: [], noProductionCaller: NO_CALLER,
  },

  // ── azure/azure-network.service.ts ──────────────────────────────────────────────────────────────────────────────
  {
    module: NETWORK, method: 'AzureNetworkService.describe', identity: 'app',
    operations: [
      { call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] },
      { call: 'publicIPAddresses.get', scopeLevel: 'rg', needs: [need(PIP_READ, 'network')] },
      { call: 'subnets.get', scopeLevel: 'rg', needs: [need(SUBNET_READ, 'network')] },
      { call: 'networkSecurityGroups.get', scopeLevel: 'rg', needs: [need(NSG_READ, 'network')] },
      { call: 'virtualNetworks.get', scopeLevel: 'rg', needs: [need(VNET_READ, 'network')] },
    ],
    usedBy: ['GET mt/vms/:id/network and every network action (re-describe)', 'storage cost sync', 'adopt (stampOrgOnPublicIp)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.restrictNsgRule', identity: 'app',
    operations: [
      { call: 'securityRules.get', scopeLevel: 'rg', needs: [need(RULE_READ, 'network')] },
      { call: 'securityRules.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(RULE_WRITE, 'network')], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/network/nsg'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.deletePublicIp', identity: 'app',
    operations: [{ call: 'publicIPAddresses.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO },
      { call: 'publicIPAddresses.beginDelete', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO },],
    usedBy: ['create-saga compensation (MtVmProvisioner.compensate)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.createNic', identity: 'app',
    operations: [
      { call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] },
      { call: 'networkInterfaces.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(NIC_WRITE, 'network'), need(SUBNET_JOIN, 'network'), need(NSG_JOIN, 'network')], ...LRO },
      { call: 'networkInterfaces.beginCreateOrUpdate', scopeLevel: 'rg', needs: [need(NIC_WRITE, 'network'), need(SUBNET_JOIN, 'network'), need(NSG_JOIN, 'network')], ...LRO },
    ],
    usedBy: ['live create saga (MtVmProvisioner.liveFlow)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.ensureVnetSubnet', identity: 'app',
    operations: [
      { call: 'virtualNetworks.get', scopeLevel: 'rg', needs: [need(VNET_READ, 'network')] },
      { call: 'virtualNetworks.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(VNET_WRITE, 'network')], ...LRO },
      { call: 'subnets.get', scopeLevel: 'rg', needs: [need(SUBNET_READ, 'network')] },
      { call: 'subnets.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(SUBNET_WRITE, 'network')], ...LRO },
    ],
    usedBy: ['live create saga (MtVmProvisioner.liveFlow)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.createNsgWithSshRule', identity: 'app',
    operations: [
      { call: 'networkSecurityGroups.get', scopeLevel: 'rg', needs: [need(NSG_READ, 'network')] },
      { call: 'networkSecurityGroups.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(NSG_WRITE, 'network')], ...LRO },
      { call: 'networkSecurityGroups.beginCreateOrUpdate', scopeLevel: 'rg', needs: [need(NSG_WRITE, 'network')], ...LRO },
    ],
    usedBy: ['live create saga, public box (MtVmProvisioner.liveFlow)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.deleteNsg', identity: 'app',
    operations: [{ call: 'networkSecurityGroups.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(NSG_DELETE, 'network')], ...LRO },
      { call: 'networkSecurityGroups.beginDelete', scopeLevel: 'rg', needs: [need(NSG_DELETE, 'network')], ...LRO },],
    usedBy: ['create-saga compensation (MtVmProvisioner.compensate)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.deleteNic', identity: 'app',
    operations: [{ call: 'networkInterfaces.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(NIC_DELETE, 'network')], ...LRO },
      { call: 'networkInterfaces.beginDelete', scopeLevel: 'rg', needs: [need(NIC_DELETE, 'network')], ...LRO },],
    usedBy: ['create-saga compensation (MtVmProvisioner.compensate)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.provisionBastionHost', identity: 'app',
    operations: [
      { call: 'bastionHosts.get', scopeLevel: 'rg', needs: [need(BASTION_READ, 'bastion')] },
      { call: 'publicIPAddresses.get', scopeLevel: 'rg', needs: [need(PIP_READ, 'network')] },
      { call: 'virtualNetworks.get', scopeLevel: 'rg', needs: [need(VNET_READ, 'network')] },
      { call: 'subnets.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(SUBNET_WRITE, 'bastion')], ...LRO, note: 'AzureBastionSubnet, only when absent' },
      { call: 'publicIPAddresses.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(PIP_WRITE, 'bastion')], ...LRO },
      { call: 'bastionHosts.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(BASTION_WRITE, 'bastion'), need(SUBNET_JOIN, 'bastion'), need(PIP_JOIN, 'bastion')], ...LRO },
      { call: 'publicIPAddresses.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO, note: 'compensation: only the IP this call created' },
    ],
    usedBy: ['POST mt/vms/:id/network/bastion (money switch; refused before any Azure call for a bound express account whose VNet is outside the group)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.bastionHostsForVnet', identity: 'app',
    operations: [
      { call: 'bastionHosts.listByResourceGroup', scopeLevel: 'rg', needs: [need(BASTION_READ, 'bastion')], note: 'an express account bound to a resource group (GRANT-1 listing policy)' },
      { call: 'bastionHosts.list', scopeLevel: 'subscription', needs: [need(BASTION_READ, 'bastion')], note: NOT_FOR_BOUND_EXPRESS },
    ],
    usedBy: ['GET mt/vms/:id/network (private box)', 'POST mt/vms/:id/network/bastion (one-per-VNet conflict check)'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.attachPublicIp', identity: 'app',
    operations: [
      { call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] },
      { call: 'publicIPAddresses.get', scopeLevel: 'rg', needs: [need(PIP_READ, 'network')] },
      { call: 'publicIPAddresses.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(PIP_WRITE, 'network')], ...LRO },
      { call: 'publicIPAddresses.beginCreateOrUpdate', scopeLevel: 'rg', needs: [need(PIP_WRITE, 'network')], ...LRO },
      { call: 'networkInterfaces.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(NIC_WRITE, 'network'), need(PIP_JOIN, 'network')], ...LRO },
      { call: 'networkInterfaces.beginCreateOrUpdate', scopeLevel: 'rg', needs: [need(NIC_WRITE, 'network'), need(PIP_JOIN, 'network')], ...LRO },
      { call: 'publicIPAddresses.beginDeleteAndWait', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO, note: 'compensation: only the IP this call created' },
      { call: 'publicIPAddresses.beginDelete', scopeLevel: 'rg', needs: [need(PIP_DELETE, 'network')], ...LRO, note: 'compensation: only the IP this call created' },
    ],
    usedBy: ['POST mt/vms/:id/network/attach-ip (money switch)', 'live create saga, public box'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.stampOrgOnPublicIp', identity: 'app',
    operations: [
      { call: 'publicIPAddresses.get', scopeLevel: 'rg', needs: [need(PIP_READ, 'network')] },
      { call: 'publicIPAddresses.updateTags', scopeLevel: 'rg', needs: [need(PIP_WRITE, 'network')], note: 'a tags-only PATCH through the ownership write ledger (ALLOW_LIVE_TAG_WRITES); synchronous in the SDK (no poller); governance documents that this leg rides network' },
    ],
    usedBy: ['adopt (MtGovernanceService.propagateClaimToChildren) — POST mt/governance/adopt'],
  },
  {
    module: NETWORK, method: 'AzureNetworkService.detachPublicIp', identity: 'app',
    operations: [
      { call: 'networkInterfaces.get', scopeLevel: 'rg', needs: [need(NIC_READ, 'network')] },
      { call: 'networkInterfaces.beginCreateOrUpdateAndWait', scopeLevel: 'rg', needs: [need(NIC_WRITE, 'network')], ...LRO },
    ],
    usedBy: ['POST mt/vms/:id/network/detach-ip'],
  },

  // ── raw ARM calls with the app identity ─────────────────────────────────────────────────────────────────────────
  {
    module: 'azure/azure-placement.service.ts', method: 'AzurePlacementService.getSpotPlacementScores', identity: 'app',
    operations: [{
      call: 'POST /subscriptions/{subscriptionId}/providers/Microsoft.Compute/locations/{wanted}/placementScores/spot/generate',
      apiVersion: '{apiVersion}', scopeLevel: 'subscription', needs: [need(PLACEMENT_SCORE, 'catalog', 'listed unconfirmed in plan GRANT-1')],
      note: 'scores spot capacity; creates or changes no resource (owner answer SCORE=INCLUDE)',
    }],
    usedBy: ['create wizard capacity hint (MtVmOpsService.placementAdvice)'],
  },
  {
    module: 'azure/azure-quota.service.ts', method: 'AzureQuotaService.requestSpotVcpuIncrease', identity: 'app',
    operations: [{
      call: 'PUT /subscriptions/{subscriptionId}/providers/Microsoft.Compute/locations/{region}/providers/Microsoft.Quota/quotas/{limitKey}',
      apiVersion: '{apiVersion}', scopeLevel: 'subscription', needs: [need(QUOTA_WRITE, 'quota-request')],
    }],
    usedBy: ['POST mt/vms/:id/quota-increase — NOT for express accounts: refused before any Azure call (AC3b; the bundle is outside the express manifest)'],
  },
  {
    module: 'mt-events/provider-registration.ts', method: 'AzureResourceProviders.read', identity: 'app',
    operations: [{ call: 'GET /subscriptions/{subscriptionId}/providers/{namespace}', apiVersion: '2021-04-01', scopeLevel: 'subscription', needs: [need(PROVIDERS_READ, 'provider-status', 'listed unconfirmed in plan GRANT-1')] }],
    usedBy: ['Event Grid prerequisite check (EventSourcePrereqService) — mt/event-sources', 'GRANT-1 W3: express account re-check re-reads Microsoft.Compute/Microsoft.Network status (MtAccountsService.refreshProviderReadiness) — POST mt/accounts/:id/recheck and the access-watch worker'],
  },
  {
    module: 'pricing/azure-regions.ts', method: 'AzureRegions.listRegions', identity: 'app',
    operations: [{ call: 'GET /subscriptions/{subscriptionId}/locations', apiVersion: '2022-12-01', scopeLevel: 'subscription', needs: [need(LOCATIONS_READ, 'catalog', 'listed unconfirmed in plan GRANT-1')] }],
    usedBy: ['GET mt/cost/regions (RegionCatalogService.list — create wizard)'],
  },
  {
    module: 'pricing/cost-management.service.ts', method: 'CostManagementService.query', identity: 'app',
    operations: [{
      call: 'POST /subscriptions/{subscriptionId}/providers/Microsoft.CostManagement/query', apiVersion: '2023-11-01', scopeLevel: 'subscription',
      needs: [need(COST_QUERY, 'cost-billed', 'query/read vs query/action is unconfirmed (plan GRANT-1)')],
    }],
    usedBy: ['billed actuals (month to date, subscription total, a month) — GET mt/cost*, account re-check cost probe, finance'],
  },
  {
    module: 'pricing/vm-sku-inventory.ts', method: 'AzureVmSkuInventory.listVmSizes', identity: 'app',
    operations: [{ call: 'resourceSkus.list', scopeLevel: 'subscription', needs: [need(SKUS_READ, 'catalog')] }],
    usedBy: ['GET mt/cost/vm-sizes (VmSizeCatalogService.catalog — create wizard)'],
  },
  {
    module: INVENTORY, method: 'AzureInventory.listAllResourceGroups', identity: 'app',
    operations: [
      { call: 'GET /subscriptions/{subscriptionId}/resourcegroups', apiVersion: '2021-04-01', scopeLevel: 'subscription', needs: [need(GROUPS_READ, 'observe')], note: NOT_FOR_BOUND_EXPRESS },
      { call: 'GET <nextLink>', apiVersion: null, scopeLevel: 'subscription', needs: [need(GROUPS_READ, 'observe')], note: 'the next page of the same listing' },
    ],
    usedBy: ['GET mt/accounts/:id/resource-groups (picker; a bound express account gets its group from the account record instead)'],
  },
  {
    module: INVENTORY, method: 'AzureInventory.checkAccess', identity: 'app',
    operations: [
      { call: 'GET /subscriptions/{subscriptionId}/resourceGroups/{scopeRg}/providers/Microsoft.Authorization/permissions', apiVersion: '2022-04-01', scopeLevel: 'rg', needs: [], noActionNeeded: 'a principal may always read its own effective permissions — no role is needed (plan GRANT-1, D2=SELF)' },
      { call: 'GET /subscriptions/{subscriptionId}/providers/Microsoft.Authorization/permissions', apiVersion: '2022-04-01', scopeLevel: 'subscription', needs: [], noActionNeeded: 'a principal may always read its own effective permissions — no role is needed (plan GRANT-1, D2=SELF)' },
      { call: 'GET <nextLink>', apiVersion: null, scopeLevel: 'account-scope', needs: [], noActionNeeded: 'the next page of the same self-read' },
    ],
    usedBy: ['account re-check write probe (MtAccountsService.probeWriteAccess) — POST mt/accounts/:id/recheck'],
  },
  {
    module: INVENTORY, method: 'readDenyPages', identity: 'app',
    operations: [
      { call: 'GET {scope}/providers/Microsoft.Authorization/denyAssignments', apiVersion: '2022-04-01', scopeLevel: 'account-scope', needs: [need(DENY_READ, 'safety-reads')] },
      { call: 'GET <nextLink>', apiVersion: null, scopeLevel: 'account-scope', needs: [need(DENY_READ, 'safety-reads')], note: 'the next page of the same listing' },
    ],
    usedBy: ['the access re-check deny read (readDenyAssignments ← AzureInventory.checkAccess)'],
  },

  // ── ADMINISTRATOR token: express setup (never mapped to app bundles) ────────────────────────────────────────────
  // The customer administrator's own rights decide these; the app never holds this token after setup (EXPRESS-TOKEN-
  // CUSTODY = KORU). Listed so the inventory is complete and a new administrator call is reviewed like any other.
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.discover', identity: 'administrator',
    operations: [
      { call: 'GET /subscriptions', apiVersion: '2022-12-01', scopeLevel: 'tenant', needs: [], noActionNeeded: 'lists only the subscriptions the signed-in administrator already holds a role on' },
      { call: 'GET /subscriptions/{subscriptionId}/resourcegroups', apiVersion: '2021-04-01', scopeLevel: 'subscription', needs: [recorded(GROUPS_READ)] },
    ],
    usedBy: ['express connect discovery (subscription and resource-group pickers) — mt/express'],
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.permissionRows', identity: 'administrator',
    operations: [{ call: 'GET /subscriptions/{subscriptionId}/providers/Microsoft.Authorization/permissions', apiVersion: '2022-04-01', scopeLevel: 'subscription', needs: [], noActionNeeded: 'the administrator reading their own effective permissions needs no role' }],
    usedBy: ['express discovery: "may write roles" (blocking) and "may register a provider" (advisory)'],
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.readProviderState', identity: 'administrator',
    operations: [{ call: 'GET /subscriptions/{subscriptionId}/providers/{namespace}', apiVersion: '2021-04-01', scopeLevel: 'subscription', needs: [recorded(PROVIDERS_READ)] }],
    usedBy: ['express discovery provider advisory', 'the provider-registration step of the grant (GRANT-1 W3)'],
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.registerProviders', identity: 'administrator',
    operations: [{ call: 'POST /subscriptions/{subscriptionId}/providers/{namespace}/register', apiVersion: '2021-04-01', scopeLevel: 'subscription', needs: [recorded(PROVIDER_REGISTER)], note: 'ALLOW_LIVE_ROLE_GRANT checked immediately before dispatch' }],
    usedBy: ['the provider-registration step of the express grant (GRANT-1 W3)'],
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.grantOne', identity: 'administrator',
    operations: [
      { call: 'GET {scope}/providers/Microsoft.Authorization/roleAssignments/{assignmentId}', apiVersion: '2022-04-01', scopeLevel: 'account-scope', needs: [recorded(ROLE_ASSIGNMENT_READ)] },
      { call: 'GET {scope}/providers/Microsoft.Authorization/roleDefinitions/{roleGuid}', apiVersion: '2022-04-01', scopeLevel: 'account-scope', needs: [recorded(ROLE_DEFINITION_READ)] },
      { call: 'PUT {scope}/providers/Microsoft.Authorization/roleDefinitions/{roleGuid}', apiVersion: '2022-04-01', scopeLevel: 'account-scope', needs: [recorded(ROLE_DEFINITION_WRITE)] },
      { call: 'PUT {scope}/providers/Microsoft.Authorization/roleAssignments/{assignmentId}', apiVersion: '2022-04-01', scopeLevel: 'account-scope', needs: [recorded(ROLE_ASSIGNMENT_WRITE)] },
    ],
    usedBy: ['the express grant (machine role at the chosen scope, read-only role at the subscription; ALLOW_LIVE_ROLE_GRANT)'],
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.pages', identity: 'administrator', operations: [], usedBy: ['discovery and the grant-permission read (EntraExpressArmPort)'],
    wrapper: { urlArg: 0, urlKind: 'absolute', verb: 'GET', pages: { nextLink: ['nextLink'] }, reason: 'follows Azure listing pages with the administrator token: callers pass literal URLs (checked at the call), each nextLink goes through armFetch, which refuses any destination that is not ARM' },
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.get', identity: 'administrator', operations: [], usedBy: ['pages, grantOne read-backs'],
    wrapper: { urlArg: 0, urlKind: 'absolute', verb: 'GET', reason: 'one classified GET with the administrator token; every caller passes a URL the gate resolves at the call (or a page link, see pages)' },
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.readOptional', identity: 'administrator', operations: [], usedBy: ['grantOne reconciliation reads'],
    wrapper: { urlArg: 0, urlKind: 'absolute', verb: 'GET', reason: 'a GET where 404 means absent, with the administrator token; callers pass the role definition / assignment URL, resolved at the call' },
  },
  {
    module: EXPRESS_ADAPTER, method: 'EntraExpressArmPort.put', identity: 'administrator', operations: [], usedBy: ['grantOne role definition and assignment writes'],
    wrapper: { urlArg: 0, urlKind: 'absolute', verb: 'PUT', reason: 'the grant PUT with the administrator token (ALLOW_LIVE_ROLE_GRANT checked by the caller); callers pass the role definition / assignment URL, resolved at the call' },
  },

  // ── SIGNED-IN USER's delegated token: the interactive connection (never mapped to app bundles) ──────────────────
  // The user's own Azure RBAC decides these, per request; nothing here is granted to the app.
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.callback', identity: 'signed-in-user',
    operations: [
      { call: 'GET /subscriptions', apiVersion: '2022-12-01', scopeLevel: 'tenant', needs: [], noActionNeeded: 'lists only the subscriptions the user already holds a role on' },
      { call: 'GET /tenants', apiVersion: '2022-12-01', scopeLevel: 'tenant', needs: [], noActionNeeded: 'lists the directories the user belongs to; no Azure role is involved' },
      { call: 'GET /subscriptions/{subscriptionId}/resourcegroups', apiVersion: '2022-09-01', scopeLevel: 'subscription', needs: [recorded(GROUPS_READ)], note: 'renewal: the saved group is still visible' },
    ],
    usedBy: ['interactive sign-in callback (mt/azure-interactive)'],
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.configure', identity: 'signed-in-user',
    operations: [{ call: 'GET /subscriptions/{subscriptionId}/resourcegroups', apiVersion: '2022-09-01', scopeLevel: 'subscription', needs: [recorded(GROUPS_READ)] }],
    usedBy: ['interactive connection scope choice (mt/azure-interactive)'],
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.resourceGroups', identity: 'signed-in-user',
    operations: [{ call: 'GET /subscriptions/{subscription}/resourcegroups', apiVersion: '2022-09-01', scopeLevel: 'subscription', needs: [recorded(GROUPS_READ)] }],
    usedBy: ['interactive resource-group picker (mt/azure-interactive)'],
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.listResources', identity: 'signed-in-user',
    operations: [
      { call: 'GET /subscriptions/{subscription}/resourceGroups/{resourceGroup}/providers/Microsoft.Compute/virtualMachines', apiVersion: '2024-07-01', scopeLevel: 'rg', needs: [recorded(VM_READ)] },
      { call: 'GET /subscriptions/{subscription}/providers/Microsoft.Compute/virtualMachines', apiVersion: '2024-07-01', scopeLevel: 'subscription', needs: [recorded(VM_READ)] },
    ],
    usedBy: ['interactive VM list (AzureInteractiveVmService.list)'],
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.vmRequest', identity: 'signed-in-user',
    operations: [
      { call: 'GET {resourceId}', apiVersion: '2024-07-01', scopeLevel: 'rg', needs: [recorded(VM_READ), recorded(VM_INSTANCE_VIEW, UNSURE_INSTANCE_VIEW)] },
      { call: 'POST {resourceId}/{action}', apiVersion: '2024-07-01', scopeLevel: 'rg', needs: [recorded(VM_START), recorded(VM_DEALLOCATE)], note: '{action} is start or deallocate' },
    ],
    usedBy: ['interactive VM details, enroll and power (AzureInteractiveVmService)'],
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.request', identity: 'signed-in-user', operations: [], usedBy: ['every interactive ARM read and power POST'],
    wrapper: { urlArg: 1, urlKind: 'arm-path', verb: { arg: 2 }, reason: 'the one interactive ARM request: the path is resolved against ARM\'s origin and refused unless it stays there; callers pass the path and verb, resolved at the call' },
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.listWithToken', identity: 'signed-in-user', operations: [], usedBy: ['interactive listings'],
    wrapper: { urlArg: 1, urlKind: 'arm-path', verb: 'GET', pages: { nextLink: ['body', 'nextLink'] }, reason: 'pages a listing with the user\'s token; each next page must keep the SAME path on ARM\'s origin (checked before the request); callers pass the first path, resolved at the call' },
  },
];

// ── REVIEWED HAND-OFFS (see `AzureReviewedHandoff`): every place listed here is excused by name, and only it ─────────
/** One reason, shared by the interactive service's in-memory registries (each entry below names its field). */
const INTERACTIVE_REGISTRY = 'The interactive service keeps its sign-ins and connections in in-memory fields; the class\'s other methods read them back. '
  + 'What they were seen to do with it (read 2026-10-08, not checked by the gate): count it, look it up, mark `cancelled`, delete it, or '
  + 'start a NEW request of their own (resolved at that request). NOT PROVEN by the gate: it does not follow the other methods that read the '
  + 'field, so it does not prove none of them changes the scope this request reads.';

/** One reason, shared by the inventory adapter's injected credential source (each entry below names its method). */
const INVENTORY_CREDENTIAL_SOURCE = 'The adapter\'s credential source is INJECTED (a constructor parameter): AzureSeamFactory.forContext wires it to '
  + '`identity.credentialFor(acct)` (azure-seam-factory.ts), which resolves the account record and mints a credential from it. What IS true '
  + '(read 2026-10-08, review 8G3): the line before the hand-off copies `acct.accountScopeId` into `account.subscriptionId` '
  + '(accountRefV1ToAzureAccountRef, azure-locator.ts), so a change to `acct` after the hand-off would not reach this request — but the gate '
  + 'cannot see order (it is flow-insensitive), so it counts the hand-off. NOT PROVEN by the gate: it sees the source only by its type, so '
  + 'an injected implementation that rewrote `acct` before that copy, or anything else it reaches, would not be seen.';

export const AZURE_REVIEWED_HANDOFFS: readonly AzureReviewedHandoff[] = [
  {
    module: 'providers/azure/azure-inventory.ts', method: 'AzureInventory.listAllResourceGroups', site: 'this.credentialFor(acct)', handed: 'acct',
    handedIs: { kind: 'parameter', of: 'AzureInventory.listAllResourceGroups' },
    reason: INVENTORY_CREDENTIAL_SOURCE,
  },
  {
    module: 'providers/azure/azure-inventory.ts', method: 'AzureInventory.checkAccess', site: 'this.credentialFor(acct)', handed: 'acct',
    handedIs: { kind: 'parameter', of: 'AzureInventory.checkAccess' },
    reason: INVENTORY_CREDENTIAL_SOURCE,
  },
  {
    module: EXPRESS_ADAPTER, method: 'journal', site: "step.checkpoint(entry, kind === 'fenced', budget)", handed: 'step',
    handedIs: { kind: 'parameter', of: 'EntraExpressArmPort.registerProviders' },
    reason: 'The provider step\'s journal callback, inside registerProviders. `step` is registerProviders\' parameter and its `namespaces` feed '
      + '`POST …/providers/{namespace}/register`. Its only implementation today is the closure ExpressConnectService.grant passes as the step\'s '
      + '`checkpoint` (express-connect.service.ts): it fences and journals the entry it is given, and does not touch the step. NOT PROVEN by '
      + 'the gate: it reaches the callback only through the ExpressProviderStep interface, so an implementation that rewrote `step.namespaces` '
      + 'would not be seen.',
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.callback', site: 'this.inFlight.add(p)', handed: 'p',
    handedIs: { kind: 'local', of: 'AzureInteractiveConnectService.callback' },
    reason: `\`inFlight\`: the exchanges in progress, so a shutdown, sign-out or disconnect can mark them cancelled. \`p\`'s renewing scope feeds the renewal's resource-group check. ${INTERACTIVE_REGISTRY}`,
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.continueAuthorization', site: 'this.pending.set(state, p)', handed: 'p',
    handedIs: { kind: 'parameter', of: 'AzureInteractiveConnectService.continueAuthorization' },
    reason: `\`pending\`: sign-ins waiting for Microsoft's return, taken back out by \`callback\` (which this gate follows from there). ${INTERACTIVE_REGISTRY}`,
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.callback', site: 'this.discoveries.set(discoveryId, { pending: p, directories })',
    handed: '{ pending: p, directories }', handedIs: { kind: 'local', of: 'AzureInteractiveConnectService.callback' },
    reason: `\`discoveries\`: a sign-in parked for the directory picker (\`selectDirectory\`), which takes \`pending\` back out to continue it. ${INTERACTIVE_REGISTRY}`,
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.callback', site: 'this.connections.set(p.fromConnection, c)', handed: 'c',
    handedIs: { kind: 'local', of: 'AzureInteractiveConnectService.callback' },
    reason: `\`connections\`: the published connection (a renewal replaces the old one), which holds the sign-in as \`pending\` until it is cleared. ${INTERACTIVE_REGISTRY}`,
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.callback', site: 'this.connections.set(connectionId, c)', handed: 'c',
    handedIs: { kind: 'local', of: 'AzureInteractiveConnectService.callback' },
    reason: `\`connections\`: the newly published connection, which holds the sign-in as \`pending\` until it is cleared. ${INTERACTIVE_REGISTRY}`,
  },
  {
    module: INTERACTIVE, method: 'AzureInteractiveConnectService.ensureFresh', site: 'this.renewals.set(c, task)', handed: 'c',
    handedIs: { kind: 'parameter', of: 'AzureInteractiveConnectService.ensureFresh' },
    reason: `\`renewals\`: the token renewal in progress per connection; \`c\` is only its KEY (looked up with get/has/delete, never read back out). \`c\`'s scope feeds the interactive listings. ${INTERACTIVE_REGISTRY}`,
  },
];
