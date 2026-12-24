/**
 * Spec for the Azure locator + AccountRef mapping helpers (the §3.6 narrow seam edge). These are PURE — they parse
 * the canonical, grammar-validated ARM id into the `{resourceGroup, name}` the existing AzureComputeService takes
 * as SEPARATE params, and map the cloud-agnostic AccountRefV1 → the existing Azure `AccountRef`. They are the only
 * place the seam's opaque ids are read; the adapters call these and then DELEGATE to the existing services.
 */
import { armIdToLocator, accountRefV1ToAzureAccountRef, toAzureAccountRefWithCred, isWellFormedVmId, VM_RESOURCE_ID } from './azure-locator';
import type { AccountRefV1, ProviderCredentialV1 } from '../provider-seam';
import type { AccountRef } from '../../azure/azure-credential';
import type { TokenCredential } from '@azure/identity';

const SUB = '11111111-1111-1111-1111-111111111111';
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/box-1`;

describe('armIdToLocator — parse {resourceGroup,name} out of the canonical ARM id (the EC2-arn analog for Azure)', () => {
  it('extracts the resource group + VM name from a well-formed ARM id', () => {
    expect(armIdToLocator(ARM_ID)).toEqual({ subscriptionId: SUB, resourceGroup: 'rg-dev', name: 'box-1' });
  });

  it('is case-insensitive on the segment keywords (Azure ids are case-insensitive)', () => {
    const mixed = `/Subscriptions/${SUB}/ResourceGroups/RG-DEV/providers/Microsoft.Compute/virtualMachines/Box-1`;
    expect(armIdToLocator(mixed)).toEqual({ subscriptionId: SUB, resourceGroup: 'RG-DEV', name: 'Box-1' });
  });

  it.each([
    ['a traversal-shaped id', '../../etc/passwd'],
    ['a bare word', 'box-1'],
    ['an arbitrary URL', 'https://evil.example/x'],
    ['a half id (no VM segment)', `/subscriptions/${SUB}/resourceGroups/rg-dev`],
    ['empty', ''],
    ['a non-string', undefined as unknown as string],
  ])('returns null for %s (grammar gate — never a free-form id)', (_label, bad) => {
    expect(armIdToLocator(bad)).toBeNull();
  });

  it('VM_RESOURCE_ID / isWellFormedVmId agree with the parser (one grammar, no drift vs the event adapter)', () => {
    expect(isWellFormedVmId(ARM_ID)).toBe(true);
    expect(VM_RESOURCE_ID.test(ARM_ID)).toBe(true);
    expect(isWellFormedVmId('../../x')).toBe(false);
  });
});

describe('accountRefV1ToAzureAccountRef — map the cloud-agnostic AccountRefV1 → the existing Azure AccountRef', () => {
  const base: AccountRefV1 = {
    provider: 'azure',
    accountScopeId: SUB,
    orgScopeId: 'org-1',
    accountRecordId: 'a-1',
    azureTenantId: 'tenant-abc',
    azureSpClientId: 'sp-client-1',
  };

  it('maps subscription + tenant onto the existing Azure AccountRef (sp source — multi-tenant)', () => {
    const ref = accountRefV1ToAzureAccountRef(base);
    expect(ref).toMatchObject({ subscriptionId: SUB, tenantId: 'tenant-abc', source: 'sp', spClientId: 'sp-client-1' });
  });

  it('is SECRETLESS by design (§5.3) — never carries spSecret/spCertPem (the decrypt path supplies creds, NOT this ref)', () => {
    const ref = accountRefV1ToAzureAccountRef({ ...base, secretExpiresAt: '2026-12-31T00:00:00Z' }) as unknown as Record<
      string,
      unknown
    >;
    // the rewire-wave contract: the bare ref deliberately omits credential material — a future wiring routes the
    // decrypted secret through MtAzureCredentialFactory / AzureIdentityModel, never through this mapper.
    expect(ref.spSecret).toBeUndefined();
    expect(ref.spCertPem).toBeUndefined();
  });

  it('REFUSES a non-azure provider (the Azure adapter only mints for an Azure account)', () => {
    expect(() => accountRefV1ToAzureAccountRef({ ...base, provider: 'aws' })).toThrow(/azure/i);
  });

  it('REFUSES a blank subscription id (no unscopeable Azure account)', () => {
    expect(() => accountRefV1ToAzureAccountRef({ ...base, accountScopeId: '   ' })).toThrow(/subscription/i);
  });
});

describe('toAzureAccountRefWithCred — the credential-bearing-port ATTACH helper (seam-rewire-DESIGN §1.3 Option A)', () => {
  const bareAzureRef: AccountRef = { subscriptionId: SUB, tenantId: 'tenant-abc', source: 'sp', spClientId: 'sp-1' };
  const minted = { getToken: jest.fn() } as unknown as TokenCredential;
  const azureCred: ProviderCredentialV1 = { provider: 'azure', tokenCredential: minted, expiresAt: null };

  it('forwards only the credential source cache identity with the minted handle', () => {
    const result = toAzureAccountRefWithCred(bareAzureRef, { ...azureCred, cacheIdentity: 'resolved-record-generation' });
    expect(result.costCacheIdentity).toBe('resolved-record-generation');
    expect(result.tokenCredential).toBe(minted);
  });

  it('attaches the opaque TokenCredential to the Azure-INTERNAL AccountRef (so credentialFor uses it; no secret string)', () => {
    const withCred = toAzureAccountRefWithCred(bareAzureRef, azureCred);
    expect(withCred.tokenCredential).toBe(minted); // the inward capability handle
    expect(withCred).toMatchObject({ subscriptionId: SUB, tenantId: 'tenant-abc', source: 'sp', spClientId: 'sp-1' });
    // SECRETLESS preserved: no decrypted string secret is ever introduced by the attach.
    const asRec = withCred as unknown as Record<string, unknown>;
    expect(asRec.spSecret).toBeUndefined();
    expect(asRec.spCertPem).toBeUndefined();
  });

  it('does NOT mutate the input ref (returns a new object — the bare ref stays credential-less)', () => {
    const withCred = toAzureAccountRefWithCred(bareAzureRef, azureCred);
    expect(withCred).not.toBe(bareAzureRef);
    expect((bareAzureRef as unknown as Record<string, unknown>).tokenCredential).toBeUndefined();
  });

  it('REFUSES a non-azure ProviderCredentialV1 (wrong-cloud credential — a wiring bug, never silently honored)', () => {
    const awsCred = { provider: 'aws', accessKeyId: 'k', secretAccessKey: 's', sessionToken: 't', expiresAt: 'x' } as ProviderCredentialV1;
    expect(() => toAzureAccountRefWithCred(bareAzureRef, awsCred)).toThrow(/non-azure|wrong-cloud/i);
  });
});
