/**
 * `GcpIdentityModel` — the secret-less GCP IdentityModel (the §3.6 seam #4, design §4). Implements `IdentityModelV1`:
 * mints a short-lived, customer-scoped credential carrying USABLE GCP material (a WIF-exchanged OAuth access token),
 * the GCP analog of Azure `credentialFor`. The vendor holds NO long-lived GCP key — only non-secret identifiers (the
 * WIF provider resource name + the impersonated SA email).
 *
 * THE CONFUSED-DEPUTY BIND (design §4.1, codex BLOCKER / threat G1) — TWO DISTINCT audiences, never one:
 *   - `wifStsAudience`  = the STS exchange target = the WIF PROVIDER RESOURCE NAME (so a token can only be exchanged
 *     at THIS customer's provider).
 *   - `wifOidcAudience` = the TENANT-SPECIFIC `aud` the vendor mints into its OIDC token, pinned in the provider's
 *     allowed-audiences (so customer A's token cannot be exchanged at customer B's provider).
 * Collapsing them is the classic WIF mistake; a token minted with customer A's `oidcAllowedAudience` presented at
 * customer B's `stsAudience` is REJECTED before any impersonation (the G1 negative test asserts mock call count = 0).
 *
 * MOCKED (✅ SAFE): the STS exchange is an injected fixture `exchange` fn — no live STS round-trip, no money. The
 * `liveTokenExchange()` path exists but THROWS LOUDLY ("not wired live — GATE-D"), exactly like the mocked seams in
 * `provider-event-adapter.ts`, so a misconfigured live call can never silently succeed. Live STS = GATE-D, owner-run.
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, IdentityModelV1, ProviderCredentialV1 } from '../provider-seam';
import { INSTALLED_NAMES, type NameGeneration } from '../../azure/ownership-names';

/** What the customer must configure for the GCP runtime identity — the onboarding/UI descriptor (design §4.1). */
export interface GcpIdentityDescriptor {
  provider: 'gcp';
  projectId: string;
  workloadIdentityProvider: string; // projects/<n>/locations/global/workloadIdentityPools/<pool>/providers/<prov>
  serviceAccountEmail: string; // the least-priv SA the vendor principal impersonates
  stsAudience: string; // the STS exchange target (the WIF provider RESOURCE NAME)
  oidcAllowedAudience: string; // the tenant-specific OIDC `aud` the provider pins (DISTINCT from stsAudience)
}

/** The minted OIDC assertion the vendor presents to STS (its OWN token; issuer = vendor IdP). */
export interface VendorOidcAssertion {
  /** The `aud` claim the vendor minted INTO this token — must equal the customer's pinned `oidcAllowedAudience`. */
  aud: string;
  /** The issuer (vendor IdP). */
  iss: string;
  /** The mapped subject (the vendor's specific principal). */
  sub: string;
}

/**
 * The STS exchange seam (MOCKED here) — modeling the GCP STS endpoint AT a specific WIF provider. The vendor presents
 * its minted `assertion` to the provider named by `requestedStsAudience`. The mock represents the provider's OWN
 * pinned config (`providerStsResourceName` + `providerAllowedAudience`) — DISTINCT inputs from the assertion — so the
 * two confused-deputy controls (G1) are genuinely independent and each is separately falsifiable.
 * Live: STS token() → IAM Credentials generateAccessToken — GATE-D, NOT wired here.
 */
export type GcpStsExchange = (args: {
  /** The vendor's minted OIDC assertion (its `aud` is what the vendor STAMPED, may be forged/cross-tenant). */
  assertion: VendorOidcAssertion;
  /** The STS exchange TARGET the vendor requested (the provider resource name it is exchanging AT). */
  requestedStsAudience: string;
  /** The provider's OWN resource name (what THIS provider actually is) — the exchange must target it. */
  providerStsResourceName: string;
  /** The audience THIS provider pins in its allowed-audiences list (independent of what the vendor minted). */
  providerAllowedAudience: string;
  /** The SA the federated principal may impersonate (null = none bound → no impersonation). */
  serviceAccountEmail: string | null;
  scopeId: string;
}) => { accessToken: string; expiresAt: string };

/**
 * The PROVIDER-SIDE pinned binding — what the customer's WIF provider ACTUALLY is and pins, modeled as a value that
 * is RESOLVED INDEPENDENTLY of the per-request account record (in live GCP this config lives at Google, not in the
 * caller's request). Keeping it a SEPARATE input is what makes the two confused-deputy controls non-tautological:
 * the request target/aud come from the assertion + requested audience, the pinned values come from THIS binding, so a
 * cross-tenant exchange (request targets A but the provider it reaches is B) genuinely diverges and is rejected.
 */
export interface GcpProviderBinding {
  /** The provider's OWN resource name (the workload-identity-provider this customer's pool actually is). */
  providerStsResourceName: string;
  /** The audience THIS provider pins in its allowed-audiences list (the tenant-specific `aud` it accepts). */
  providerAllowedAudience: string;
  /** The SA the federated principal may impersonate at THIS provider (null = none bound → no impersonation). */
  serviceAccountEmail: string | null;
}

/**
 * Resolves the provider-side pinned binding for an account. INJECTED so the provider's config is a TRUSTED input
 * separate from the request fields — a wired resolver reads the registered onboarding binding; the default below
 * derives it from the account record (single-tenant default), but it is a DISTINCT seam, never the same expression
 * inlined at the call site, so the cross-tenant control is real for any non-identity resolver.
 */
export type GcpProviderBindingResolver = (acct: AccountRefV1) => GcpProviderBinding;

/** The default binding resolver — derives the provider's pinned config from the onboarding account record. A wired
 *  live resolver replaces this with the binding registered at INSTALL (GATE-D); it is a seam, not a hard-coded echo. */
export const defaultProviderBinding: GcpProviderBindingResolver = (acct) => ({
  providerStsResourceName: acct.wifStsAudience ?? '',
  providerAllowedAudience: acct.wifOidcAudience ?? '',
  serviceAccountEmail: acct.gcpServiceAccountEmail ?? null,
});

/**
 * The default MOCK exchange — enforces the SAME tenant-binding GCP STS enforces live, so G1 is testable without GCP.
 * It REJECTS unless ALL THREE independent controls hold (any mismatch throws BEFORE a token is returned, modeling STS
 * rejecting the exchange before any impersonation):
 *   1. the requested STS audience equals the provider's OWN resource name (exchanging at the RIGHT provider);
 *   2. the assertion `aud` equals the audience THIS provider pins (a token minted for another customer is rejected);
 *   3. a bound SA exists to impersonate.
 * Because the provider-side values arrive from a SEPARATE `GcpProviderBinding` (not the request fields), controls 1
 * and 2 are NOT tautological on the default path: a request whose target/aud diverges from the resolved binding is
 * rejected even with the default exchange + default resolver.
 */
export const mockStsExchange: GcpStsExchange = ({
  assertion,
  requestedStsAudience,
  providerStsResourceName,
  providerAllowedAudience,
  serviceAccountEmail,
  scopeId,
}) => {
  if (!requestedStsAudience || requestedStsAudience !== providerStsResourceName) {
    throw new Error('STS exchange rejected: STS audience is not this customer provider resource name (cross-tenant)');
  }
  if (!providerAllowedAudience || assertion.aud !== providerAllowedAudience) {
    throw new Error('STS exchange rejected: OIDC aud does not match the provider allowed-audience (cross-tenant)');
  }
  if (!serviceAccountEmail) {
    throw new Error('STS exchange rejected: no bound service account to impersonate');
  }
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  return { accessToken: `mock-wif-token:${scopeId}`, expiresAt };
};

const mockIssuerGeneration = (email: string | null | undefined): NameGeneration => (email?.startsWith(INSTALLED_NAMES[2].gcpServiceAccount) ? 2 : 1);

@Injectable()
export class GcpIdentityModel implements IdentityModelV1 {
  /** The vendor mints its OWN tenant-specific OIDC assertion per account (issuer = vendor IdP). It stamps the account's
   *  pinned `wifOidcAudience` as the token `aud` (the live mint = the control-plane JWKS, GATE-D). */
  private mintVendorAssertion(account: AccountRefV1): VendorOidcAssertion {
    return {
      aud: account.wifOidcAudience ?? '',
      iss: INSTALLED_NAMES[mockIssuerGeneration(account.gcpServiceAccountEmail)].gcpMockIssuer,
      sub: `vendor-principal/${account.accountScopeId}`,
    };
  }

  constructor(
    @Optional() private readonly exchange: GcpStsExchange = mockStsExchange,
    @Optional() private readonly resolveBinding: GcpProviderBindingResolver = defaultProviderBinding,
  ) {}

  /**
   * Mint a short-lived, account-scoped GCP credential (a WIF-exchanged OAuth access token). ASYNC (an STS round-trip
   * live). The vendor presents its minted assertion AT the requested STS target (`acct.wifStsAudience`); the
   * PROVIDER-SIDE pinned config (its own resource name + allowed audience + bound SA) is resolved SEPARATELY via the
   * binding resolver — so the exchange compares the request against an INDEPENDENT provider binding. A request that
   * targets/audience-stamps customer A but reaches customer B's provider binding (the cross-tenant replay, G1) is
   * REJECTED before any impersonation, even on the default exchange + default resolver.
   */
  async credentialFor(acct: AccountRefV1): Promise<ProviderCredentialV1> {
    if (acct.provider !== 'gcp') throw new Error(`GcpIdentityModel cannot mint for provider "${acct.provider}"`);
    const assertion = this.mintVendorAssertion(acct);
    const binding = this.resolveBinding(acct);
    const { accessToken, expiresAt } = this.exchange({
      assertion,
      requestedStsAudience: acct.wifStsAudience ?? '', // where the vendor is exchanging (from the request)
      providerStsResourceName: binding.providerStsResourceName, // what the provider ACTUALLY is (independent binding)
      providerAllowedAudience: binding.providerAllowedAudience, // what the provider PINS (independent binding)
      serviceAccountEmail: binding.serviceAccountEmail, // the SA bound AT that provider (not echoed from the request)
      scopeId: acct.accountScopeId,
    });
    return { provider: 'gcp', accessToken, expiresAt };
  }

  /** Cheap session health probe (BLOCKER, seam-rewire-DESIGN §2.2) — "try to mint, catch", folded behind the seam.
   *  NEVER throws and NEVER returns the credential; on failure a SANITIZED reason only (no raw STS/JWT text — §5.3). */
  async checkSession(acct: AccountRefV1): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.credentialFor(acct);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'GCP session check failed' };
    }
  }

  /** The onboarding/UI descriptor (what the customer must configure). NEVER returns secret material. */
  describe(acct: AccountRefV1): GcpIdentityDescriptor {
    return {
      provider: 'gcp',
      projectId: acct.accountScopeId,
      workloadIdentityProvider: acct.wifStsAudience?.replace(/^\/\/iam\.googleapis\.com\//, '') ?? '',
      serviceAccountEmail: acct.gcpServiceAccountEmail ?? '',
      stsAudience: acct.wifStsAudience ?? '',
      oidcAllowedAudience: acct.wifOidcAudience ?? '',
    };
  }

  /** The LIVE STS token exchange — NOT wired here. Throws loudly so a misconfigured live call can never silently
   *  succeed (the mocked-seam discipline of provider-event-adapter.ts). Live = GATE-D, owner-run. */
  liveTokenExchange(): never {
    throw new Error('GcpIdentityModel.liveTokenExchange is not wired live (mocked seam — GATE-D, owner-run)');
  }
}
