/**
 * Spec for AzureIdentityModel (the Azure realization of IdentityModelV1) — it DELEGATES to the EXISTING
 * MtAzureCredentialFactory (the only place a stored AccountDoc's secret/cert is decrypted), with the factory + the
 * AccountDoc resolver MOCKED. ZERO live Azure. The sync `credentialFor(AccountDoc) → TokenCredential` is wrapped in
 * a resolved Promise (the documented sync→async adaptation); the resulting credential carries USABLE @azure/identity
 * material (a real TokenCredential), NOT a phantom marker; the secret-bearing material is never logged or returned raw.
 */
import { AzureIdentityModel, AzureIdentityError } from './azure-identity';
import { WifCredentialError } from '../../org/mt-reconcile/wif-assertion.port';
import type { AccountRefV1, ProviderCredentialV1 } from '../provider-seam';
import type { AccountDoc } from '../../org/repos/accounts.repo';
import type { TokenCredential } from '@azure/identity';
import { trustedScopeFromContext } from '../../org/trusted-org-scope';

const SUB = '11111111-1111-1111-1111-111111111111';
const ACCT: AccountRefV1 = {
  provider: 'azure',
  accountScopeId: SUB,
  orgScopeId: 'org-1',
  accountRecordId: 'a-1',
  azureTenantId: 'tenant-abc',
  azureSpClientId: 'sp-1',
  secretExpiresAt: '2026-12-31T00:00:00Z',
};

const fakeTokenCredential: TokenCredential = { getToken: async () => ({ token: 't', expiresOnTimestamp: 0 }) };

// a stored AccountDoc the resolver returns for the seam ref (encrypted creds live here, decrypted by the factory).
const DOC = { _id: 'a1', orgId: 'o1', subscriptionId: SUB, azureTenantId: 'tenant-abc', source: 'sp-secret' } as AccountDoc;

/** A fake MtAzureCredentialFactory recording the AccountDoc it decrypted. */
class FakeFactory {
  calls: AccountDoc[] = [];
  constructor(private readonly cred: TokenCredential | (() => never) = fakeTokenCredential) {}
  credentialFor(account: AccountDoc): TokenCredential {
    this.calls.push(account);
    if (typeof this.cred === 'function') return this.cred();
    return this.cred;
  }
}

const model = (
  factory: FakeFactory,
  resolve: (a: AccountRefV1) => AccountDoc | null | Promise<AccountDoc | null> = () => DOC,
) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new AzureIdentityModel(factory as any, resolve, trustedScopeFromContext({ orgId: 'o1', userId: 'u1', role: 'org-admin' }));

describe('AzureIdentityModel.credentialFor — delegate to MtAzureCredentialFactory (the single decrypt seam)', () => {
  it('partitions cached cost by the resolved account and generation, ignoring caller identity hints', async () => {
    const first = await model(new FakeFactory(), () => ({ ...DOC, credentialGeneration: 1 })).credentialFor(ACCT);
    const rotated = await model(new FakeFactory(), () => ({ ...DOC, credentialGeneration: 2 })).credentialFor(ACCT);
    if (first.provider !== 'azure' || rotated.provider !== 'azure') throw new Error('unexpected provider');
    expect(JSON.parse(first.cacheIdentity!)).toEqual(['o1', 'a1', 1, 'sp-secret', 'tenant-abc', SUB, null]);
    expect(rotated.cacheIdentity).not.toBe(first.cacheIdentity);
    expect(first.cacheIdentity).not.toContain('org-1'); // the untrusted ref is not the cache authority
  });
  it('mints an azure ProviderCredentialV1 carrying a USABLE TokenCredential (not a phantom marker, codex F2)', async () => {
    const factory = new FakeFactory();
    const cred = (await model(factory).credentialFor(ACCT)) as Extract<ProviderCredentialV1, { provider: 'azure' }>;
    expect(cred.provider).toBe('azure');
    expect(cred.tokenCredential).toBe(fakeTokenCredential); // the real @azure/identity credential, SDK-consumable
    expect(cred.expiresAt).toBe('2026-12-31T00:00:00Z'); // from the AccountRefV1 secretExpiresAt (M6 expiry gate)
    expect(factory.calls).toHaveLength(1); // delegated to the existing factory (decrypt happens there, once)
  });

  it('carries a null expiresAt when the account has no secretExpiresAt (a cert account, no rotation)', async () => {
    const factory = new FakeFactory();
    const cred = (await model(factory).credentialFor({ ...ACCT, secretExpiresAt: undefined })) as Extract<
      ProviderCredentialV1,
      { provider: 'azure' }
    >;
    expect(cred.expiresAt).toBeNull();
  });

  it('REFUSES a non-azure account (the Azure model only mints for an Azure account) — zero factory calls', async () => {
    const factory = new FakeFactory();
    await expect(model(factory).credentialFor({ ...ACCT, provider: 'aws' })).rejects.toBeInstanceOf(AzureIdentityError);
    expect(factory.calls).toHaveLength(0);
  });

  it('REFUSES when no stored account can be resolved for the ref (no mint for an unknown account) — zero factory calls', async () => {
    const factory = new FakeFactory();
    await expect(model(factory, () => null).credentialFor(ACCT)).rejects.toBeInstanceOf(AzureIdentityError);
    expect(factory.calls).toHaveLength(0);
  });

  it('accepts an ASYNC resolver (the real rewire wiring is the async accounts-repo lookup, not a sync fixture)', async () => {
    const factory = new FakeFactory();
    // the resolver returns a Promise<AccountDoc> — mirrors the real Mongo accounts-repo lookup the rewire wave injects.
    const asyncResolve = (_a: AccountRefV1) => Promise.resolve(DOC);
    const cred = (await model(factory, asyncResolve).credentialFor(ACCT)) as Extract<ProviderCredentialV1, { provider: 'azure' }>;
    expect(cred.tokenCredential).toBe(fakeTokenCredential);
    expect(factory.calls).toHaveLength(1); // the awaited doc reached the factory exactly as a sync one would
  });

  it('REFUSES when an ASYNC resolver resolves to null (no mint for an unknown account) — zero factory calls', async () => {
    const factory = new FakeFactory();
    await expect(model(factory, () => Promise.resolve(null)).credentialFor(ACCT)).rejects.toBeInstanceOf(AzureIdentityError);
    expect(factory.calls).toHaveLength(0);
  });

  it('surfaces a decrypt/credential-construction failure as a SAFE typed error (never the raw secret/SDK detail)', async () => {
    const boom = new FakeFactory(() => {
      throw new Error('ClientSecretCredential: secret xZ9-super-secret rejected by AADSTS700016');
    });
    const err = await model(boom)
      .credentialFor(ACCT)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AzureIdentityError);
    expect((err as Error).message).not.toMatch(/xZ9-super-secret/); // the raw secret/SDK text is never echoed (§5.3)
  });

  it('throws a clear not-wired error when no factory is injected (live = GATE-D)', async () => {
    // resolver present (so we reach the factory), factory omitted → the not-wired guard fires.
    const unwired = new AzureIdentityModel(undefined, () => DOC, trustedScopeFromContext({ orgId: 'o1', userId: 'u1', role: 'org-admin' }));
    await expect(unwired.credentialFor(ACCT)).rejects.toThrow(/not wired/i);
  });

  it('re-throws a WIF refusal AS-IS (the typed code + safe message survive the seam — not flattened)', async () => {
    const wifBoom = new FakeFactory(() => {
      throw new WifCredentialError('wif-disabled', 'WIF mint is disabled for this account (AUTH_WIF_ENABLED off)');
    });
    const err = await model(wifBoom).credentialFor(ACCT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WifCredentialError);
    expect((err as WifCredentialError).code).toBe('wif-disabled'); // NOT 'Azure credential construction failed'
  });
});

describe('AzureIdentityModel.checkSession — "try to mint, catch", non-throwing health probe (BLOCKER §2.2)', () => {
  it('returns { ok: true } when a credential can be minted (the session is valid)', async () => {
    const factory = new FakeFactory();
    expect(await model(factory).checkSession(ACCT)).toEqual({ ok: true });
  });

  it('returns { ok: false, reason } WITHOUT throwing when the mint fails — and the credential is NEVER returned', async () => {
    // resolver returns no doc → credentialFor throws AzureIdentityError → checkSession folds it into a safe reason.
    const res = await model(new FakeFactory(), () => null).checkSession(ACCT);
    expect(res.ok).toBe(false);
    expect(typeof res.reason).toBe('string');
    expect(res).not.toHaveProperty('tokenCredential'); // a probe never leaks the credential itself
  });

  it('the reason is SANITIZED — a decrypt failure echoing a secret never reaches the probe reason (§5.3)', async () => {
    const boom = new FakeFactory(() => {
      throw new Error('ClientSecretCredential: secret xZ9-super-secret rejected');
    });
    const res = await model(boom).checkSession(ACCT);
    expect(res.ok).toBe(false);
    expect(res.reason).not.toMatch(/xZ9-super-secret/);
  });

  it('a WIF refusal reason SURVIVES the probe (the honest wif-* reason is not dropped to a generic string)', async () => {
    const wifBoom = new FakeFactory(() => {
      throw new WifCredentialError('wif-assertion-source-unavailable', 'wif account (external-oidc) has no assertion source wired');
    });
    const res = await model(wifBoom).checkSession(ACCT);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/no assertion source wired/); // the typed WIF reason survived, not 'Azure session check failed'
  });
});
