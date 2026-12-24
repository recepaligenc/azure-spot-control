/**
 * `GcpIdentityModel` — secret-less WIF mint + the confused-deputy bind (design §4, threat G1). Proves: a valid bound
 * account mints a USABLE GCP credential (not a phantom marker); the TWO DISTINCT audiences are enforced separately;
 * customer A's token presented at customer B's STS audience is REJECTED with ZERO impersonation; `describe()` leaks
 * no secret; and `liveTokenExchange` throws loudly (mocked seam, never silently succeeds).
 */
import type { AccountRefV1 } from '../provider-seam';
import {
  GcpIdentityModel,
  mockStsExchange,
  defaultProviderBinding,
  type GcpStsExchange,
  type GcpProviderBindingResolver,
} from './gcp-identity';

const acctA: AccountRefV1 = {
  provider: 'gcp',
  accountScopeId: 'acme-prod',
  orgScopeId: 'org-acme',
  accountRecordId: 'a-acme',
  wifStsAudience: '//iam.googleapis.com/projects/111/locations/global/workloadIdentityPools/poolA/providers/provA',
  wifOidcAudience: 'spot-gatekeeper://customer/acme', // tenant-specific
  gcpServiceAccountEmail: 'spot-gatekeeper@acme-prod.iam.gserviceaccount.com',
};
const acctB: AccountRefV1 = {
  provider: 'gcp',
  accountScopeId: 'globex-prod',
  orgScopeId: 'org-globex',
  accountRecordId: 'a-globex',
  wifStsAudience: '//iam.googleapis.com/projects/222/locations/global/workloadIdentityPools/poolB/providers/provB',
  wifOidcAudience: 'spot-gatekeeper://customer/globex',
  gcpServiceAccountEmail: 'spot-gatekeeper@globex-prod.iam.gserviceaccount.com',
};

describe('GcpIdentityModel — secret-less WIF mint', () => {
  const model = new GcpIdentityModel();

  it('mints a USABLE gcp credential (an access token + expiry), never a phantom marker', async () => {
    const cred = await model.credentialFor(acctA);
    expect(cred.provider).toBe('gcp');
    if (cred.provider !== 'gcp') throw new Error('unreachable');
    expect(typeof cred.accessToken).toBe('string');
    expect(cred.accessToken.length).toBeGreaterThan(0);
    expect(new Date(cred.expiresAt).getTime()).toBeGreaterThan(Date.now()); // short-lived, in the future
    expect(cred).not.toHaveProperty('_scoped'); // not a phantom {_scoped:true}
  });

  it('describe() returns the onboarding identifiers and NO secret material', () => {
    const d = model.describe(acctA);
    expect(d.serviceAccountEmail).toBe(acctA.gcpServiceAccountEmail);
    expect(d.stsAudience).toBe(acctA.wifStsAudience);
    expect(d.oidcAllowedAudience).toBe(acctA.wifOidcAudience);
    expect(d.stsAudience).not.toEqual(d.oidcAllowedAudience); // the two audiences are DISTINCT values
    expect(JSON.stringify(d)).not.toMatch(/token|secret|key|password/i); // no secret leaks into the descriptor
  });

  it('refuses to mint for a non-gcp account (provider discriminator enforced)', async () => {
    await expect(model.credentialFor({ provider: 'aws', accountScopeId: 'x' } as AccountRefV1)).rejects.toThrow(/cannot mint/);
  });

  it('liveTokenExchange throws loudly — the live path is NOT wired (GATE-D), never silently succeeds', () => {
    expect(() => model.liveTokenExchange()).toThrow(/not wired live.*GATE-D/);
  });
});

describe('GcpIdentityModel — confused-deputy bind (threat G1): TWO DISTINCT audiences, cross-tenant rejected', () => {
  // A spy that counts STS attempts AND models the exchange happening at a SPECIFIC provider's config (B's), so a
  // cross-tenant replay (A's token presented at B's provider) is rejected by the provider's pinned values — exactly
  // as live GCP STS rejects BEFORE any impersonation. `impersonations` proves zero SA impersonation on rejection.
  let attempts: number;
  let impersonations: number;
  // An exchange representing CUSTOMER B's WIF provider: it pins B's resource name + B's allowed audience.
  const exchangeAtProviderB: GcpStsExchange = (args) => {
    attempts += 1;
    const token = mockStsExchange({
      ...args,
      providerStsResourceName: acctB.wifStsAudience!, // B's provider only accepts exchanges targeting ITSELF
      providerAllowedAudience: acctB.wifOidcAudience!, // and only tokens minted for B's tenant audience
    });
    impersonations += 1; // only reached if the exchange did NOT throw (a token was actually minted)
    return token;
  };
  beforeEach(() => {
    attempts = 0;
    impersonations = 0;
  });

  it("customer A's valid token presented at customer B's STS provider → REJECTED, no impersonation (count 0)", async () => {
    const model = new GcpIdentityModel(exchangeAtProviderB);
    // acctA mints A's aud and requests A's STS target, but the exchange runs at B's provider (the replay).
    await expect(model.credentialFor(acctA)).rejects.toThrow(/cross-tenant|audience|resource name/i);
    expect(attempts).toBe(1); // the exchange WAS attempted...
    expect(impersonations).toBe(0); // ...but threw before any SA impersonation — no read reached project B
  });

  it('a wrong STS audience (right OIDC aud, wrong exchange target) → REJECTED (the two controls are separate)', async () => {
    // The provider pins A's audience but a DIFFERENT resource name than the request targets → STS-target control fails.
    const providerWithWrongResourceName: GcpStsExchange = (args) =>
      mockStsExchange({ ...args, providerStsResourceName: acctB.wifStsAudience! });
    const model = new GcpIdentityModel(providerWithWrongResourceName);
    await expect(model.credentialFor(acctA)).rejects.toThrow(/STS audience/i);
  });

  it('a wrong OIDC aud (right STS target, provider pins a different audience) → REJECTED (the OTHER control)', async () => {
    const providerPinsDifferentAudience: GcpStsExchange = (args) =>
      mockStsExchange({ ...args, providerAllowedAudience: 'spot-gatekeeper://customer/someone-else' });
    const model = new GcpIdentityModel(providerPinsDifferentAudience);
    await expect(model.credentialFor(acctA)).rejects.toThrow(/aud|allowed-audience/i);
  });

  it('a missing bound SA → REJECTED (no SA to impersonate, never a broad-identity read)', async () => {
    const model = new GcpIdentityModel();
    const noSa: AccountRefV1 = { ...acctA, gcpServiceAccountEmail: undefined };
    await expect(model.credentialFor(noSa)).rejects.toThrow(/service account/i);
  });

  // ── DEFAULT-PATH proof: the confused-deputy defense holds with the SHIPPING default exchange (no injected exchange),
  //    when the provider-side binding diverges from the request. This proves controls 1/2 are NOT tautological in
  //    production — they fire because the provider binding is a SEPARATE input from the request fields. ──
  it("DEFAULT exchange + a binding that is customer B's provider → A's request REJECTED, no token (not a test-only artifact)", async () => {
    // Only the BINDING resolver is injected (returns B's provider config); the exchange is the default mockStsExchange.
    const bindingIsProviderB: GcpProviderBindingResolver = () => ({
      providerStsResourceName: acctB.wifStsAudience!, // the provider A's token actually reaches is B's
      providerAllowedAudience: acctB.wifOidcAudience!, // and B pins B's audience, not A's
      serviceAccountEmail: acctB.gcpServiceAccountEmail!,
    });
    const model = new GcpIdentityModel(mockStsExchange, bindingIsProviderB);
    // acctA requests A's STS target + stamps A's aud, but the resolved provider binding is B's → rejected by control 1.
    await expect(model.credentialFor(acctA)).rejects.toThrow(/STS audience|cross-tenant|resource name/i);
  });

  it('DEFAULT exchange: a binding pinning a DIFFERENT audience (right STS target) → REJECTED by control 2 (separate)', async () => {
    const bindingPinsOtherAud: GcpProviderBindingResolver = (acct) => ({
      ...defaultProviderBinding(acct),
      providerAllowedAudience: 'spot-gatekeeper://customer/someone-else', // provider pins a different aud than A stamped
    });
    const model = new GcpIdentityModel(mockStsExchange, bindingPinsOtherAud);
    await expect(model.credentialFor(acctA)).rejects.toThrow(/aud|allowed-audience/i);
  });

  it('DEFAULT exchange: a binding with NO bound SA → REJECTED (no impersonation), even with matching audiences', async () => {
    const bindingNoSa: GcpProviderBindingResolver = (acct) => ({ ...defaultProviderBinding(acct), serviceAccountEmail: null });
    const model = new GcpIdentityModel(mockStsExchange, bindingNoSa);
    await expect(model.credentialFor(acctA)).rejects.toThrow(/service account/i);
  });

  it('the correctly-bound account (matching aud AND STS target) mints exactly one token', async () => {
    let calls = 0;
    const counting: GcpStsExchange = (args) => {
      calls += 1;
      return mockStsExchange(args);
    };
    const model = new GcpIdentityModel(counting);
    const cred = await model.credentialFor(acctA);
    expect(calls).toBe(1);
    expect(cred.provider).toBe('gcp');
  });

  describe('checkSession — "try to mint, catch", non-throwing health probe (BLOCKER §2.2)', () => {
    it('returns { ok: true } when the WIF exchange succeeds', async () => {
      expect(await new GcpIdentityModel().checkSession(acctA)).toEqual({ ok: true });
    });

    it('returns { ok: false, reason } WITHOUT throwing when the mint fails — and never the token', async () => {
      // a non-gcp account makes credentialFor throw → checkSession folds it into a safe reason (never re-throws).
      const res = await new GcpIdentityModel().checkSession({ provider: 'aws', accountScopeId: 'x' } as AccountRefV1);
      expect(res.ok).toBe(false);
      expect(typeof res.reason).toBe('string');
      expect(res).not.toHaveProperty('accessToken');
    });
  });
});
