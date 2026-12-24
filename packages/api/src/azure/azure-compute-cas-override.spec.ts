import { AzureComputeService } from './azure-compute.service';
import { TAG } from './vm-tags';

// This suite exercises the live tag-WRITE mechanics directly (the override CAS), so it runs with the GATE-D flag ON
// (the owner real-run path). The default-OFF gate is covered by live-tag-write-gate.spec.ts + the per-route specs.
// 2026-07-23 Tags-API migration: the write is a REST PATCH Merge at the VM scope (no If-Match exists on that API);
// the old ETag CAS is replaced by the in-mutex staleness gate + a POST-WRITE VERIFY of our own meta actionId.
const ORIGINAL_GATE = process.env.ALLOW_LIVE_TAG_WRITES;
beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
afterAll(() => { if (ORIGINAL_GATE === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = ORIGINAL_GATE; });
afterEach(() => jest.restoreAllMocks());

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;

/** gets: the sequence of VM reads (the CAS gate read, then the post-write verify read). */
function svcWith(gets: Array<Record<string, unknown>>, fetchRes: { ok: boolean; status?: number; body?: string } = { ok: true }) {
  const svc = new AzureComputeService();
  const get = jest.fn();
  for (const g of gets) get.mockResolvedValueOnce(g);
  get.mockResolvedValue(gets[gets.length - 1]);
  jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
  jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
  const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: fetchRes.ok, status: fetchRes.status ?? 200, text: async () => fetchRes.body ?? '' } as never);
  return { svc, get, tagFetch };
}

const meta = (actionId: string) => JSON.stringify({ actionId, source: 'activator' });
const patchOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body) as { operation: string; properties: { tags: Record<string, string> } };

describe('AzureComputeService.casOverrideTag — §2.1 compare-and-set on the live actionId (no clobber)', () => {
  it('UNCONDITIONAL write (expectActionId=null) MERGES only the patch keys and verifies its own meta post-write', async () => {
    const written = { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k-new') };
    const { svc, tagFetch } = svcWith([{ tags: { keep: 'me' } }, { tags: { keep: 'me', ...written } }]);
    const r = await svc.casOverrideTag(account, 'rg', 'box', null, written);
    expect(r).toEqual({ written: true });
    const body = patchOf(tagFetch.mock.calls[0]);
    expect(body.operation).toBe('Merge');
    expect(body.properties.tags).toEqual(written); // ONLY our keys — `keep` is untouched by construction
    const url = tagFetch.mock.calls[0][0] as string;
    expect(url).toBe('https://management.azure.com/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box/providers/Microsoft.Resources/tags/default?api-version=2021-04-01');
    const init = tagFetch.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('PATCH');
    // The token is attached by `armFetch` now (2026-08-29), so it arrives as a `Headers` instance rather than a
    // plain object. Same fact asserted: this PATCH carries the caller's token.
    expect(new Headers(init.headers as never).get('authorization')).toBe('Bearer tok');
    expect(init.signal).toBeDefined(); // the 30s bound — a hung ARM call can never wedge the mutex forever
  });

  it('CONDITIONAL clear writes when the live actionId STILL equals the expected one (expiry undoes its OWN wake)', async () => {
    const svcH = svcWith([{ tags: { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k1') } }]);
    // the verify read must echo OUR tombstone (we won) — mirror whatever the Merge body carried
    svcH.get.mockImplementation(async () => {
      const call = svcH.tagFetch.mock.calls[0];
      if (!call) return { tags: { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k1') } };
      return { tags: JSON.parse((call[1] as { body: string }).body).properties.tags };
    });
    const r = await svcH.svc.casOverrideTag(account, 'rg', 'box', 'k1', { [TAG.manualOverride]: 'none', [TAG.manualOverrideMeta]: '' });
    expect(r).toEqual({ written: true });
    expect(svcH.tagFetch).toHaveBeenCalledTimes(1);
  });

  it('CONDITIONAL clear is a NO-OP when a FRESHER actionId replaced the tag (never clobbers a fresh action)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k2-fresh') } }]);
    const r = await svc.casOverrideTag(account, 'rg', 'box', 'k1-stale', { [TAG.manualOverride]: 'none', [TAG.manualOverrideMeta]: '' });
    expect(r).toEqual({ written: false });
    expect(tagFetch).not.toHaveBeenCalled(); // no side effect
  });

  it('CONDITIONAL clear is a NO-OP when the meta tag is absent/malformed (fail closed — never match)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: 'not-json' } }]);
    const r = await svc.casOverrideTag(account, 'rg', 'box', 'k1', { [TAG.manualOverride]: 'none' });
    expect(r).toEqual({ written: false });
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('a CLEAR (empty meta) gets a service-stamped TOMBSTONE actionId and IS post-write-verified — a fresher write after our clear → written:false (codex F2)', async () => {
    const { svc, tagFetch } = svcWith([
      { tags: { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k1') } }, // gate: matches expect k1
      { tags: { [TAG.manualOverrideMeta]: meta('k-NEWER') } }, // verify read: a newer action landed after our clear
    ]);
    const r = await svc.casOverrideTag(account, 'rg', 'box', 'k1', { [TAG.manualOverride]: 'none', [TAG.manualOverrideMeta]: '' });
    expect(r).toEqual({ written: false }); // the empty-meta clear could NEVER verify before the tombstone fix
    const body = patchOf(tagFetch.mock.calls[0]);
    const stamped = JSON.parse(body.properties.tags[TAG.manualOverrideMeta]) as { actionId: string; clearedFrom: string };
    expect(stamped.actionId).toMatch(/^clear-/); // the tombstone the verify keys on
    expect(stamped.clearedFrom).toBe('k1');
  });

  it('POST-WRITE VERIFY: a concurrent fresher write that overwrote ours mid-flight → written:false (replaces the old 412 CAS)', async () => {
    const { svc } = svcWith([
      { tags: {} }, // gate read: unconditional path
      { tags: { [TAG.manualOverrideMeta]: meta('k-SOMEONE-ELSE') } }, // verify read: not our actionId — we lost
    ]);
    const r = await svc.casOverrideTag(account, 'rg', 'box', null, { [TAG.manualOverride]: 'run', [TAG.manualOverrideMeta]: meta('k-mine') });
    expect(r).toEqual({ written: false });
  });

  it('a non-2xx Tags-API response surfaces as a SAFE error (never swallowed — §1.1/§3.7 typed errors carry context)', async () => {
    const { svc } = svcWith([{ tags: {} }], { ok: false, status: 500, body: 'boom' });
    await expect(svc.casOverrideTag(account, 'rg', 'box', null, { [TAG.manualOverride]: 'run' })).rejects.toThrow(/tag Merge on box failed \(HTTP 500\)/);
  });

  it('refuses a write that would exceed the 50-tag limit — no REST write', async () => {
    const existing: Record<string, string> = {};
    for (let i = 0; i < 50; i++) existing[`t${i}`] = 'x';
    const { svc, tagFetch } = svcWith([{ tags: existing }]);
    await expect(svc.casOverrideTag(account, 'rg', 'box', null, { [TAG.manualOverride]: 'run' })).rejects.toThrow(/50-tag limit/);
    expect(tagFetch).not.toHaveBeenCalled();
  });
});
