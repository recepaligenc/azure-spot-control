/**
 * AzureComputeService.mergeScheduleTags tests (Wave 3, design Decision B) — the schedule-tag SAFE MERGE primitive the
 * Wave-3 seam delegates to. 2026-07-23 Tags-API migration: the write is a REST PATCH `Merge` at the VM scope carrying
 * ONLY the four schedule keys — a concurrent override/spotOrg/managedBy tag is untouchable BY CONSTRUCTION (Merge
 * cannot drop what it does not name), which retires the old ETag/412 re-read-and-retry machinery entirely. Covers:
 *  - GATE-D gate-OFF (default): ZERO tag write fires on ANY path (the live read/merge prep still runs).
 *  - the Merge body carries ONLY allowed schedule keys (a smuggled override key is stripped, never written here).
 *  - the 50-tag limit (a write that would exceed it is refused, no REST write).
 *  - a non-2xx Tags-API response surfaces as an error (never swallowed).
 * ZERO live Azure — the ComputeManagementClient is mocked behind `clientFor`; the REST write behind a fetch spy.
 */
import { AzureComputeService } from './azure-compute.service';
import { LiveTagWriteGatedError } from './live-tag-write-gate';
import { TAG } from './vm-tags';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const SCHEDULE_PATCH = {
  [TAG.scheduleEnabled]: 'true',
  [TAG.openUk]: '08:00',
  [TAG.closeUk]: '18:00',
  [TAG.days]: '1,2,3,4,5',
};

afterEach(() => jest.restoreAllMocks());

/** `after` is what the post-write verification read of an ownership removal sees (default: the same VM). */
function svcWith(vm: Record<string, unknown>, fetchRes: { ok: boolean; status?: number; body?: string } = { ok: true }, after: Record<string, unknown> = vm) {
  const svc = new AzureComputeService();
  const client = { virtualMachines: { get: jest.fn().mockResolvedValueOnce(vm).mockResolvedValue(after) } };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
  const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: fetchRes.ok, status: fetchRes.status ?? 200, text: async () => fetchRes.body ?? '' } as never);
  return { svc, client, tagFetch };
}

const bodyOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body) as { operation: string; properties: { tags: Record<string, string> } };

describe('AzureComputeService — GATE-D covers EVERY live tag-write path (default ALLOW_LIVE_TAG_WRITES unset, codex BLOCKER)', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeEach(() => delete process.env.ALLOW_LIVE_TAG_WRITES);
  afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

  it('mergeScheduleTags: gate OFF → throws + ZERO tag write (the live read still ran)', async () => {
    const { svc, client, tagFetch } = svcWith({ tags: { keep: 'me' } });
    await expect(svc.mergeScheduleTags(account, 'rg', 'box', SCHEDULE_PATCH)).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(tagFetch).not.toHaveBeenCalled(); // the REST WRITE never fired
    expect(client.virtualMachines.get).toHaveBeenCalled(); // the in-mutex read DID run (the gate is at the write)
  });

  // codex BLOCKER finding 1 (kept post-migration): the gate lives at the shared low-level boundary (applyTagPatch),
  // so the legacy schedule path (mergeTags), the override path, and removeTags are ALL gated default-OFF.
  it('mergeTags (the LEGACY schedule PUT + override path): gate OFF → throws + ZERO tag write', async () => {
    const { svc, tagFetch } = svcWith({ tags: { keep: 'me' } });
    await expect(svc.mergeTags(account, 'rg', 'box', { [TAG.scheduleEnabled]: 'true', [TAG.openUk]: '08:00' })).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('removeTags (the release path): gate OFF → throws + ZERO tag write', async () => {
    const { svc, tagFetch } = svcWith({ tags: { managedBy: 'spot-gatekeeper' } });
    await expect(svc.removeTags(account, 'rg', 'box', ['managedBy'], testOnlyLedgerToken())).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('claimUnmanagedVm (the adoption path): gate OFF → throws + ZERO tag write', async () => {
    const { svc, tagFetch } = svcWith({ tags: {}, priority: 'Spot' });
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', { managedBy: 'spot-gatekeeper', spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa' }, testOnlyLedgerToken())).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('casOverrideTag (the override intent path): gate OFF → throws + ZERO tag write', async () => {
    const { svc, tagFetch } = svcWith({ tags: { keep: 'me' } });
    await expect(svc.casOverrideTag(account, 'rg', 'box', null, { manualOverride: 'run' })).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(tagFetch).not.toHaveBeenCalled();
  });
});

describe('AzureComputeService.mergeScheduleTags — Tags-API Merge (gate ON for the owner real-run path)', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeEach(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

  it('the Merge body carries ONLY the four schedule keys — a concurrent override/spotOrg/managedBy tag is untouchable by construction', async () => {
    const liveTags = {
      [TAG.managedBy]: 'spot-gatekeeper',
      [TAG.spotOrg]: 'naaaaaaaaaaaaaaaaaaaaaaaa',
      [TAG.manualOverride]: 'run', // a concurrent override the schedule write must NOT clobber
      [TAG.manualOverrideMeta]: JSON.stringify({ actionId: 'k-fresh' }),
    };
    const { svc, tagFetch } = svcWith({ tags: liveTags });
    await svc.mergeScheduleTags(account, 'rg', 'box', SCHEDULE_PATCH);
    expect(tagFetch).toHaveBeenCalledTimes(1);
    expect((tagFetch.mock.calls[0][0] as string)).toContain('/providers/Microsoft.Resources/tags/default');
    const body = bodyOf(tagFetch.mock.calls[0]);
    expect(body.operation).toBe('Merge');
    expect(body.properties.tags).toEqual(SCHEDULE_PATCH); // ONLY our keys — the concurrent tags are not in the request at all
  });

  it('writes ONLY the allowed schedule keys — a smuggled override key in the patch is STRIPPED (not written via this path)', async () => {
    const { svc, tagFetch } = svcWith({ tags: {} });
    await svc.mergeScheduleTags(account, 'rg', 'box', { ...SCHEDULE_PATCH, [TAG.manualOverride]: 'stop' } as Record<string, string>);
    const body = bodyOf(tagFetch.mock.calls[0]);
    expect(body.properties.tags[TAG.manualOverride]).toBeUndefined(); // it has its own dedicated writer
    expect(body.properties.tags[TAG.scheduleEnabled]).toBe('true');
  });

  it('refuses a write that would exceed the 50-tag limit — no REST write', async () => {
    const existing: Record<string, string> = {};
    for (let i = 0; i < 49; i++) existing[`t${i}`] = 'x'; // 49 existing + 4 new schedule keys → 53 > 50
    const { svc, tagFetch } = svcWith({ tags: existing });
    await expect(svc.mergeScheduleTags(account, 'rg', 'box', SCHEDULE_PATCH)).rejects.toThrow(/50-tag limit/);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('a non-2xx Tags-API response surfaces as a SAFE error (never swallowed)', async () => {
    const { svc } = svcWith({ tags: {} }, { ok: false, status: 500, body: 'boom' });
    await expect(svc.mergeScheduleTags(account, 'rg', 'box', SCHEDULE_PATCH)).rejects.toThrow(/tag Merge on box failed \(HTTP 500\)/);
  });
});

describe('AzureComputeService.removeTags — Tags-API selective Delete (gate ON)', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeEach(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

  it('deletes ONLY the named keys via the Delete operation (unrelated keys are not in the request)', async () => {
    const { svc, tagFetch } = svcWith({ tags: { managedBy: 'spot-gatekeeper', spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa', keep: 'me' } }, { ok: true }, { tags: { spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa', keep: 'me' } });
    await svc.removeTags(account, 'rg', 'box', ['managedBy'], testOnlyLedgerToken());
    const body = bodyOf(tagFetch.mock.calls[0]);
    expect(body.operation).toBe('Delete');
    expect(body.properties.tags).toEqual({ managedBy: 'spot-gatekeeper' }); // only the removed key, with its live value
  });

  it('removing keys the VM does not carry is a NO-OP (no REST write at all)', async () => {
    const { svc, tagFetch } = svcWith({ tags: { keep: 'me' } });
    await svc.removeTags(account, 'rg', 'box', ['managedBy'], testOnlyLedgerToken());
    expect(tagFetch).not.toHaveBeenCalled();
  });
});
