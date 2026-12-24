import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ClientAssertionCredential, ManagedIdentityCredential } from '@azure/identity';
import { CryptoService } from '../src/crypto/crypto.service';
import { MtAzureCredentialFactory } from '../src/org/mt-reconcile/mt-azure-credential.factory';
import {
  WIF_ASSERTION_PROVIDER,
  WifCredentialError,
  type WifAssertionProvider,
} from '../src/org/mt-reconcile/wif-assertion.port';
import type { AccountDoc } from '../src/org/repos/accounts.repo';
import type { AzureWifConfigV1 } from '../../contracts/src/m7-onboarding';
import { trustedScopeFromContext } from '../src/org/trusted-org-scope';

/** U1: the mint now requires a server-resolved org scope; these fixtures are all same-org positive paths. */
const E2E_SCOPE = trustedScopeFromContext({ orgId: 'o', userId: 'u1', role: 'org-admin' }); // matches the fixture doc's org

/**
 * W1 e2e — a `source:'wif'` account resolves a runtime credential through the REAL NestJS DI graph (the seam the
 * worker uses), with the assertion source MOCKED, and WITHOUT a stored secret. This exercises the DI wiring end-to-end
 * (the load-bearing DI lesson: the new @Optional() assertion-provider dependency is resolved through the container,
 * not just constructed by hand) and proves the secretless invariant holds through the container.
 *
 * NO live Azure: the assertion provider returns a fixed token; no token is ever exchanged with a live issuer.
 */
const wifDescriptor = (over: Partial<NonNullable<AzureWifConfigV1['wif']>> = {}): NonNullable<AzureWifConfigV1['wif']> => ({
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

/** The CANONICAL stored wifConfig — the WifConfigV1 wrapper onboarding writes (mt-onboarding.service.ts:417). */
const storedWrapped = (wif: NonNullable<AzureWifConfigV1['wif']>, spClientId = 'app-client-1', azureTenantId = 'tenant-1'): Record<string, unknown> => ({
  provider: 'azure',
  azure: { spClientId, azureTenantId, wif },
});

const account = (over: Partial<AccountDoc>): AccountDoc => ({
  _id: 'a1', orgId: 'o', name: 'acct', subscriptionId: 'sub-1', azureTenantId: 'tenant-1',
  source: 'wif', isDefault: false, spOrgNonce: 'n' + 'a'.repeat(24), createdAt: new Date(), ...over,
}) as AccountDoc;

describe('WIF runtime credential mint through the DI seam (e2e, mocked)', () => {
  let factory: MtAzureCredentialFactory;
  let decryptSpy: jest.SpyInstance;
  let assertionCalls: NonNullable<AzureWifConfigV1['wif']>[];

  beforeAll(async () => {
    process.env.SECRETS_KEY = randomBytes(32).toString('base64');
    delete process.env.AUTH_WIF_ENABLED;
    assertionCalls = [];
    const assertion: WifAssertionProvider = {
      getAssertion: (wif) => {
        assertionCalls.push(wif);
        return async () => 'mock-runtime-oidc-token';
      },
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        CryptoService,
        MtAzureCredentialFactory,
        { provide: WIF_ASSERTION_PROVIDER, useValue: assertion },
      ],
    }).compile();
    factory = moduleRef.get(MtAzureCredentialFactory);
    const crypto = moduleRef.get(CryptoService);
    decryptSpy = jest.spyOn(crypto, 'decrypt');
  });

  beforeEach(() => decryptSpy.mockClear());
  afterAll(() => { delete process.env.AUTH_WIF_ENABLED; });

  // NOTE: `credentialFor` became ASYNC in the Vault-authoritative refactor (sp-* reads may await Vault). These tests
  // must await/reject accordingly — a sync `toThrow` on the async fn leaves an unhandled rejection that KILLS the
  // whole --runInBand e2e process (Node's default throw-on-unhandled-rejection), silently aborting every later suite.
  it('resolves a client-assertion (external-oidc) wif account → a ClientAssertionCredential, NO secret decrypted', async () => {
    const cred = await factory.credentialFor(E2E_SCOPE, account({ azureTenantId: 'tenant-a', wifConfig: storedWrapped(wifDescriptor(), 'app-client-1', 'tenant-a') }),
    );
    expect(cred).toBeInstanceOf(ClientAssertionCredential);
    const getAssertion = (cred as unknown as { getAssertion: () => Promise<string> }).getAssertion;
    await expect(getAssertion()).resolves.toBe('mock-runtime-oidc-token');
    expect(assertionCalls.at(-1)).toEqual(wifDescriptor());
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('an azure-uami wif account is GATED (default OFF) → throws, NO ManagedIdentityCredential, NO decrypt', async () => {
    delete process.env.AZURE_ALLOW_UAMI; // vendor-SaaS default: host managed identity disabled
    const acct = account({ wifConfig: storedWrapped({ ...wifDescriptor(), assertionSource: 'azure-uami', federatedCredential: undefined }, 'uami-client-1') });
    await expect(factory.credentialFor(E2E_SCOPE, acct)).rejects.toThrow(/azure-uami.*disabled|host.*identity/i);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it('with AZURE_ALLOW_UAMI=true (self-hosted opt-in) an azure-uami wif account → a ManagedIdentityCredential, NO decrypt', async () => {
    process.env.AZURE_ALLOW_UAMI = 'true';
    try {
      const cred = await factory.credentialFor(E2E_SCOPE, account({ wifConfig: storedWrapped({ ...wifDescriptor(), assertionSource: 'azure-uami', federatedCredential: undefined }, 'uami-client-1') }),
      );
      expect(cred).toBeInstanceOf(ManagedIdentityCredential);
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.AZURE_ALLOW_UAMI;
    }
  });

  it('a wif account with the flag OFF → a typed wif-disabled error through the seam (no secret, no decrypt)', async () => {
    process.env.AUTH_WIF_ENABLED = '0';
    try {
      const acct = account({ wifConfig: storedWrapped(wifDescriptor()) });
      let code: string | undefined;
      try { await factory.credentialFor(E2E_SCOPE, acct); } catch (e) { code = (e as WifCredentialError).code; }
      expect(code).toBe('wif-disabled');
      expect(decryptSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.AUTH_WIF_ENABLED;
    }
  });
});
