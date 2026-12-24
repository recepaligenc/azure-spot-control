/**
 * Azure locator + AccountRef mapping helpers — the PURE §3.6 edge that turns the seam's cloud-agnostic shapes into
 * the params the EXISTING Azure services already take. The seam carries an opaque, grammar-validated ARM id; the
 * existing `AzureComputeService.start/getManagedVm/casOverrideTag` take `(account, rg, name)` as SEPARATE params, so
 * the adapter parses `{resourceGroup, name}` out of the ARM-id grammar here (the Azure analog of `aws-arn.arnToLocator`).
 *
 * The grammar is the SAME `VM_RESOURCE_ID` the event adapter (`azure-event-adapter.ts`) already uses — re-stated here
 * so the power seam and the event seam agree on "well-formed" with no drift (global §1.4). A free-form / traversal /
 * injected id does NOT parse → null, so a malformed id never reaches the existing SDK service.
 */
import type { AccountRefV1, ProviderCredentialV1 } from '../provider-seam';
import type { AccountRef } from '../../azure/azure-credential';
import type { TokenCredential } from '@azure/identity';

/**
 * The full Azure VM resource-id grammar (T6) — a usable id MUST be a well-formed
 * `/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Compute/virtualMachines/<name>` id. Identical to
 * `azure-event-adapter.ts`'s `VM_RESOURCE_ID` (one grammar across the power + event seams).
 */
export const VM_RESOURCE_ID =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Compute\/virtualMachines\/([^/]+)$/i;

export function isWellFormedVmId(id: unknown): boolean {
  return typeof id === 'string' && VM_RESOURCE_ID.test(id);
}

/** The parsed coordinates the existing AzureComputeService takes as separate params. */
export interface AzureVmLocator {
  subscriptionId: string;
  resourceGroup: string;
  name: string;
}

/**
 * Parse `{subscriptionId, resourceGroup, name}` out of the canonical ARM id, or null when the id is not a
 * well-formed VM resource id (the grammar gate — never trust a free-form/parallel field).
 */
export function armIdToLocator(resourceId: unknown): AzureVmLocator | null {
  if (typeof resourceId !== 'string') return null;
  const m = VM_RESOURCE_ID.exec(resourceId);
  if (!m) return null;
  return { subscriptionId: m[1], resourceGroup: m[2], name: m[3] };
}

/**
 * Map the cloud-agnostic `AccountRefV1` → the existing Azure `AccountRef` the services consume. (Returns an
 * `AccountRef`, NOT an `AccountDoc` — named accordingly; the encrypted-cred record is the `AccountDoc` in
 * accounts.repo.ts.)
 *
 * SECRETLESS BY DESIGN (§5.3): the runtime SECRET (`spSecret`/`spCertPem`) is NEVER carried on the `AccountRefV1`,
 * so the `AccountRef` this returns is intentionally credential-less (only `subscriptionId`/`tenantId`/`spClientId`).
 * The secret is supplied separately, per-call, by the DECRYPT path — `MtAzureCredentialFactory.credentialFor(AccountDoc)`
 * (the one decrypt seam, mirrored by `AzureIdentityModel`). ⚠️ REWIRE-WAVE CONTRACT: a future wiring that hands this
 * bare ref straight to the live `AzureComputeService`/`CostManagementService` would fail in `credentialFor`
 * (azure-credential.ts — "missing client secret or certificate"). The real wiring MUST route credentials through that
 * decrypt path or a credential-bearing port/factory (the Azure analog of the AWS `ec2For` factory), NOT through this
 * mapper. `source: 'sp'` because multi-tenant Azure accounts are service principals (`cli` is host-identity, meaningless MT).
 */
export function accountRefV1ToAzureAccountRef(acct: AccountRefV1): AccountRef {
  if (acct.provider !== 'azure') {
    throw new Error('AzureProvider adapters can only act on an Azure account');
  }
  if (typeof acct.accountScopeId !== 'string' || acct.accountScopeId.trim() === '') {
    throw new Error('Azure account is missing its subscription id (accountScopeId)');
  }
  return {
    subscriptionId: acct.accountScopeId,
    tenantId: acct.azureTenantId ?? '',
    source: 'sp',
    spClientId: acct.azureSpClientId,
    scopeRg: acct.azureScopeRg ?? null, // the stored RBAC scope — threads through to the scoped VM list
  };
}

/**
 * The credential-bearing-port ATTACH helper (seam-rewire-DESIGN §1.3 Option A). Given the secretless-derived Azure
 * `AccountRef` and the `ProviderCredentialV1` the adapter minted INTERNALLY via `IdentityModelV1.credentialFor`, it
 * threads the opaque, already-constructed `@azure/identity` TokenCredential onto the Azure-INTERNAL `AccountRef` only
 * (NEVER onto the cloud-agnostic `AccountRefV1` — that stays secretless/credential-less by contract, §5.3). When the
 * resulting ref reaches `azure-credential.ts:credentialFor`, its FIRST branch uses this pre-minted handle directly and
 * the decrypt path is bypassed — so a SECRETLESS ref can drive a live ARM client without ever carrying a string secret.
 * The handle is an INWARD CAPABILITY ONLY — never serialized, logged, or persisted; it lives for the call's lifetime.
 *
 * Refuses a non-azure / wrong-provider credential (defense-in-depth: an aws/gcp `ProviderCredentialV1` carries no
 * TokenCredential, so it could never have driven the Azure client — a mismatch is a wiring bug, never silently honored).
 */
export function toAzureAccountRefWithCred(account: AccountRef, cred: ProviderCredentialV1): AccountRef {
  if (cred.provider !== 'azure') {
    throw new Error('Azure adapter received a non-azure ProviderCredentialV1 (wrong-cloud credential)');
  }
  // the seam's azure credential carries an opaque @azure/identity TokenCredential (typed `unknown` on the union).
  return { ...account, tokenCredential: cred.tokenCredential as TokenCredential,
    ...(cred.cacheIdentity ? { costCacheIdentity: cred.cacheIdentity } : {}) };
}
