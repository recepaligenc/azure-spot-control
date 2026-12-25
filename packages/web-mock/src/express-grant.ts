// Mock parity for GRANT-1 (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, approved 2026-10-08): the manifest-v2 preview,
// the SCOPE=RG refusal, the provider-registration step and the express account summary — in the SHAPE the real API
// sends (`express-connect.service.ts` expressPreviewV3 / grant, `express-arm.adapter.ts` registerProviders,
// `express-account-status.ts`). Shared by the main handlers and the remediation module so both answer alike.
//
// Nothing here contacts Microsoft or Azure. Provider outcomes are chosen by the mock scenario, never observed.
import {
  EXPRESS_MACHINE_BUNDLES, EXPRESS_MANIFEST_VERSION, EXPRESS_PROVIDER_NAMESPACES, EXPRESS_SUBSCRIPTION_BUNDLES, expressRoleActions,
  mergeProviderResult, providerNeedsAction,
  type DiscoveryResultV1, type ExpressGrantPreviewV2, type ExpressGrantPreviewV3, type ExpressProviderJournalEntryV1,
  type ExpressProviderResultV1, type MtAccountExpressStatusV1,
} from '@idlezero/contracts';
import type { Scenario } from './scenarios';

/** The API's `ExpressScopeRefused` message, verbatim (a web test reads the API source and pins it). */
export const SCOPE_REFUSED = 'This connection grants machine access inside one resource group only. An account connected to a whole '
  + 'subscription keeps its earlier, smaller role; to use the current permissions, connect again and choose a '
  + 'resource group.';
/** The API's grant-time refusals, verbatim (`express-connect.service.ts` grant / chooseScope / discover). */
export const REVIEW_CURRENT_PREVIEW = 'review the current grant preview before granting';
export const MANIFEST_CHANGED = 'the permission manifest changed; review a new preview';
export const CHOOSE_FRESH_SCOPE = 'choose a scope from fresh discovery before granting';
export const DISCOVERY_REFUSED = 'authorization must complete before discovery; a started grant must keep its original preview';
export const GRANT_NOT_READY = 'grant is already running, cancelled, expired or not ready';
/** The API's discovery refusal for a re-authorization asked to read another subscription (400, express-connect.service.ts). */
export const REAUTH_KEEPS_SUBSCRIPTION = 'Reauthorization must keep the saved subscription and machine scope';
/** The API's `resumeSetup` refusal for a setup that is not resumable (400). */
export const NOT_RESUMABLE = 'this setup cannot be finished here; start a new connection';
/** The ONE application (client) id the mock's express connection uses — a deployment has exactly one. */
export const MOCK_EXPRESS_CLIENT = 'eeeeeeee-1111-2222-3333-444444444444';
/** The API's `requireBoundAccount` refusal (409): a re-authorization keeps the saved account's exact scope and identity. */
export const BOUND_REFUSAL = 'The existing connection changed or this older attempt has no identity binding. Restart permission setup from the saved connection.';
/** The exact machine scope a saved express account is bound to — what a re-authorization must keep. */
export const boundScopeOf = (row: { subscriptionId: string; scopeRg: string | null }) =>
  `/subscriptions/${row.subscriptionId}${row.scopeRg ? `/resourceGroups/${row.scopeRg}` : ''}`;

/**
 * What an older (v1) grant still holds beyond manifest v2. The API computes it from the frozen v1 action lists; a web
 * test recomputes it from the API source and pins this value. Shown only when the target was connected before.
 */
export const RETAINED_BEYOND_CURRENT: readonly string[] = ['Microsoft.Consumption/usageDetails/read'];

/** A deterministic 64-hex demo digest (FNV-1a over eight seeds) — binds content like the API's sha256, not secret. */
export function demoDigest(text: string): string {
  let out = '';
  for (let seed = 0; seed < 8; seed++) {
    let h = (0x811c9dc5 ^ Math.imul(seed + 1, 0x9e3779b1)) >>> 0;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}
const guidOf = (text: string) => { const h = demoDigest(text); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };
export const isResourceGroupScope = (scope: string) => /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+$/i.test(scope.trim());

/** The manifest-v2 preview (`v: 3`), built like the API's `expressPreviewV3` and bound by one digest over all of it. */
export function mockPreviewV3(input: { tenantId: string; clientId: string; subscriptionId: string; scope: string; connectedBefore: boolean }): ExpressGrantPreviewV3 {
  const subscriptionScope = `/subscriptions/${input.subscriptionId}`;
  const rg = /\/resourceGroups\/([^/]+)$/i.exec(input.scope)?.[1] ?? 'scope';
  const machineName = `Spot Gatekeeper v2 (${rg}) ${demoDigest(input.scope.toLowerCase()).slice(0, 8)}`;
  const readerName = `Spot Gatekeeper reader v3 ${demoDigest(subscriptionScope.toLowerCase()).slice(0, 8)}`;
  const value = {
    v: 3 as const, manifestVersion: EXPRESS_MANIFEST_VERSION, tenantId: input.tenantId, clientId: input.clientId,
    subscriptionId: input.subscriptionId, scope: input.scope,
    machineRole: { name: machineName, definitionId: `${input.scope}/providers/Microsoft.Authorization/roleDefinitions/${guidOf(`${input.scope}|${machineName}`)}` },
    subscriptionRole: { name: readerName, definitionId: `${subscriptionScope}/providers/Microsoft.Authorization/roleDefinitions/${guidOf(`${subscriptionScope}|${readerName}`)}` },
    machineBundles: [...EXPRESS_MACHINE_BUNDLES], subscriptionBundles: [...EXPRESS_SUBSCRIPTION_BUNDLES],
    machineActions: expressRoleActions(EXPRESS_MACHINE_BUNDLES), costActions: expressRoleActions(EXPRESS_SUBSCRIPTION_BUNDLES), costScope: subscriptionScope,
    providers: [...EXPRESS_PROVIDER_NAMESPACES], retainedBeyondCurrent: input.connectedBefore ? [...RETAINED_BEYOND_CURRENT] : [],
  };
  return { ...value, digest: demoDigest(JSON.stringify(value)) };
}

/**
 * The grant's preview check, in the API's order: a review must exist and match, the machine scope must be a resource
 * group (SCOPE=RG), and the digest is RECOMPUTED from the current manifest — a pre-GRANT-1 (v2) review never passes.
 * Returns the refusal message (a 400 in the API) or null.
 */
export function previewRefusal(preview: ExpressGrantPreviewV2 | ExpressGrantPreviewV3 | null | undefined, previewDigest: unknown,
  scope: string | null | undefined, recompute: (scope: string) => ExpressGrantPreviewV3): string | null {
  if (!preview || typeof previewDigest !== 'string' || !previewDigest || previewDigest !== preview.digest) return REVIEW_CURRENT_PREVIEW;
  if (!scope || !isResourceGroupScope(scope)) return SCOPE_REFUSED;
  return recompute(scope).digest === previewDigest ? null : MANIFEST_CHANGED;
}

/** W3 advisory in discovery, per scenario: the default can register; `provider-refused` may not; `provider-unknown` could not be read. */
export function mockProviderAdvisory(scenario: Scenario): Pick<DiscoveryResultV1, 'providerRegistration' | 'grantPermissionStatus' | 'signerCanAssignRoles'> {
  // R7W-B3: the signer's permission rows were READ and lack the role writes (and the register action): admin required.
  if (scenario === 'admin-required') return { grantPermissionStatus: 'admin-required', signerCanAssignRoles: false,
    providerRegistration: [{ namespace: 'Microsoft.Compute', observedState: 'Registered', mayRegister: 'no' },
      { namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' }] };
  if (scenario === 'provider-unknown') return { grantPermissionStatus: 'unknown', signerCanAssignRoles: false,
    providerRegistration: [{ namespace: 'Microsoft.Compute', observedState: 'Registered', mayRegister: 'unknown' },
      { namespace: 'Microsoft.Network', observedState: 'unreadable', mayRegister: 'unknown' }] };
  return { grantPermissionStatus: 'ready', signerCanAssignRoles: true,
    providerRegistration: [{ namespace: 'Microsoft.Compute', observedState: 'Registered', mayRegister: 'yes' },
      { namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: scenario === 'provider-refused' ? 'no' : 'yes' }] };
}

/**
 * The provider step the API runs after the role writes (`registerProviders`): Microsoft.Compute is already registered;
 * Microsoft.Network is read as NotRegistered, journaled at the fenced checkpoint, and registered — Azure accepts it
 * (`Registering`), refuses it (403 → refused-forbidden), or the answer is lost (sent-outcome-unknown), by scenario.
 */
export function mockProviderStep(subscriptionId: string, scenario: Scenario, now = new Date()): { results: ExpressProviderResultV1[]; journal: ExpressProviderJournalEntryV1[] } {
  const at = now.toISOString();
  const entry = (namespace: string, over: Partial<ExpressProviderJournalEntryV1>): ExpressProviderJournalEntryV1 => ({
    kind: 'provider-registration', subscriptionId, namespace, observedState: 'unreadable', observedAt: at, observedBy: 'administrator',
    dispatch: 'none', outcome: 'unknown', at, ...over });
  const compute = entry('Microsoft.Compute', { observedState: 'Registered', outcome: 'registered' });
  // The fenced step written just before the register request, marked as the API marks it (`before-dispatch`).
  const checkpoint = entry('Microsoft.Network', { observedState: 'NotRegistered', outcome: 'not-registered', stage: 'before-dispatch' });
  const network = scenario === 'provider-refused' ? entry('Microsoft.Network', { observedState: 'NotRegistered', dispatch: 'sent', outcome: 'refused-forbidden' })
    : scenario === 'provider-unknown' ? entry('Microsoft.Network', { observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown', outcome: 'unknown' })
      : entry('Microsoft.Network', { observedState: 'Registering', dispatch: 'sent', outcome: 'registering' });
  const result = (e: ExpressProviderJournalEntryV1): ExpressProviderResultV1 => ({ namespace: e.namespace, subscriptionId, observedState: e.observedState,
    outcome: e.outcome, dispatch: e.dispatch, observedAt: e.observedAt, observedBy: e.observedBy, asOf: e.at });
  return { results: [result(compute), result(network)], journal: [compute, checkpoint, network] };
}

// The API's readiness precedence rules, from the shared contracts module — one copy, never re-implemented here.
export { mergeProviderResult, providerNeedsAction };

/** What the mock stores per express account beyond its display row. */
export interface MockExpressGrantRecord {
  scopeRg: string | null;
  /** Absent = connected before GRANT-1 (manifest v1). */
  expressManifestVersion?: number;
  providerReadiness?: Record<string, ExpressProviderResultV1>;
}

/** Same as the API's `expressAccountStatus` for an express account. */
export function mockExpressStatus(row: MockExpressGrantRecord): MtAccountExpressStatusV1 {
  const installed = row.expressManifestVersion ?? 1;
  const providers = EXPRESS_PROVIDER_NAMESPACES.flatMap((ns) => row.providerReadiness?.[ns] ? [row.providerReadiness[ns]] : []);
  return {
    installedManifestVersion: installed, currentManifestVersion: EXPRESS_MANIFEST_VERSION,
    permissionsNeedUpdate: installed < EXPRESS_MANIFEST_VERSION, updateRequiresNewConnection: !row.scopeRg, providers,
    providerActionNeeded: installed >= EXPRESS_MANIFEST_VERSION && EXPRESS_PROVIDER_NAMESPACES.some((ns) => providerNeedsAction(row.providerReadiness?.[ns])),
  };
}

/** A completed grant: the account now holds manifest v2 and the merged provider readiness. */
export function recordGrant(row: MockExpressGrantRecord, results: readonly ExpressProviderResultV1[]): void {
  row.expressManifestVersion = EXPRESS_MANIFEST_VERSION;
  const readiness = { ...(row.providerReadiness ?? {}) };
  for (const result of results) readiness[result.namespace] = mergeProviderResult(readiness[result.namespace], result);
  row.providerReadiness = readiness;
}

/**
 * The API's capability-status W4 reason for a `create` capability on an express account still on manifest v1
 * (`capability-status.ts` with `EXPRESS_V1_CANNOT.create`). A web test reads both API files and pins this text.
 */
export const EXPRESS_V1_CANNOT_CREATE = 'creating a box writes a virtual network, network card, public IP and security group; the v1 role has no network write';
export const expressV1MissingReason = (cannot: string, scopeRg: string | null | undefined) => scopeRg
  ? `this connection's confirmed permissions do not include it (${cannot}) — update the permissions: an Azure administrator signs in again and approves the current set`
  : `this connection's confirmed permissions do not include it (${cannot}) — this connection covers a whole subscription, which cannot be updated in place: connect again and choose a resource group`;
