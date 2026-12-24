import { ClientCertificateCredential, ClientSecretCredential, TokenCredential } from '@azure/identity';
import type { GrantScope } from '../org/capabilities/grant-scope';

/**
 * GRANT-1 (approved 2026-10-08, `design/OAUTH-EXPRESS-CONNECT-DESIGN.md` top section) — an account whose listings must
 * stay inside ONE resource group. See `AccountRef.listingPolicy`.
 */
export interface AzureListingPolicy {
  readonly kind: 'resource-group';
  readonly resourceGroup: string;
}

/** Where a listing actually looked — what a caller needs to tell "none found in <rg>" from "none exists". */
export type AzureListingScope = { readonly kind: 'subscription' } | AzureListingPolicy;

/** Minimal credential descriptor (secret/cert already decrypted by the caller). */
export interface AccountRef {
  subscriptionId: string;
  tenantId: string;
  /** The granted RBAC scope's resource group (wizard Step-5, stored on the account). Present → VM lists use
   *  `virtualMachines.list(rg)`; absent/null → subscription-wide `listAll()`. An RG-scoped role may not authorize a
   *  subscription-wide list, so the stored scope drives the call (wizard-v2 Round-3, codex round-2). */
  scopeRg?: string | null;
  // The host-CLI ('cli') credential model is REMOVED — an account must bring its OWN credential, never piggyback on
  // the host operator's `az login` (over-privileged + meaningless multi-tenant, §5.3). So every account is a service
  // principal: authenticated by a pre-minted TokenCredential (WIF/sp, from MtAzureCredentialFactory) or an sp secret/cert.
  source: 'sp';
  spClientId?: string;
  spSecret?: string;
  spCertPem?: string; // alternative to spSecret — a PEM client certificate (no secret rotation)
  /**
   * The credential-bearing port (seam-rewire-DESIGN §1.3 Option A): an ALREADY-CONSTRUCTED, opaque
   * `@azure/identity` TokenCredential the provider adapter minted internally via `IdentityModelV1.credentialFor`
   * (which delegates to the one decrypt seam, `MtAzureCredentialFactory`). When present, `credentialFor` uses it
   * directly and the existing decrypt-from-`spSecret`/`spCertPem` path is BYPASSED — so a SECRETLESS `AccountRefV1`
   * (which carries no `spSecret`/`spCertPem`) can still drive a live ARM client without ever putting a decrypted
   * string secret on this ref. It is an INWARD CAPABILITY HANDLE — NEVER serialized, NEVER logged, NEVER persisted;
   * it lives only for the lifetime of the call. The cloud-agnostic `AccountRefV1` stays secretless/credential-less
   * by contract (§5.3) — this field is on the Azure-INTERNAL `AccountRef` only.
   */
  tokenCredential?: TokenCredential;
  /** Inward, non-secret cache partition minted from the resolved account and credential generation. */
  costCacheIdentity?: string;
  /**
   * GRANT-1 listing policy. Present ONLY for an express account bound to a resource group; absent means the
   * subscription-wide listings every account made before this field existed, unchanged.
   *
   * WHY A FIELD OF ITS OWN, and not read off `scopeRg`. `scopeRg` is set for other routes too (a manually granted
   * service principal can be narrowed to a group), and those accounts keep their subscription-wide snapshot and
   * Bastion listings, which their grant may cover. This ref has no route discriminator and the credential factory
   * maps express and non-express accounts to the same `source: 'sp'`, so "is this the express role, bound to one
   * group?" cannot be answered here — it is answered from the stored account record by `listingPolicyFor` and carried
   * in. TRUSTED, server-derived input: never built from a request body or a query string.
   */
  listingPolicy?: AzureListingPolicy;
}

/**
 * Derive the listing policy from the STORED account record — the only source it may come from.
 *
 * Both conditions are required, and they are not the same condition: `connectRoute === 'express'` says the role is
 * the one we authored (whose machine part lives at the bound group, owner answer SCOPE=RG), and a non-empty `scopeRg`
 * says which group. A subscription-scoped express account (`scopeRg: null`) and any non-express account return
 * `undefined` and keep today's calls exactly.
 */
export function listingPolicyFor(account: { connectRoute?: 'express'; scopeRg?: string | null }): AzureListingPolicy | undefined {
  if (account.connectRoute !== 'express') return undefined;
  const resourceGroup = typeof account.scopeRg === 'string' ? account.scopeRg.trim() : '';
  return resourceGroup ? { kind: 'resource-group', resourceGroup } : undefined;
}

/** The ref with the account's listing policy attached — the same object, untouched, when there is none. */
export function withListingPolicy(ref: AccountRef, account: { connectRoute?: 'express'; scopeRg?: string | null }): AccountRef {
  const listingPolicy = listingPolicyFor(account);
  return listingPolicy ? { ...ref, listingPolicy } : ref;
}

/** Where a listing for this account looks: the bound group, or the whole subscription. */
export function listingScopeOf(account: AccountRef): AzureListingScope {
  return account.listingPolicy ?? { kind: 'subscription' };
}

/**
 * The grant scope a resource-group-bound express account may WRITE in, for `assertInGrantScope`/
 * `resourceInGrantScope` (one rule for "is this resource inside the grant", not a second copy here). Null when the
 * account has no such binding — the write is then left to the account's own grant, as before.
 */
export function boundGrantScope(account: AccountRef): GrantScope | null {
  return account.listingPolicy
    ? { subscriptionId: account.subscriptionId, resourceGroup: account.listingPolicy.resourceGroup }
    : null;
}

export const ARM_SCOPE = 'https://management.azure.com/.default';

/**
 * The ONE place that turns an account into an Azure credential (§5.3 — credential handling lives in a single seam,
 * shared by every ARM client: compute, network, …). Every account is a service principal, authenticated by EITHER a
 * pre-minted TokenCredential (WIF/sp, minted upstream by MtAzureCredentialFactory) OR an sp client secret OR a client
 * CERTIFICATE (secret/cert already decrypted upstream; a cert avoids secret rotation). The host `az login` ('cli')
 * model is REMOVED — the operator's session must never back a tenant's account.
 */
export function credentialFor(account: AccountRef): TokenCredential {
  // FIRST branch (the credential-bearing port — seam-rewire-DESIGN §1.3 Option A): if the provider adapter already
  // minted a TokenCredential internally (via IdentityModelV1.credentialFor → MtAzureCredentialFactory) and attached
  // it to this Azure-internal ref, use it directly. This is the WIF / secretless path.
  if (account.tokenCredential) {
    return account.tokenCredential;
  }
  // Otherwise decrypt-from-secret/cert (the direct sp path). No host-CLI fallback: an account with no credential is an
  // error, NOT a silent escalation to the operator's identity.
  if (!account.spClientId) {
    throw new Error('Service-principal account missing client id');
  }
  // certificate takes precedence when present (no client secret to rotate)
  if (account.spCertPem) {
    return new ClientCertificateCredential(account.tenantId, account.spClientId, { certificate: account.spCertPem });
  }
  if (!account.spSecret) {
    throw new Error('Service-principal account missing client secret or certificate');
  }
  return new ClientSecretCredential(account.tenantId, account.spClientId, account.spSecret);
}
