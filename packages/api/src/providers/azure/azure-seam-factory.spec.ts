/**
 * Spec for AzureSeamFactory (the per-CONTEXT seam factory, BLOCKER #0 wiring-lifetime, seam-rewire-DESIGN §1.1.1).
 * The load-bearing isolation property (§5.5 negative-security): seams obtained via `forContext(ctxA)` mint ONLY for
 * org-A's own ref; a FORGED ref naming org-B handed to org-A's seam resolves to NO credential (the ctx-bound resolver
 * refuses BEFORE any decrypt), so a shared-subscription ref can never drive a live client under another org's secret.
 * Also proves the credential-bearing port is wired end-to-end: a matching ref MINTS + ATTACHES the TokenCredential to
 * the Azure-internal AccountRef before delegating. All MOCKED — zero live Azure.
 */
import { AzureSeamFactory, type AzureSeamFactoryDeps } from './azure-seam-factory';
import type { AzureComputePort } from './azure-power-control';
import type { AzureCostPort } from './azure-cost-reader';
import type { AzureInventoryPort } from './azure-inventory';
import type { AzureCredentialFactoryPort } from './azure-identity';
import { accountRefFromAccountDoc } from '../account-ref';
import type { AccountDoc } from '../../org/repos/accounts.repo';
import type { OrgContext } from '../../org/org.service';
import type { AccountRef } from '../../azure/azure-credential';
import type { TokenCredential } from '@azure/identity';

const SUB = '11111111-1111-1111-1111-111111111111';
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/box-1`;
const LOC = { resourceId: ARM_ID, name: 'box-1' };

const ctxFor = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });
const docFor = (over: Partial<AccountDoc> = {}): AccountDoc =>
  ({
    _id: 'a-1', orgId: 'orgA', name: 'prod', subscriptionId: SUB, azureTenantId: 'tenant-A',
    source: 'sp-secret', spClientId: 'sp-A', spSecretEnc: 'ENC(secretA)', isDefault: true, spOrgNonce: 'nA',
    secretExpiresAt: null, createdAt: new Date('2026-01-01T00:00:00Z'), ...over,
  }) as AccountDoc;

/** A minted, opaque @azure/identity TokenCredential — the factory under test builds it from the decrypt factory. */
const MINTED = { getToken: jest.fn() } as unknown as TokenCredential;

/** Capture the AccountRef each delegated service call receives, so we can assert the attached credential. */
function makeDeps(over: Partial<AzureSeamFactoryDeps> = {}): { deps: AzureSeamFactoryDeps; seenAccount: () => AccountRef | undefined; lookup: jest.Mock } {
  let seen: AccountRef | undefined;
  const compute: AzureComputePort = {
    getManagedVm: async (account) => {
      seen = account;
      return { azureId: ARM_ID, name: 'box-1', resourceGroup: 'rg-dev', region: 'uksouth', size: 'Standard_D2s_v5', priority: 'spot', powerState: 'deallocated', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nA' } } as never;
    },
    start: async (account) => { seen = account; },
    deallocate: async (account) => { seen = account; },
    casOverrideTag: async (account) => { seen = account; return { written: true }; },
    mergeScheduleTags: async (account) => { seen = account; },
  };
  const cost: AzureCostPort = { subscriptionTotal: async () => ({ status: 'ok', actual: 1, currency: 'USD' }) as never, monthToDate: async () => ({ status: 'ok', actual: 1, currency: 'USD' }) as never };
  const inventory: AzureInventoryPort = { listManagedVmRefsWithTags: async () => [] };
  // the decrypt factory: returns the opaque credential for org-A's doc (it is only ever reached with a resolved doc).
  const credentialFactory: AzureCredentialFactoryPort = { credentialFor: async () => MINTED };
  const lookup = jest.fn(async (_ctx: OrgContext, id: string) => (id === 'a-1' ? docFor() : null));
  const deps: AzureSeamFactoryDeps = { compute, cost, inventory, credentialFactory, accountLookup: lookup, ...over };
  return { deps, seenAccount: () => seen, lookup };
}

describe('AzureSeamFactory.forContext — the per-context seam set with the credential-bearing port wired', () => {
  it('a MATCHING ref (orgScopeId === ctx.orgId) mints + ATTACHES the TokenCredential to the delegated AccountRef', async () => {
    const ctx = ctxFor('orgA');
    const { deps, seenAccount } = makeDeps();
    const seams = new AzureSeamFactory(deps).forContext(ctx);
    const ref = accountRefFromAccountDoc(ctx, docFor()); // orgScopeId = org-A (the authority)
    await seams.power.start(ref, LOC);
    const account = seenAccount()!;
    // the credential-bearing port: the Azure-internal AccountRef handed to the live service carries the minted handle.
    expect((account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(MINTED);
    // SECRETLESS preserved: no decrypted string secret is ever placed on the ref.
    expect((account as unknown as Record<string, unknown>).spSecret).toBeUndefined();
  });

  it('NEGATIVE (cross-org IDOR): a FORGED ref naming org-B, handed to org-A\'s seam, mints NO credential (refused before decrypt)', async () => {
    const ctxA = ctxFor('orgA');
    const { deps, lookup } = makeDeps();
    const seams = new AzureSeamFactory(deps).forContext(ctxA);
    // an attacker/bug puts org-B on a ref handed to org-A's context-bound seam.
    const forged = { provider: 'azure' as const, accountScopeId: SUB, orgScopeId: 'orgB', accountRecordId: 'a-B' };
    // the credential mint resolves to null (ctx mismatch) → AzureIdentityModel throws "no stored account resolves".
    await expect(seams.power.start(forged, LOC)).rejects.toThrow(/no stored azure account resolves/i);
    expect(lookup).not.toHaveBeenCalled(); // refused BEFORE any org-collection lookup — org-B's secret untouched
  });

  it('the identity seam from forContext refuses to mint for a forged org ref (checkSession ok:false), zero lookup', async () => {
    const ctxA = ctxFor('orgA');
    const { deps, lookup } = makeDeps();
    const seams = new AzureSeamFactory(deps).forContext(ctxA);
    const forged = { provider: 'azure' as const, accountScopeId: SUB, orgScopeId: 'orgB', accountRecordId: 'a-B' };
    const res = await seams.identity.checkSession(forged);
    expect(res.ok).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('DI guard: an UNWIRED factory throws loudly (never a silent no-op) when a seam is exercised', async () => {
    const seams = new AzureSeamFactory().forContext(ctxFor('orgA'));
    const ref = accountRefFromAccountDoc(ctxFor('orgA'), docFor());
    await expect(seams.power.start(ref, LOC)).rejects.toThrow(/not wired/i);
  });
});
