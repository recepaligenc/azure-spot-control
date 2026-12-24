import { makeDelegatedUserCredential, type DelegatedUserCredential } from './delegated-credential';
import type { ProviderCredentialV1 } from '../../providers/provider-seam';
import type { TokenCredential } from '@azure/identity';

/**
 * W4 credential-branding compile-time boundary tests (AUTH-ARCHITECTURE §6 T4/T7). The nominal `DelegatedUserCredential`
 * must be a DISTINCT type from BOTH a plain `TokenCredential` AND the workload `ProviderCredentialV1` union — so a
 * delegated user credential can never be smuggled into the workload mint / the worker path (the type half of the gate;
 * the method half is `provider-seam.spec.ts` — WorkerPowerPort lacks *-AsUser).
 */
describe('DelegatedUserCredential nominal brand (W4 T4/T7 compile-time gate)', () => {
  it('makeDelegatedUserCredential wraps the delegated ARM token + the on-behalf-of identity', async () => {
    const cred = makeDelegatedUserCredential({
      token: 'delegated-arm-token',
      expiresAt: Date.now() + 60_000,
      onBehalfOf: { userId: 'u1', tid: 'tenant-a', oid: 'oid-1' },
    });
    expect(cred.onBehalfOf).toEqual({ userId: 'u1', tid: 'tenant-a', oid: 'oid-1' });
    const t = await cred.tokenCredential.getToken('https://management.azure.com/.default');
    expect(t?.token).toBe('delegated-arm-token');
  });

  it('a plain TokenCredential is NOT assignable to DelegatedUserCredential (nominal brand)', () => {
    const bare: TokenCredential = { getToken: async () => ({ token: 'x', expiresOnTimestamp: 0 }) };
    // @ts-expect-error — a bare TokenCredential lacks the phantom brand → not a DelegatedUserCredential (T4/T7).
    const _asDelegated: DelegatedUserCredential = bare;
    expect(_asDelegated).toBeDefined();
  });

  it('a DelegatedUserCredential is NOT assignable to the workload ProviderCredentialV1 union (T7 union split)', () => {
    const cred = makeDelegatedUserCredential({ token: 't', expiresAt: 1, onBehalfOf: { userId: 'u', tid: 't', oid: 'o' } });
    // @ts-expect-error — the delegated user credential is NOT a workload ProviderCredentialV1 (the split-the-union fix).
    const _asWorkload: ProviderCredentialV1 = cred;
    expect(_asWorkload).toBeDefined();
  });

  it('the workload azure ProviderCredentialV1 is NOT assignable to DelegatedUserCredential (the reverse also holds)', () => {
    const workload: ProviderCredentialV1 = { provider: 'azure', tokenCredential: {}, expiresAt: null };
    // @ts-expect-error — a workload credential lacks the delegated brand + onBehalfOf → not a DelegatedUserCredential.
    const _asDelegated: DelegatedUserCredential = workload;
    expect(_asDelegated).toBeDefined();
  });
});
