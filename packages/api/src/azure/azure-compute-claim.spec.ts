import { AzureComputeService } from './azure-compute.service';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

// This suite exercises the live tag-WRITE mechanics directly (the adoption claim), so it runs with the GATE-D flag
// ON (the owner real-run path). 2026-07-23 Tags-API migration: the claim is a REST Merge + a POST-WRITE spotOrg
// verify; the AUTHORITATIVE cross-instance arbiter is the DB claim registry in the mt-governance caller.
const ORIGINAL_GATE = process.env.ALLOW_LIVE_TAG_WRITES;
beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
afterAll(() => { if (ORIGINAL_GATE === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = ORIGINAL_GATE; });
afterEach(() => jest.restoreAllMocks());

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'a'.repeat(24) };

function svcWith(gets: Array<Record<string, unknown>>, fetchRes: { ok: boolean; status?: number } = { ok: true }) {
  const svc = new AzureComputeService();
  const get = jest.fn();
  for (const g of gets) get.mockResolvedValueOnce(g);
  get.mockResolvedValue(gets[gets.length - 1]);
  jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
  jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
  const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: fetchRes.ok, status: fetchRes.status ?? 200, text: async () => '' } as never);
  return { svc, get, tagFetch };
}

describe('AzureComputeService.claimUnmanagedVm — conditional adoption (codex: no last-write-wins claim race)', () => {
  it('claims an unmanaged SPOT VM: Merge with ONLY the claim tags, then a post-write spotOrg verify', async () => {
    const { svc, tagFetch } = svcWith([
      { tags: { keep: 'me' }, priority: 'Spot' },
      { tags: { keep: 'me', ...CLAIM } }, // verify read: our spotOrg is live
    ]);
    await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken());
    const body = JSON.parse((tagFetch.mock.calls[0][1] as { body: string }).body) as { operation: string; properties: { tags: Record<string, string> } };
    expect(body.operation).toBe('Merge');
    expect(body.properties.tags).toEqual(CLAIM); // patch-only — `keep` never leaves our hands
  });

  it('REFUSES a VM that is already managed (claimed concurrently between list and write), no write', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.managedBy]: MANAGED_BY_VALUE }, priority: 'Spot' }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/already managed/i);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('REFUSES a VM carrying a FOREIGN tool\'s managedBy tag — another controller\'s ownership is never overwritten (codex F3)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.managedBy]: 'some-other-tool' }, priority: 'Spot' }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/another tool/i);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('REFUSES a NON-spot VM (spot-only), no write', async () => {
    const { svc, tagFetch } = svcWith([{ tags: {}, priority: 'Regular' }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/spot-only/i);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('POST-WRITE VERIFY: a concurrent claim whose spotOrg won the merge → clear concurrent-claim refusal (replaces the old 412)', async () => {
    const { svc } = svcWith([
      { tags: {}, priority: 'Spot' },
      { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: 'n' + 'b'.repeat(24) } }, // someone else's org is live
    ]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/concurrent claim|adoption refused/i);
  });
});
