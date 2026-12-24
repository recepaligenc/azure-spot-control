/**
 * GATE-D COMPREHENSIVENESS (codex round-2 BLOCKER): the default-off ALLOW_LIVE_TAG_WRITES gate must cover EVERY live
 * tag-mutation SDK boundary — not just the VM tag writers, but the disk + public-IP tag-REPAIR paths reachable from
 * the adoption-repair flow. With the gate OFF (default), each throws the gated error and fires ZERO SDK write — so no
 * live Azure tag mutation can happen on ANY path without the owner's explicit flag (the no-azure-vm-mutations rule).
 *
 * The VM tag writers (mergeTags / casOverrideTag / mergeScheduleTags / claimUnmanagedVm / removeTags) are covered by
 * azure-compute-schedule-tags.spec.ts; this file covers the NON-compute tag-mutation paths (disk + IP re-stamp).
 */
import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { LiveTagWriteGatedError } from './live-tag-write-gate';
import { TAG } from './vm-tags';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const NONCE = 'n' + 'a'.repeat(24);

const GRANT_SCOPE = { subscriptionId: 's1', resourceGroup: null }; // subscription-wide: this suite tests the
// GATE-D live-write gate, not the scope fence — a null RG keeps every fixture in scope so the two stay independent.

describe('GATE-D covers the DISK tag-repair path (stampOrgOnVmDisks) — default OFF', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeEach(() => delete process.env.ALLOW_LIVE_TAG_WRITES);
  afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

  it('gate OFF → throws LiveTagWriteGatedError + ZERO SDK disk-tag write', async () => {
    const svc = new AzureDiskService();
    const beginUpdateAndWait = jest.fn(async () => ({}));
    const client = { disks: { get: jest.fn(async () => ({ tags: {} })), beginUpdate: beginUpdateAndWait } };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    // a managed data disk with neither tag → the method would re-stamp it (so the gate is the only thing stopping the write).
    jest.spyOn(svc, 'listDisks').mockResolvedValue([
      { id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/data0', name: 'data0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' } as never,
    ]);
    await expect(svc.stampOrgOnVmDisks(account, 'rg', 'vm1', NONCE, GRANT_SCOPE, testOnlyLedgerToken())).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(beginUpdateAndWait).not.toHaveBeenCalled(); // ZERO live disk-tag write
  });
});

describe('GATE-D covers the PUBLIC-IP tag-repair path (stampOrgOnPublicIp) — default OFF', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeEach(() => delete process.env.ALLOW_LIVE_TAG_WRITES);
  afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

  it('gate OFF → throws LiveTagWriteGatedError + ZERO SDK IP-tag write', async () => {
    const svc = new AzureNetworkService();
    const beginCreateOrUpdateAndWait = jest.fn(async () => ({}));
    const client = { publicIPAddresses: { get: jest.fn(async () => ({ tags: {} })), updateTags: beginCreateOrUpdateAndWait } };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    // describe() resolves a public IP that lacks our tags → the method would re-stamp it (only the gate stops the write).
    jest.spyOn(svc, 'describe').mockResolvedValue({
      network: {} as never,
      refs: { publicIpRg: 'rg', publicIpName: 'pip1' } as never,
    });
    await expect(svc.stampOrgOnPublicIp(account, '/subscriptions/s1/.../nic1', NONCE, GRANT_SCOPE, testOnlyLedgerToken())).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(beginCreateOrUpdateAndWait).not.toHaveBeenCalled(); // ZERO live IP-tag write
  });

  it('a public IP already correctly tagged is a no-op (no SDK write even with the gate on or off)', async () => {
    process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    const svc = new AzureNetworkService();
    const beginCreateOrUpdateAndWait = jest.fn(async () => ({}));
    const client = {
      publicIPAddresses: {
        get: jest.fn(async () => ({ tags: { [TAG.managedBy]: 'spot-gatekeeper', [TAG.spotOrg]: NONCE } })),
        updateTags: beginCreateOrUpdateAndWait,
      },
    };
    jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    jest.spyOn(svc, 'describe').mockResolvedValue({ network: {} as never, refs: { publicIpRg: 'rg', publicIpName: 'pip1' } as never });
    await svc.stampOrgOnPublicIp(account, '/nic', NONCE, GRANT_SCOPE, testOnlyLedgerToken());
    expect(beginCreateOrUpdateAndWait).not.toHaveBeenCalled(); // already tagged → skip (never re-writes)
  });
});
