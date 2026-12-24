/**
 * Spec for AzureInventory (the Azure realization of InventoryV1, BLOCKER #2) — it DELEGATES to the EXISTING
 * AzureComputeService.listManagedVmRefsWithTags (MOCKED). Proves each row carries the locator + a DISPLAY name +
 * the tag snapshot (so the worker's list-level org gate + name-prefix gate work WITHOUT a fresh per-box read of
 * other orgs' VMs — the cross-org enumeration the locator-only list would force). ZERO live Azure.
 */
import { AzureInventory } from './azure-inventory';
import type { AccountRefV1 } from '../provider-seam';
import type { AccountRef } from '../../azure/azure-credential';

const SUB = '11111111-1111-1111-1111-111111111111';
const ACCT: AccountRefV1 = { provider: 'azure', accountScopeId: SUB, orgScopeId: 'org-1', accountRecordId: 'a-1', azureTenantId: 't', azureSpClientId: 'sp' };
const armId = (rg: string, name: string) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Compute/virtualMachines/${name}`;

class FakeCompute {
  calls = 0;
  lastAccount?: AccountRef;
  constructor(private readonly rows: Array<{ azureId: string; name: string; resourceGroup: string; tags: Record<string, string> }>) {}
  async listManagedVmRefsWithTags(a: AccountRef) {
    this.calls += 1;
    this.lastAccount = a;
    return this.rows;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const inv = (fake: FakeCompute) => new AzureInventory(fake as any);

describe('AzureInventory.listManagedBoxes — delegate + map to ManagedBoxRefV1 (loc + name + tags)', () => {
  it('maps each managed VM ref to a row carrying the locator, the DISPLAY name, and the tag snapshot', async () => {
    const fake = new FakeCompute([
      { azureId: armId('rg-a', 'box-1'), name: 'box-1', resourceGroup: 'rg-a', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nA' } },
      { azureId: armId('rg-b', 'box-2'), name: 'box-2', resourceGroup: 'rg-b', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nB' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      loc: { resourceId: armId('rg-a', 'box-1'), name: 'box-1', groupOrName: 'rg-a' },
      name: 'box-1',
    });
    // the TAGS are carried so the worker's cheap list-level org gate runs WITHOUT a fresh per-box read (BLOCKER #2).
    expect(rows[0].tags).toEqual({ managedBy: 'spot-gatekeeper', spotOrg: 'nA' });
    expect(rows[1].tags.spotOrg).toBe('nB');
  });

  it('the list call is delegated ONCE (the cheap account-wide snapshot), and a non-azure account is refused before any call', async () => {
    const fake = new FakeCompute([]);
    await inv(fake).listManagedBoxes(ACCT);
    expect(fake.calls).toBe(1);
    const aws: AccountRefV1 = { provider: 'aws', accountScopeId: '123456789012', orgScopeId: 'o', accountRecordId: 'a' };
    await expect(inv(new FakeCompute([])).listManagedBoxes(aws)).rejects.toThrow();
  });

  it('NEGATIVE (cross-org enumeration avoided): the row carries the tags the gate reads, so foreign-org VMs are dropped at the LIST level (no per-box read)', async () => {
    // The list returns boxes for org-A AND org-B (a shared subscription). The worker drops org-B at the list level
    // using the carried `spotOrg` tag — it never needs to fresh-read org-B's box (which is the cross-org enumeration a
    // locator-only list would force). This adapter's job is to CARRY the tags; we assert they are present per row.
    const fake = new FakeCompute([
      { azureId: armId('rg', 'mine'), name: 'mine', resourceGroup: 'rg', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nA' } },
      { azureId: armId('rg', 'theirs'), name: 'theirs', resourceGroup: 'rg', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nB' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    // every row exposes its spotOrg nonce — the gate can discriminate org-A from org-B WITHOUT a fresh read.
    expect(rows.map((r) => r.tags.spotOrg).sort()).toEqual(['nA', 'nB']);
    // and the display `name` (not loc.name conflation) is present for the optional MANAGED_NAME_PREFIX gate.
    expect(rows.every((r) => typeof r.name === 'string' && r.name.length > 0)).toBe(true);
  });

  it('DI guard: an unwired inventory throws loudly (never silently returns [] — a dangerous "no managed boxes")', async () => {
    await expect(new AzureInventory().listManagedBoxes(ACCT)).rejects.toThrow(/not wired/i);
  });

  // The credential-bearing port (seam-rewire-DESIGN §1.3): a wired source mints + attaches the credential before the list.
  it('credential-bearing port: a wired source attaches the TokenCredential to the AccountRef the list call receives', async () => {
    const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
    const credSource = jest.fn(async (_acct: AccountRefV1) => ({ provider: 'azure' as const, tokenCredential: minted, expiresAt: null }));
    const fake = new FakeCompute([{ azureId: armId('rg', 'b'), name: 'b', resourceGroup: 'rg', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'nA' } }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await new AzureInventory(fake as any, credSource).listManagedBoxes(ACCT);
    expect(credSource).toHaveBeenCalledTimes(1);
    expect((fake.lastAccount as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(minted);
  });
});
