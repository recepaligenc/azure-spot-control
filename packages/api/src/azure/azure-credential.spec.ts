import { boundGrantScope, credentialFor, listingPolicyFor, listingScopeOf, withListingPolicy } from './azure-credential';
import { ClientCertificateCredential, ClientSecretCredential } from '@azure/identity';

jest.mock('@azure/identity', () => ({
  ClientSecretCredential: jest.fn().mockImplementation(() => ({ kind: 'secret' })),
  ClientCertificateCredential: jest.fn().mockImplementation(() => ({ kind: 'cert' })),
}));

const SP = { subscriptionId: 's', tenantId: 't', source: 'sp' as const, spClientId: 'c' };

describe('credentialFor', () => {
  beforeEach(() => jest.clearAllMocks());

  it('an account with NO credential → throws, NO host-CLI fallback (the "cli" model is removed)', () => {
    // Removed behaviour: this used to fall back to the operator's `az login` (AzureCliCredential). Now an account
    // without its own credential is an error — never a silent escalation to the host identity (§5.3).
    expect(() => credentialFor(SP)).toThrow(/missing client secret or certificate/i);
  });

  it('sp with a secret → ClientSecretCredential', () => {
    credentialFor({ ...SP, spSecret: 'sek' });
    expect(ClientSecretCredential).toHaveBeenCalledWith('t', 'c', 'sek');
    expect(ClientCertificateCredential).not.toHaveBeenCalled();
  });

  it('sp with a CERTIFICATE → ClientCertificateCredential (no secret to rotate)', () => {
    credentialFor({ ...SP, spCertPem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' });
    expect(ClientCertificateCredential).toHaveBeenCalledWith('t', 'c', { certificate: expect.stringContaining('BEGIN CERTIFICATE') });
    expect(ClientSecretCredential).not.toHaveBeenCalled();
  });

  it('cert takes PRECEDENCE over a secret when both are present', () => {
    credentialFor({ ...SP, spSecret: 'sek', spCertPem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' });
    expect(ClientCertificateCredential).toHaveBeenCalled();
    expect(ClientSecretCredential).not.toHaveBeenCalled();
  });

  it('sp with neither secret nor cert → throws (never a half-built credential)', () => {
    expect(() => credentialFor(SP)).toThrow(/missing client secret or certificate/i);
  });

  it('sp without a client id → throws', () => {
    expect(() => credentialFor({ subscriptionId: 's', tenantId: 't', source: 'sp' })).toThrow(/missing client id/i);
  });

  // ── the credential-bearing port FIRST branch (seam-rewire §1.3 Option A) — purely additive, does NOT regress
  // the existing decrypt path above (those tests stay green) ─────────────────────────────────────────────────
  describe('the credential-bearing port (pre-minted tokenCredential first branch)', () => {
    it('uses a pre-minted tokenCredential DIRECTLY — bypassing the decrypt path entirely', () => {
      const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
      const got = credentialFor({ subscriptionId: 's', tenantId: 't', source: 'sp', spClientId: 'c', tokenCredential: minted });
      expect(got).toBe(minted); // the opaque handle is returned as-is
      // the decrypt path (ClientSecret/ClientCertificate) was NOT taken — no secret was ever read.
      expect(ClientSecretCredential).not.toHaveBeenCalled();
      expect(ClientCertificateCredential).not.toHaveBeenCalled();
    });

    it('a SECRETLESS sp ref (no spSecret/spCertPem) still resolves when a tokenCredential is present (no throw)', () => {
      const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
      // SP source + a client id but NEITHER secret nor cert — the legacy path would throw "missing client secret or
      // certificate"; the pre-minted credential makes a secretless AccountRefV1-derived ref drive a live client.
      expect(() => credentialFor({ ...SP, tokenCredential: minted })).not.toThrow();
      expect(credentialFor({ ...SP, tokenCredential: minted })).toBe(minted);
    });

    it('the pre-minted branch takes PRECEDENCE over a secret AND a cert when all are present', () => {
      const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
      const got = credentialFor({
        ...SP,
        spSecret: 'sek',
        spCertPem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----',
        tokenCredential: minted,
      });
      expect(got).toBe(minted);
      expect(ClientSecretCredential).not.toHaveBeenCalled();
      expect(ClientCertificateCredential).not.toHaveBeenCalled();
    });

    it('with NO tokenCredential the existing decrypt path is unchanged (regression guard for the legacy path)', () => {
      credentialFor({ ...SP, spSecret: 'sek' });
      expect(ClientSecretCredential).toHaveBeenCalledWith('t', 'c', 'sek');
    });
  });
});

/**
 * GRANT-1 (approved 2026-10-08) — the listing policy comes from the STORED account record, and only an express account
 * bound to a resource group gets one. `scopeRg` alone never decides it (review R8-1): a manually granted, RG-scoped
 * service principal keeps its subscription-wide listings, which its grant may cover.
 */
describe('listingPolicyFor / withListingPolicy (GRANT-1 listing policy)', () => {
  it('an express account bound to a resource group → resource-group policy for exactly that group', () => {
    expect(listingPolicyFor({ connectRoute: 'express', scopeRg: 'spot-rg' })).toEqual({ kind: 'resource-group', resourceGroup: 'spot-rg' });
  });

  it('a subscription-scoped express account (scopeRg null) → no policy: today\'s subscription-wide calls', () => {
    expect(listingPolicyFor({ connectRoute: 'express', scopeRg: null })).toBeUndefined();
    expect(listingPolicyFor({ connectRoute: 'express' })).toBeUndefined();
    expect(listingPolicyFor({ connectRoute: 'express', scopeRg: '   ' })).toBeUndefined();
  });

  it('an RG-bound NON-express account → no policy (scopeRg alone is not the route)', () => {
    expect(listingPolicyFor({ scopeRg: 'spot-rg' })).toBeUndefined();
  });

  it('withListingPolicy returns the SAME ref object when there is no policy, and a copy carrying it when there is', () => {
    const ref = { ...SP, spSecret: 'sek' };
    expect(withListingPolicy(ref, { scopeRg: 'spot-rg' })).toBe(ref);
    expect(withListingPolicy(ref, { connectRoute: 'express', scopeRg: null })).toBe(ref);
    const bound = withListingPolicy(ref, { connectRoute: 'express', scopeRg: 'spot-rg' });
    expect(bound).toEqual({ ...ref, listingPolicy: { kind: 'resource-group', resourceGroup: 'spot-rg' } });
    expect(ref).not.toHaveProperty('listingPolicy'); // the input is not mutated
  });

  it('listingScopeOf / boundGrantScope read the policy, and say "subscription" / null without one', () => {
    const bound = withListingPolicy({ ...SP }, { connectRoute: 'express', scopeRg: 'spot-rg' });
    expect(listingScopeOf(bound)).toEqual({ kind: 'resource-group', resourceGroup: 'spot-rg' });
    expect(boundGrantScope(bound)).toEqual({ subscriptionId: 's', resourceGroup: 'spot-rg' });
    expect(listingScopeOf({ ...SP })).toEqual({ kind: 'subscription' });
    expect(boundGrantScope({ ...SP })).toBeNull();
  });
});
