import { ComputeManagementClient } from '@azure/arm-compute';
import { createFencePolicy, FENCE_ABORT_MS, FenceRefused, type FencePolicy } from './hold-fence';

/**
 * AC15 (i)/(ii) — the fence, pinned against a REAL ARM client pipeline (`@azure/arm-compute`'s own), not a mock of one:
 *  (i)  registered `afterPhase: 'Sign'`, the fence is the LAST policy before the transport, so a generation bump injected
 *       inside an EARLIER policy (any `await` of ours or the SDK's before it) makes the send abort — nothing reaches the
 *       transport;
 *  (ii) a request whose transport never answers is aborted at 30 s and recorded `possibly-sent`; only a fence refusal is `unsent`.
 */

const cred = { getToken: async () => ({ token: 'tok', expiresOnTimestamp: Date.now() + 3_600_000 }) };

interface Seen { url: string; aborted: () => boolean; signal: AbortSignal | undefined }

function clientWith(fence: FencePolicy, transport: (req: { url: string; abortSignal?: AbortSignal }) => Promise<{ status: number; body: string }>, before?: () => Promise<void>) {
  const seen: Seen[] = [];
  const httpClient = {
    sendRequest: async (req: { url: string; headers: { toJSON(): unknown }; abortSignal?: AbortSignal; method: string }) => {
      seen.push({ url: req.url, aborted: () => req.abortSignal?.aborted ?? false, signal: req.abortSignal });
      const r = await transport(req);
      return { request: req, status: r.status, headers: { get: () => undefined, has: () => false, set() { /* noop */ }, delete() { /* noop */ }, toJSON: () => ({}), [Symbol.iterator]: function* () { /* empty */ } }, bodyAsText: r.body };
    },
  };
  // `retryOptions: {maxRetries: 0}` keeps one transport call per request; the pipeline is the SDK's own
  const client = new ComputeManagementClient(cred as never, '00000000-0000-0000-0000-000000000000', { httpClient: httpClient as never, retryOptions: { maxRetries: 0 } });
  if (before) client.pipeline.addPolicy({ name: 'earlier-policy-that-bumps-the-generation', sendRequest: async (request, next) => { await before(); return next(request); } }, { afterPhase: 'Sign' });
  client.pipeline.addPolicy(fence, { afterPhase: 'Sign' });
  return { client, seen };
}

const DISK_OK = JSON.stringify({ id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/d', name: 'd', location: 'eastus' });

describe('createFencePolicy on a real ARM pipeline', () => {
  it('(i) a generation bump injected in an EARLIER policy makes the send abort: the transport is never reached, the request is recorded unsent', async () => {
    let generation = 3;
    const recorded: string[] = [];
    const fence = createFencePolicy({
      holdId: 'h1', expected: 3, currentGeneration: async () => generation, record: async (o) => { recorded.push(o); },
    });
    const { client, seen } = clientWith(fence, async () => ({ status: 200, body: DISK_OK }), async () => { generation = 4; });
    await expect(client.disks.get('rg', 'd')).rejects.toThrow(/taken over/);
    expect(seen).toHaveLength(0);
    expect(recorded).toEqual(['unsent']);
  });

  it('(i) registered afterPhase Sign, the fence is the LAST policy of the SDK\'s pipeline — only the transport follows it', () => {
    const fence = createFencePolicy({ holdId: 'h1', expected: 3, currentGeneration: async () => 3, record: async () => undefined });
    const { client } = clientWith(fence, async () => ({ status: 200, body: DISK_OK }));
    const names = client.pipeline.getOrderedPolicies().map((p) => p.name);
    expect(names[names.length - 1]).toBe(fence.name);
    expect(names.length).toBeGreaterThan(3); // the SDK's own policies (retry, signing, …) all come before it
  });

  it('with the generation intact the request goes through the transport and nothing is recorded', async () => {
    const recorded: string[] = [];
    const fence = createFencePolicy({ holdId: 'h1', expected: 3, currentGeneration: async () => 3, record: async (o) => { recorded.push(o); } });
    const { client, seen } = clientWith(fence, async () => ({ status: 200, body: DISK_OK }));
    const disk = await client.disks.get('rg', 'd');
    expect(disk.name).toBe('d');
    expect(seen).toHaveLength(1);
    expect(recorded).toEqual([]);
  });

  it('a hold that is GONE (generation null) refuses the send too', async () => {
    const fence = createFencePolicy({ holdId: 'h1', expected: 0, currentGeneration: async () => null, record: async () => undefined });
    const { client, seen } = clientWith(fence, async () => ({ status: 200, body: DISK_OK }));
    await expect(client.disks.get('rg', 'd')).rejects.toThrow(FenceRefused);
    expect(seen).toHaveLength(0);
  });

  it('(ii) a transport that never answers is aborted at the abort window and recorded possibly-sent — never unsent', async () => {
    const recorded: string[] = [];
    const fence = createFencePolicy({ holdId: 'h1', expected: 0, abortMs: 50, currentGeneration: async () => 0, record: async (o) => { recorded.push(o); } });
    const { client, seen } = clientWith(fence, (req) => new Promise((_, reject) => {
      req.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    await expect(client.disks.get('rg', 'd')).rejects.toBeDefined();
    expect(seen).toHaveLength(1); // the request DID reach the transport
    expect(seen[0].aborted()).toBe(true);
    expect(recorded).toEqual(['possibly-sent']);
  });

  it('(ii) a transport failure (dropped connection) is also possibly-sent', async () => {
    const recorded: string[] = [];
    const fence = createFencePolicy({ holdId: 'h1', expected: 0, currentGeneration: async () => 0, record: async (o) => { recorded.push(o); } });
    const { client } = clientWith(fence, async () => { throw new Error('ECONNRESET'); });
    await expect(client.disks.get('rg', 'd')).rejects.toBeDefined();
    expect(recorded).toEqual(['possibly-sent']);
  });

  it('keeps a caller\'s own abort signal working (the combined signal aborts when the upstream one does)', async () => {
    const fence = createFencePolicy({ holdId: 'h1', expected: 0, currentGeneration: async () => 0, record: async () => undefined });
    const { client, seen } = clientWith(fence, (req) => new Promise((_, reject) => {
      req.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const upstream = new AbortController();
    const call = client.disks.get('rg', 'd', { abortSignal: upstream.signal });
    await new Promise((r) => setTimeout(r, 20));
    upstream.abort();
    await expect(call).rejects.toBeDefined();
    expect(seen[0].aborted()).toBe(true);
  });
});

describe('createFencePolicy — the structural contract', () => {
  it('the default abort window is 30 seconds', () => {
    expect(FENCE_ABORT_MS).toBe(30_000);
  });

  it('checks the generation AFTER being called, not at construction (a bump between creation and send is seen)', async () => {
    let generation = 1;
    const fence = createFencePolicy({ holdId: 'h', expected: 1, currentGeneration: async () => generation, record: async () => undefined });
    generation = 2;
    await expect(fence.sendRequest({}, async () => 'sent')).rejects.toBeInstanceOf(FenceRefused);
  });

  it('a synchronous throw from next() is recorded possibly-sent and rethrown', async () => {
    const recorded: string[] = [];
    const fence = createFencePolicy({ holdId: 'h', expected: 1, currentGeneration: async () => 1, record: async (o) => { recorded.push(o); } });
    await expect(fence.sendRequest({}, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(recorded).toEqual(['possibly-sent']);
  });

  it('FenceRefused says nothing was sent', () => {
    const e = new FenceRefused('h9');
    expect(e.unsent).toBe(true);
    expect(e.message).toContain('h9');
  });
});
