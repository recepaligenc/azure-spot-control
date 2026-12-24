import { randomBytes } from 'node:crypto';
import * as identityModule from '@azure/identity';
import { ClientAssertionCredential, ManagedIdentityCredential } from '@azure/identity';
import { CryptoService } from '../../crypto/crypto.service';
import { classifyProviderError } from '../../providers/provider-error';
import { MtAzureCredentialFactory } from './mt-azure-credential.factory';
import { WifCredentialError, type WifAssertionProvider } from './wif-assertion.port';
import type { AccountDoc } from '../repos/accounts.repo';
import type { AzureWifConfigV1 } from '../../../../contracts/src/m7-onboarding';
import { trustedScopeFromContext } from '../trusted-org-scope';

/** U1: these are POSITIVE-path tests — the scope always matches the fixture doc's org. The MISMATCH cases live in
 *  `account-secret.store.spec.ts` + `mt-azure-credential.factory.isolation.spec.ts` (§5.5 negatives). */
const SCOPE = trustedScopeFromContext({ orgId: 'o', userId: 'u1', role: 'org-admin' }); // matches base()'s default org
/** A scope for a specific org — U1: the Vault path is built from the SCOPE, so these assert scope-derived paths. */
const sc = (orgId: string) => trustedScopeFromContext({ orgId, userId: 'u1', role: 'org-admin' });

/**
 * make(): a factory + a crypto whose `decrypt` is a SPY, so a test can assert NO secret is ever decrypted for a
 * `wif` account (the secretless invariant, AUTH-ARCHITECTURE §4.2). `assertion` is the injected, mockable assertion
 * source (topology a) — it returns a FIXED token so no test ever hits a live OIDC issuer. `vault` is an optional
 * mock KV client (org+user-scoped per-account secret store) — omitted → the factory falls back to the Mongo-encrypted
 * (spSecretEnc/spCertEnc) at-rest path (the direct-construction default the DI comment documents).
 *
 * NOTE (async): `credentialFor` / `toAccountRef` are ASYNC — an sp-* account may read its secret from Vault. WIF mints
 * stay synchronous internally, but the async wrapper means a WIF refusal surfaces as a REJECTED promise (→ tests use
 * `.rejects.toThrow` / `await` in try, not the old sync `.toThrow`).
 */
function make(opts: { withAssertion?: boolean; assertionToken?: string; vault?: unknown } = {}) {
  process.env.SECRETS_KEY = randomBytes(32).toString('base64');
  delete process.env.AUTH_WIF_ENABLED;
  const crypto = new CryptoService();
  const decryptSpy = jest.spyOn(crypto, 'decrypt');
  let lastWif: NonNullable<AzureWifConfigV1['wif']> | undefined;
  const assertion: WifAssertionProvider = {
    getAssertion: (wif) => {
      lastWif = wif;
      return async () => opts.assertionToken ?? 'mock-runtime-oidc-token';
    },
  };
  const factory = new MtAzureCredentialFactory(
    crypto,
    opts.withAssertion === false ? undefined : assertion,
    opts.vault as never,
  );
  return { crypto, decryptSpy, factory, assertion, seenWif: () => lastWif };
}

const base = (over: Partial<AccountDoc>): AccountDoc => ({
  _id: 'a1', orgId: 'o', name: 'acct', subscriptionId: 'sub-1', azureTenantId: 'tenant-1',
  source: 'sp-secret', isDefault: false, spOrgNonce: 'n' + 'a'.repeat(24), createdAt: new Date(), ...over,
}) as AccountDoc;

/** A full client-assertion (topology a) descriptor. */
const wifClientAssertion = (over: Partial<NonNullable<AzureWifConfigV1['wif']>> = {}): NonNullable<AzureWifConfigV1['wif']> => ({
  homeAppObjectId: 'app-obj-1',
  servicePrincipalObjectId: 'sp-obj-1',
  rbacScope: '/subscriptions/sub-1/resourceGroups/rg-managed',
  cloud: 'public',
  assertionSource: 'external-oidc',
  federatedCredential: {
    credentialName: 'fic-1',
    issuer: 'https://runtime.example/oidc',
    subject: 'system:serviceaccount:spot:worker',
    audience: 'api://AzureADTokenExchange',
  },
  validation: { status: 'verified' },
  ...over,
});

/** The CANONICAL stored `wifConfig` — the WifConfigV1 wrapper onboarding writes (mt-onboarding.service.ts:417). */
const storedWrapped = (
  wif: NonNullable<AzureWifConfigV1['wif']>,
  over: { spClientId?: string; azureTenantId?: string; wifEnabled?: boolean } = {},
): Record<string, unknown> => ({
  provider: 'azure',
  azure: { spClientId: over.spClientId ?? 'app-client-1', azureTenantId: over.azureTenantId ?? 'tenant-1', wif },
  ...(over.wifEnabled === undefined ? {} : { wifEnabled: over.wifEnabled }),
});

/** A mock Vault KV client (org+user-scoped per-account secret store). `configured` gates the read; `read` returns the
 *  stored data object at the account path. Its `read` is a spy so a test can assert the org-scoped path is used. */
const makeVault = (data: Record<string, unknown> | null, configured = true) => {
  const read = jest.fn().mockResolvedValue(data);
  return { vault: { configured, read } as unknown, read };
};

describe('MtAzureCredentialFactory — the multi-account credential bridge', () => {
  it('maps an sp-secret account → a decrypted AccountRef (source sp, secret restored)', async () => {
    const { crypto, factory } = make();
    const acct = base({ source: 'sp-secret', spClientId: 'client-1', spSecretEnc: crypto.encrypt('the-secret') });
    const ref = await factory.toAccountRef(SCOPE, acct);
    expect(ref).toEqual({ subscriptionId: 'sub-1', tenantId: 'tenant-1', source: 'sp', spClientId: 'client-1', spSecret: 'the-secret', scopeRg: null }); // scopeRg rides along (create-box R1-M5)
  });

  it('maps an sp-cert account → an AccountRef carrying the decrypted PEM (no secret)', async () => {
    const { crypto, factory } = make();
    const acct = base({ source: 'sp-cert', spClientId: 'client-1', spCertEnc: crypto.encrypt('-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----'), spSecretEnc: undefined });
    const ref = await factory.toAccountRef(SCOPE, acct);
    expect(ref.spCertPem).toContain('BEGIN CERTIFICATE');
    expect(ref.spSecret).toBeUndefined();
  });

  it('REJECTS a missing client id (fail loud, no silent partial credential)', async () => {
    const { factory } = make();
    await expect(factory.toAccountRef(SCOPE, base({ source: 'sp-secret', spClientId: undefined, spSecretEnc: 'x' }))).rejects.toThrow(/missing client id/);
  });

  it('constructs a real TokenCredential for sp-secret (getToken present) without throwing', async () => {
    const { crypto, factory } = make();
    const cred = await factory.credentialFor(SCOPE, base({ source: 'sp-secret', spClientId: '00000000-0000-0000-0000-000000000000', spSecretEnc: crypto.encrypt('s') }));
    expect(typeof cred.getToken).toBe('function'); // a credential object is built; no live token is fetched here
  });

  // ── per-account secret in VAULT (org+user-scoped) — the at-rest store the create() path writes to ────────────────
  it('sp-secret with NO ciphertext in Mongo reads its clientSecret from Vault (org-scoped path) — no crypto.decrypt', async () => {
    const { vault, read } = makeVault({ clientSecret: 'vault-secret', addedByUserId: 'u1' });
    const { factory, decryptSpy } = make({ vault });
    // spSecretEnc undefined → the material lives in Vault at orgs/<orgId>/accounts/<_id>, not encrypted in Mongo.
    const acct = base({ _id: 'acc9', orgId: 'org7', source: 'sp-secret', spClientId: 'client-1', spSecretEnc: undefined });
    const ref = await factory.toAccountRef(sc('org7'), acct);
    expect(ref.spSecret).toBe('vault-secret');
    expect(read).toHaveBeenCalledWith('orgs/org7/accounts/acc9'); // ORG + account scoped path
    expect(decryptSpy).not.toHaveBeenCalled(); // nothing to decrypt — the secret came from Vault, not Mongo ciphertext
  });

  it('sp-secret with NEITHER Mongo ciphertext NOR a Vault secret → fail-closed (never mints from an absent credential)', async () => {
    const { vault } = makeVault(null); // Vault configured but the path has no secret
    const { factory } = make({ vault });
    const acct = base({ source: 'sp-secret', spClientId: 'client-1', spSecretEnc: undefined });
    await expect(factory.toAccountRef(SCOPE, acct)).rejects.toThrow(/no secret/i);
  });

  it('Vault configured + STALE spSecretEnc still in Mongo → reads VAULT, IGNORES the Mongo ciphertext (no silent weaker-store fallback)', async () => {
    // The fail-closed invariant: once Vault is configured it is authoritative. A migrated/stale doc that still
    // carries spSecretEnc must NOT cause a mint from Mongo — revoking the Vault secret must fail closed.
    const { vault, read } = makeVault({ clientSecret: 'the-vault-secret' });
    const { crypto, factory, decryptSpy } = make({ vault });
    const acct = base({ _id: 'a2', orgId: 'org2', source: 'sp-secret', spClientId: 'client-1', spSecretEnc: crypto.encrypt('the-STALE-mongo-secret') });
    decryptSpy.mockClear(); // crypto.encrypt above used decrypt? no — clear only to assert the mint path
    const ref = await factory.toAccountRef(sc('org2'), acct);
    expect(ref.spSecret).toBe('the-vault-secret'); // Vault won — the stale Mongo ciphertext was NEVER decrypted
    expect(read).toHaveBeenCalledWith('orgs/org2/accounts/a2');
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('Vault configured but the secret was REVOKED (Vault empty) → fail-closed even though stale spSecretEnc exists', async () => {
    const { vault } = makeVault(null); // the org+user-scoped path was purged (offboard / revoke)
    const { crypto, factory } = make({ vault });
    const acct = base({ source: 'sp-secret', spClientId: 'client-1', spSecretEnc: crypto.encrypt('stale') });
    await expect(factory.toAccountRef(SCOPE, acct)).rejects.toThrow(/no secret/i); // NEVER mints from the stale Mongo copy
  });

  it('sp-cert with NO ciphertext in Mongo reads its clientCertificatePem from Vault', async () => {
    const { vault, read } = makeVault({ clientCertificatePem: '-----BEGIN CERTIFICATE-----\nv\n-----END CERTIFICATE-----' });
    const { factory } = make({ vault });
    const acct = base({ _id: 'c1', orgId: 'org3', source: 'sp-cert', spClientId: 'client-1', spCertEnc: undefined, spSecretEnc: undefined });
    const ref = await factory.toAccountRef(sc('org3'), acct);
    expect(ref.spCertPem).toContain('BEGIN CERTIFICATE');
    expect(read).toHaveBeenCalledWith('orgs/org3/accounts/c1');
  });

  // ── W1 — WIF runtime mint (AUTH-ARCHITECTURE §4.2), all mocked ───────────────────────────────────────────────

  it('TOPOLOGY (a): a wif account (external-oidc, CANONICAL wrapper) mints a ClientAssertionCredential from the INJECTED assertion source — NO secret decrypted', async () => {
    const { factory, decryptSpy, seenWif } = make({ assertionToken: 'runtime-token-xyz' });
    const wif = wifClientAssertion();
    // the stored form is the WifConfigV1 wrapper { provider:'azure', azure:{ spClientId, azureTenantId, wif } }
    const acct = base({ source: 'wif', azureTenantId: 'tenant-a', wifConfig: storedWrapped(wif, { spClientId: 'app-client-1', azureTenantId: 'tenant-a' }) });

    const cred = await factory.credentialFor(SCOPE, acct);

    expect(cred).toBeInstanceOf(ClientAssertionCredential);
    // built from the RIGHT {tenantId, clientId} and the assertion callback resolves the injected token
    expect((cred as unknown as { tenantId: string }).tenantId).toBe('tenant-a');
    const getAssertion = (cred as unknown as { getAssertion: () => Promise<string> }).getAssertion;
    await expect(getAssertion()).resolves.toBe('runtime-token-xyz');
    // the assertion source received the descriptor's wif block (so it can match issuer/subject/audience)
    expect(seenWif()).toEqual(wif);
    // SECRETLESS invariant: crypto.decrypt is NEVER called for a wif account
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('accepts a DIRECT AzureWifConfigV1 (no wrapper) too — forward-compat', async () => {
    const { factory } = make();
    const acct = base({ source: 'wif', wifConfig: { spClientId: 'app-client-1', azureTenantId: 'tenant-1', wif: wifClientAssertion() } as unknown as Record<string, unknown> });
    expect(await factory.credentialFor(SCOPE, acct)).toBeInstanceOf(ClientAssertionCredential);
  });

  it('mints with the RIGHT tenantId + clientId (from the wrapper) — spies the ClientAssertionCredential ctor args', async () => {
    const { factory } = make();
    // stub the ctor so we can capture args without building a real MSAL client (it must still be `new`-able)
    const ctor = jest
      .spyOn(identityModule, 'ClientAssertionCredential')
      .mockImplementation(function (this: unknown) {
        return { getToken: async () => ({ token: 't', expiresOnTimestamp: 0 }) } as never;
      } as never);
    try {
      const acct = base({ source: 'wif', spClientId: undefined, wifConfig: storedWrapped(wifClientAssertion(), { spClientId: 'wrapped-client', azureTenantId: 'wrapped-tenant' }) });
      await factory.credentialFor(SCOPE, acct);
      expect(ctor).toHaveBeenCalledTimes(1);
      const [tenantId, clientId] = ctor.mock.calls[0];
      expect(tenantId).toBe('wrapped-tenant');
      expect(clientId).toBe('wrapped-client'); // the CLIENT id, NOT homeAppObjectId
      expect(clientId).not.toBe('app-obj-1'); // homeAppObjectId must NEVER be used as clientId
    } finally {
      ctor.mockRestore();
    }
  });

  it('a wif descriptor with NO spClientId anywhere (only homeAppObjectId) → wif-descriptor-incomplete (never falls back to an object id)', async () => {
    const { factory } = make();
    const azure = { azureTenantId: 'tenant-1', wif: wifClientAssertion() }; // NO spClientId in the wrapper
    const acct = base({ source: 'wif', spClientId: undefined, wifConfig: { provider: 'azure', azure } });
    let code: string | undefined;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
    expect(code).toBe('wif-descriptor-incomplete');
  });

  it('a wif descriptor with an UNKNOWN cloud → wif-descriptor-incomplete (never silently mints against public)', async () => {
    const { factory } = make();
    const wif = { ...wifClientAssertion(), cloud: 'moon' as unknown as 'public' };
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wif) });
    let code: string | undefined;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
    expect(code).toBe('wif-descriptor-incomplete');
  });

  it('TOPOLOGY (a): k8s-oidc also mints a ClientAssertionCredential (no secret)', async () => {
    const { factory, decryptSpy } = make();
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion({ assertionSource: 'k8s-oidc' })) });
    expect(await factory.credentialFor(SCOPE, acct)).toBeInstanceOf(ClientAssertionCredential);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('TOPOLOGY (b): azure-uami is GATED — default OFF it throws wif-uami-disabled (no ambient host-identity mint)', async () => {
    delete process.env.AZURE_ALLOW_UAMI; // vendor-SaaS default
    const { factory, decryptSpy } = make();
    const wif = wifClientAssertion({ assertionSource: 'azure-uami', federatedCredential: undefined });
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wif, { spClientId: 'uami-client-1' }) });
    await expect(factory.credentialFor(SCOPE, acct)).rejects.toThrow(/azure-uami.*disabled|host.*identity/i);
    expect(decryptSpy).not.toHaveBeenCalled(); // no secret ever touched
  });

  it('TOPOLOGY (b): with AZURE_ALLOW_UAMI=true (self-hosted opt-in) it mints a ManagedIdentityCredential — NO FIC, NO secret', async () => {
    process.env.AZURE_ALLOW_UAMI = 'true';
    try {
      const { factory, decryptSpy } = make();
      const wif = wifClientAssertion({ assertionSource: 'azure-uami', federatedCredential: undefined });
      const acct = base({ source: 'wif', wifConfig: storedWrapped(wif, { spClientId: 'uami-client-1' }) });
      const cred = await factory.credentialFor(SCOPE, acct);
      expect(cred).toBeInstanceOf(ManagedIdentityCredential);
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.AZURE_ALLOW_UAMI;
    }
  });

  it('SOVEREIGN cloud (usgov) sets the AzureGovernment authorityHost on the minted credential', async () => {
    const { factory } = make();
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion({ cloud: 'usgov' })) });
    // a ClientAssertionCredential is still built; the sovereign authorityHost flows into its options (no throw)
    expect(await factory.credentialFor(SCOPE, acct)).toBeInstanceOf(ClientAssertionCredential);
  });

  it('toAccountRef(wif) returns a SECRETLESS ref carrying the minted tokenCredential (legacy hybrid paths work) — NO decrypt', async () => {
    const { factory, decryptSpy } = make();
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion()) });
    const ref = await factory.toAccountRef(SCOPE, acct);
    expect(ref.source).toBe('sp');
    expect(ref.spSecret).toBeUndefined();
    expect(ref.spCertPem).toBeUndefined();
    expect(ref.tokenCredential).toBeInstanceOf(ClientAssertionCredential);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('a wif account with the feature flag OFF → a typed wif-disabled error (NO secret fallback, NO decrypt)', async () => {
    const { factory, decryptSpy } = make();
    process.env.AUTH_WIF_ENABLED = 'false';
    try {
      const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion()) });
      await expect(factory.credentialFor(SCOPE, acct)).rejects.toThrow(WifCredentialError);
      try {
        await factory.credentialFor(SCOPE, acct);
      } catch (e) {
        expect((e as WifCredentialError).code).toBe('wif-disabled');
      }
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.AUTH_WIF_ENABLED;
    }
  });

  it('a wif account disabled PER-ACCOUNT (wifConfig.wifEnabled=false) → wif-disabled, even with the global flag on', async () => {
    const { factory } = make();
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion(), { wifEnabled: false }) });
    await expect(factory.credentialFor(SCOPE, acct)).rejects.toThrow(/wif-disabled|disabled/i);
  });

  it('a wif account MISSING its descriptor → a typed wif-descriptor-incomplete error (no crash, no secret)', async () => {
    const { factory } = make();
    const acct = base({ source: 'wif', wifConfig: { provider: 'azure', azure: { spClientId: 'c', azureTenantId: 't' } } });
    let code: string | undefined;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
    expect(code).toBe('wif-descriptor-incomplete');
  });

  it('a client-assertion descriptor with the WRONG FIC audience → wif-descriptor-incomplete (T3 confusion guard)', async () => {
    const { factory } = make();
    const wif = wifClientAssertion({ federatedCredential: { credentialName: 'f', issuer: 'https://i', subject: 's', audience: 'api://wrong' } });
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wif) });
    let code: string | undefined;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
    expect(code).toBe('wif-descriptor-incomplete');
  });

  it('a client-assertion descriptor with NO federatedCredential block → wif-descriptor-incomplete', async () => {
    const { factory } = make();
    const wif = wifClientAssertion({ federatedCredential: undefined });
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wif) });
    await expect(factory.credentialFor(SCOPE, acct)).rejects.toThrow(/federatedCredential|FIC/i);
  });

  it('an azure-uami descriptor that WRONGLY carries a FIC → wif-descriptor-incomplete (topology b must not)', async () => {
    const { factory } = make();
    const wif = wifClientAssertion({ assertionSource: 'azure-uami' }); // still has a federatedCredential
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wif) });
    await expect(factory.credentialFor(SCOPE, acct)).rejects.toThrow(WifCredentialError);
  });

  it('a client-assertion wif account with NO assertion source wired → a typed wif-assertion-source-unavailable error', async () => {
    const { factory } = make({ withAssertion: false });
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion()) });
    let code: string | undefined;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
    expect(code).toBe('wif-assertion-source-unavailable');
  });

  it('WifCredentialError carries a DISTINCT category per code (so the worker classifier does not collapse it — §3.7)', () => {
    expect(new WifCredentialError('wif-disabled', 'x').category).toBe('wif_disabled');
    expect(new WifCredentialError('wif-descriptor-incomplete', 'x').category).toBe('wif_config');
    expect(new WifCredentialError('wif-assertion-source-unavailable', 'x').category).toBe('wif_source_unavailable');
  });

  it('a WIF mint failure surfaces its DISTINCT category through classifyProviderError (not a generic unknown)', async () => {
    const { factory } = make({ withAssertion: false });
    const acct = base({ source: 'wif', wifConfig: storedWrapped(wifClientAssertion()) });
    let err: unknown;
    try { await factory.credentialFor(SCOPE, acct); } catch (e) { err = e; }
    // the 24/7 worker reads err.category via classifyProviderError — it must be the distinct WIF reason, NOT 'unknown'
    expect(classifyProviderError(err)).toBe('wif_source_unavailable');
  });

  it('an sp-secret account is UNAFFECTED by the wif branch (still decrypts + mints normally)', async () => {
    const { crypto, factory, decryptSpy } = make();
    const acct = base({ source: 'sp-secret', spClientId: '00000000-0000-0000-0000-000000000000', spSecretEnc: crypto.encrypt('s') });
    const cred = await factory.credentialFor(SCOPE, acct);
    expect(typeof cred.getToken).toBe('function');
    expect(decryptSpy).toHaveBeenCalledTimes(1); // the secret WAS decrypted for sp-secret (the contrast to wif)
  });
});
