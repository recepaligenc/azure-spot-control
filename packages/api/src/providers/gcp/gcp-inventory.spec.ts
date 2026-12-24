/**
 * Spec for GcpInventory (the GCP realization of InventoryV1, BLOCKER #2 — MOCKED parity body). Proves it lists via
 * aggregatedList, inverse-maps GCP labels → canonical tags, carries the LIVE selfLink as the canonical id +
 * the instance name + tags, and defensively drops a row without our managedBy label. ZERO live GCP.
 */
import { GcpInventory, type GcpInventoryClient, type GcpNativeInventoryInstance } from './gcp-inventory';
import type { AccountRefV1 } from '../provider-seam';

const ACCT: AccountRefV1 = { provider: 'gcp', accountScopeId: 'acme-prod', orgScopeId: 'org-1', accountRecordId: 'a-1' };
const selfLink = (name: string) => `//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/${name}`;

class FakeClient implements GcpInventoryClient {
  calls = 0;
  constructor(private readonly rows: GcpNativeInventoryInstance[]) {}
  async aggregatedList(_args: { accessToken: string; project: string }) {
    this.calls += 1;
    return this.rows;
  }
}

const minter = async (_a: AccountRefV1) => ({ accessToken: 'mock-wif-token:acme-prod' });
const inv = (fake: FakeClient) => new GcpInventory(fake, minter);

describe('GcpInventory.listManagedBoxes — aggregatedList → ManagedBoxRefV1 (labels→tags, live selfLink id)', () => {
  it('maps each managed instance: live selfLink as resourceId, instance name, and inverse-mapped tags', async () => {
    const fake = new FakeClient([
      { selfLink: selfLink('box-1'), name: 'box-1', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper', spot_org: 'nA' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(1);
    expect(rows[0].loc.resourceId).toBe(selfLink('box-1')); // the LIVE selfLink (name-reuse safe)
    expect(rows[0].loc.name).toBe('box-1');
    expect(rows[0].name).toBe('box-1');
    // labels are INVERSE-mapped to the canonical tag keys the gate reads (managed_by → managedBy, spot_org → spotOrg).
    expect(rows[0].tags.managedBy).toBe('spot-gatekeeper');
    expect(rows[0].tags.spotOrg).toBe('nA');
  });

  it('defensively DROPS a row whose inverse-mapped managedBy is not ours (never trust the server filter alone)', async () => {
    const fake = new FakeClient([
      { selfLink: selfLink('ours'), name: 'ours', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper' } },
      { selfLink: selfLink('theirs'), name: 'theirs', zone: 'us-central1-a', labels: { team: 'other' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('ours');
  });

  it('drops a row with no well-formed selfLink (never emits a half-parsed / invalid id)', async () => {
    const fake = new FakeClient([
      { selfLink: 'not-a-self-link', name: 'bad', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(0);
  });

  it('lists once and carries per-row spotOrg nonces (the cross-org list-level gate input)', async () => {
    const fake = new FakeClient([
      { selfLink: selfLink('a'), name: 'a', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper', spot_org: 'nA' } },
      { selfLink: selfLink('b'), name: 'b', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper', spot_org: 'nB' } },
    ]);
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(fake.calls).toBe(1);
    expect(rows.map((r) => r.tags.spotOrg).sort()).toEqual(['nA', 'nB']);
  });
});
