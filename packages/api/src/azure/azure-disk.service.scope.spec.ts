/**
 * The grant-scope fence, asserted on the REAL stamping path rather than only on the pure helper.
 *
 * A pure function that nobody calls protects nothing — and the escape codex found was precisely that the caller
 * derived each disk's resource group from the disk's OWN id, so a VM-scoped adopt could reach outside the operator's
 * grant using a credential that was genuinely allowed to. These pin that the fence sits in the path, and that it
 * refuses BEFORE the live-write gate rather than after.
 */
import { AzureDiskService } from './azure-disk.service';
import { OutOfGrantScopeError } from '../org/capabilities/grant-scope';
import { LiveTagWriteGatedError } from './live-tag-write-gate';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

const REF = { subscriptionId: 's1' } as never;
const diskId = (rg: string) => `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.Compute/disks/data0`;

function svcWithDisks(ids: string[]) {
  const update = jest.fn();
  const svc = new AzureDiskService();
  // The service builds its own ARM client, so the seam to stub is `clientFor` — the same shape the existing
  // gate-coverage suite uses. Stubbing it keeps the test on the REAL method body, which is the point.
  (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: { get: async () => ({ tags: {} }), beginUpdate: update } });
  (svc as never as { listDisks: unknown }).listDisks = async () =>
    ids.map((id, i) => ({ id, name: `d${i}`, role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: i, monthlyCost: null, currency: 'USD' }));
  return { svc, update };
}

describe('stampOrgOnVmDisks — the grant-scope fence is IN the path', () => {
  it('refuses a disk in a resource group outside the grant, and writes NOTHING', async () => {
    const { svc, update } = svcWithDisks([diskId('other-rg')]);
    await expect(svc.stampOrgOnVmDisks(REF, 'spot-rg', 'box', 'naaaaaaaaaaaaaaaaaaaaaaaa', { subscriptionId: 's1', resourceGroup: 'spot-rg' }, testOnlyLedgerToken()))
      .rejects.toBeInstanceOf(OutOfGrantScopeError);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses BEFORE the live-write gate — an out-of-scope resource is never even a gate question', async () => {
    // Ordering matters: if the live-write gate ran first, turning it on would expose the scope escape.
    const { svc, update } = svcWithDisks([diskId('other-rg')]);
    process.env.ALLOW_LIVE_TAG_WRITES = '1';
    try {
      await expect(svc.stampOrgOnVmDisks(REF, 'spot-rg', 'box', 'naaaaaaaaaaaaaaaaaaaaaaaa', { subscriptionId: 's1', resourceGroup: 'spot-rg' }, testOnlyLedgerToken()))
        .rejects.toBeInstanceOf(OutOfGrantScopeError);
      expect(update).not.toHaveBeenCalled();
    } finally {
      delete process.env.ALLOW_LIVE_TAG_WRITES;
    }
  });

  it('a disk INSIDE the grant reaches the live-write gate (so the fence is not simply refusing everything)', async () => {
    const { svc } = svcWithDisks([diskId('spot-rg')]);
    await expect(svc.stampOrgOnVmDisks(REF, 'spot-rg', 'box', 'naaaaaaaaaaaaaaaaaaaaaaaa', { subscriptionId: 's1', resourceGroup: 'spot-rg' }, testOnlyLedgerToken()))
      .rejects.toBeInstanceOf(LiveTagWriteGatedError); // the GATE-D refusal, NOT a scope refusal — asserted by
    // CLASS rather than by message text, so a reworded message cannot quietly turn this into a passing test.
  });
});
