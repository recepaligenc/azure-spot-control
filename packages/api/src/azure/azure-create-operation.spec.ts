import { requiredCapability, expressRoleActions, EXPRESS_MACHINE_BUNDLES, EXPRESS_SUBSCRIPTION_BUNDLES, EXPRESS_EXCLUDED_BUNDLES } from '@idlezero/contracts';
import { ComputeManagementClient } from '@azure/arm-compute';
import { NetworkManagementClient } from '@azure/arm-network';
import { createHttpHeaders, type PipelineRequest } from '@azure/core-rest-pipeline';
import type { AccountRef } from './azure-credential';
import { journalCreateWrite, readCreateOperation, validCreateReceipt, type CreateOperationReceipt, type CreateWriteEvent } from './azure-create-operation';

const sub = '11111111-1111-1111-1111-111111111111';
const target = `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box`;
const url = `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Compute/locations/eastus/operations/abc?api-version=2024-07-01`;
const getToken = jest.fn(async () => ({ token: 'test-only-token', expiresOnTimestamp: Date.now() + 3600000 }));
const account: AccountRef = { subscriptionId: sub, tenantId: 'tenant', source: 'sp', tokenCredential: { getToken } };
const receipt = (over: Partial<CreateOperationReceipt> = {}): CreateOperationReceipt => ({ targetId: target, subscriptionId: sub, tenantId: 'tenant', pollUrl: url, mode: 'status', ...over });
let fetchSpy: jest.SpyInstance;
beforeEach(() => { getToken.mockClear(); fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"status":"Succeeded"}', { status: 200 })); });
afterEach(() => jest.restoreAllMocks());

describe('create operation evidence — credential boundary and GET-only recovery', () => {
  it.each([
    'http://management.azure.com/x', 'https://127.0.0.1/x', 'http://169.254.169.254/metadata/identity/oauth2/token',
    url.replace('management.azure.com', 'management.azure.com.evil.test'), url.replace('https://', 'https://user:pass@'),
    url + '#secret', url + '&sig=secret', url + '&api-version=2024-07-01', url.replace(sub, 'other'),
    url.replace('Microsoft.Compute', 'Microsoft.Network'), url.replace('/operations/abc', '/operations/%2e%2e/abc'),
    url.replace('/locations/eastus', '/resourceGroups/other/locations/eastus'), url.replace('/operations/abc', '/operations/../abc'),
    url.replace('management.azure.com', 'management.azure.com:444'), 'x'.repeat(5000),
  ])('rejects %s before token acquisition or transport', async (pollUrl) => {
    expect(await readCreateOperation(account, receipt({ pollUrl }))).toBe('unreadable');
    expect(getToken).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('rejects a changed tenant, target subscription, or bound resource group before token acquisition', async () => {
    expect(await readCreateOperation({ ...account, tenantId: 'other' }, receipt())).toBe('unreadable');
    expect(await readCreateOperation(account, receipt({ targetId: target.replace(sub, 'other') }))).toBe('unreadable');
    expect(await readCreateOperation({ ...account, scopeRg: 'other' }, receipt())).toBe('unreadable');
    expect(getToken).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
  });
  it.each(['Succeeded', 'Failed', 'Canceled', 'Running', 'nonsense'])('reads %s without issuing a mutation', async (status) => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ status }), { status: 200 }));
    expect(await readCreateOperation(account, receipt())).toBe(status === 'Running' ? 'InProgress' : status === 'nonsense' ? 'unreadable' : status);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET', redirect: 'error' }));
    expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('authorization')).toBe('Bearer test-only-token');
  });
  it.each([202, 204, 302, 401, 403, 404, 429, 500])('HTTP %s is never terminal evidence or followed to a different location', async (status) => {
    fetchSpy.mockResolvedValue(new Response(null, { status, headers: { Location: 'http://169.254.169.254/metadata' } }));
    expect(await readCreateOperation(account, receipt())).toBe('unreadable'); expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('unknown, malformed, oversized or failed reads stay unresolved', async () => {
    for (const body of ['{}', 'not json', ' '.repeat(65537)]) {
      fetchSpy.mockResolvedValueOnce(new Response(body, { status: 200 }));
      expect(await readCreateOperation(account, receipt())).toBe('unreadable');
    }
    fetchSpy.mockRejectedValueOnce(new Error('timeout')); expect(await readCreateOperation(account, receipt())).toBe('unreadable');
  });
  it('resource-mode proof needs the exact resource id and an explicit provisioning state', async () => {
    const r = receipt({ pollUrl: `https://management.azure.com${target}?api-version=2024-07-01`, mode: 'resource' });
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: target, properties: { provisioningState: 'Succeeded' } })));
    expect(await readCreateOperation(account, r)).toBe('Succeeded');
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: target + '-replacement', properties: { provisioningState: 'Succeeded' } })));
    expect(await readCreateOperation(account, r)).toBe('unreadable');
  });
  it('firsthand completion is scoped, durable and needs no token or network', async () => {
    expect(await readCreateOperation(account, receipt({ pollUrl: undefined, mode: undefined, terminal: 'Succeeded' }))).toBe('Succeeded');
    expect(fetchSpy).not.toHaveBeenCalled(); expect(getToken).not.toHaveBeenCalled();
  });
});

describe('create write protocol — persist before send and accepted before poll', () => {
  describe('provider-signed operation queries — encrypted and target-bound', () => {
    const originalKey = process.env.SECRETS_KEY;
    const signed = url + '&p=opaque%2Bresource&t=123&c=cluster&s=&h=fixture-signature';
    beforeEach(() => { process.env.SECRETS_KEY = Buffer.alloc(32, 7).toString('base64'); });
    afterEach(() => { if (originalKey === undefined) delete process.env.SECRETS_KEY; else process.env.SECRETS_KEY = originalKey; });
    async function capture(pollUrl = signed) {
      const events: CreateWriteEvent[] = [];
      await expect(journalCreateWrite(account, target, 'create', async e => {
        events.push(e); if (e.phase === 'accepted') throw new Error('crash');
      }, async () => ({ toString: () => JSON.stringify({ state: { config: { metadata: { mode: 'OperationLocation' }, operationLocation: pollUrl } } }), pollUntilDone: async () => null }))).rejects.toThrow('crash');
      return events[1].receipt;
    }
    it('journals no plaintext signature and reconstructs the original signed GET after serialization', async () => {
      const r = JSON.parse(JSON.stringify(await capture())) as CreateOperationReceipt;
      expect(r.pollUrl).toBe(url); expect(r.protectedQuery).toBeTruthy();
      expect(JSON.stringify(r)).not.toContain('fixture-signature'); expect(JSON.stringify(r)).not.toContain('opaque');
      expect(await readCreateOperation(account, r)).toBe('Succeeded');
      expect(fetchSpy.mock.calls[0][0]).toBe(signed);
      expect(fetchSpy.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
    });
    it('refuses ciphertext moved to a different target or route before token or network', async () => {
      const r = await capture();
      for (const altered of [{ ...r, targetId: target + '-other' }, { ...r, pollUrl: url.replace('/abc?', '/def?') },
        { ...r, pollUrl: url.replace('2024-07-01', '2025-04-01') },
        { ...r, tenantId: 'other' }, { ...r, terminal: 'Succeeded' as const }, { ...r, protectedQuery: 'bad.ciphertext.value' }]) {
        expect(await readCreateOperation(account, altered)).toBe('unreadable');
      }
      expect(getToken).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
    });
    it('fails closed when the key is missing or rotated; never downgrades to an unsigned poll', async () => {
      const r = await capture(); process.env.SECRETS_KEY = Buffer.alloc(32, 8).toString('base64');
      expect(await readCreateOperation(account, r)).toBe('unreadable');
      delete process.env.SECRETS_KEY;
      expect(await readCreateOperation(account, r)).toBe('unreadable');
      expect((await capture()).pollUrl).toBeUndefined();
      expect(getToken).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
    });
    it.each([signed + '&sig=extra', signed + '&h=duplicate', signed.replace('management.azure.com', 'evil.invalid'),
      signed.replace('/abc?', '/%2e%2e?'), signed.replace('cluster', '%0a')])('refuses unsupported signed URL shape without persisting it', async pollUrl => {
      const r = await capture(pollUrl); expect(r.pollUrl).toBeUndefined(); expect(r.protectedQuery).toBeUndefined();
      expect(getToken).not.toHaveBeenCalled();
    });
  });

  it.each(['Compute', 'Network'])('persists the installed %s PUT201 Body poller without an async header', async provider => {
    const targetId = provider === 'Compute' ? target : target.replace('Microsoft.Compute/virtualMachines', 'Microsoft.Network/networkInterfaces');
    const methods: string[] = [];
    const httpClient = { sendRequest: jest.fn(async request => {
      methods.push(request.method);
      return { request, status: 201, headers: createHttpHeaders({ 'content-type': 'application/json' }),
        bodyAsText: JSON.stringify({ id: targetId, location: 'eastus', properties: { provisioningState: 'Creating' } }) };
    }) };
    const options = { httpClient, retryOptions: { maxRetries: 0 } };
    const begin = provider === 'Compute'
      ? () => new ComputeManagementClient(account.tokenCredential!, sub, options).virtualMachines.beginCreateOrUpdate('rg', 'box', { location: 'eastus' })
      : () => new NetworkManagementClient(account.tokenCredential!, sub, options).networkInterfaces.beginCreateOrUpdate('rg', 'box', { location: 'eastus' });
    const events: CreateWriteEvent[] = [];
    await expect(journalCreateWrite<unknown>(account, targetId, 'create', async e => {
      events.push(e); if (e.phase === 'accepted') throw new Error('writer crashed');
    }, begin)).rejects.toThrow('writer crashed');
    expect(events[1].receipt.mode).toBe('resource');
    expect(events[1].receipt.pollUrl).toContain(`https://management.azure.com${targetId}?api-version=`);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: targetId, properties: { provisioningState: 'Succeeded' } })));
    expect(await readCreateOperation(account, JSON.parse(JSON.stringify(events[1].receipt)))).toBe('Succeeded');
    expect(methods.filter(method => method !== 'GET')).toEqual(['PUT']);
  });

  it.each([
    '/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Microsoft.Compute/disks/{diskName}',
    'https://evil.invalid/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Microsoft.Compute/virtualMachines/{vmName}',
    '/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Microsoft.Compute/virtualMachines/{vmName}?sig=secret',
  ])('does not expand a Body route for another type, host or query: %s', async operationLocation => {
    const events: CreateWriteEvent[] = [];
    await expect(journalCreateWrite(account, target, 'create', async e => {
      events.push(e); if (e.phase === 'accepted') throw new Error('stop');
    }, async () => ({ toString: () => JSON.stringify({ state: { config: { metadata: { mode: 'Body' }, operationLocation } } }), pollUntilDone: async () => null }))).rejects.toThrow('stop');
    expect(events[1].receipt.pollUrl).toBeUndefined();
    expect(await readCreateOperation(account, events[1].receipt)).toBe('unreadable');
    expect(getToken).not.toHaveBeenCalled();
  });

  const poller = () => ({ toString: () => JSON.stringify({ state: { config: { operationLocation: url, mode: 'OperationLocation' }, result: { secret: 'never persist' } } }), pollUntilDone: jest.fn(async () => 'result') });
  it('captures only nonsecret metadata; each actual write has its own operation identity', async () => {
    const events: CreateWriteEvent[] = []; const order: string[] = []; const p = poller();
    const journal = async (e: CreateWriteEvent) => { events.push(e); order.push(e.phase); };
    const begin = async () => { order.push('send'); return p; };
    p.pollUntilDone.mockImplementation(async () => { order.push('poll'); return 'result'; });
    await journalCreateWrite(account, target, 'create', journal, begin);
    expect(order).toEqual(['intent', 'send', 'accepted', 'poll', 'completed']);
    expect(events[1].receipt).toEqual(receipt()); expect(JSON.stringify(events)).not.toContain('secret');
    await journalCreateWrite(account, target, 'create', journal, begin);
    expect(events[0].operationId).not.toEqual(events[3].operationId);
  });
  it('a failed intent prevents send; failed acceptance prevents polling and has no hidden retry', async () => {
    const p = poller(); const begin = jest.fn(async () => p);
    await expect(journalCreateWrite(account, target, 'create', async () => { throw new Error('DB down'); }, begin)).rejects.toThrow('DB down');
    expect(begin).not.toHaveBeenCalled();
    await expect(journalCreateWrite(account, target, 'create', async (e) => { if (e.phase === 'accepted') throw new Error('DB down'); }, begin)).rejects.toThrow('DB down');
    expect(begin).toHaveBeenCalledTimes(1); expect(p.pollUntilDone).not.toHaveBeenCalled();
  });
  it('lost initial response retains only the durable unknown intent; no replay or fabricated receipt', async () => {
    const events: CreateWriteEvent[] = []; const begin = jest.fn(async () => { throw new Error('lost response'); });
    await expect(journalCreateWrite(account, target, 'delete', async (e) => { events.push(e); }, begin)).rejects.toThrow();
    expect(events.map((e) => e.phase)).toEqual(['intent']); expect(begin).toHaveBeenCalledTimes(1);
  });
  it.each(['Compute', 'Network'])('captures the installed %s SDK poller shape, with no write replay after reconstruction', async (provider) => {
    const targetId = provider === 'Compute' ? target : target.replace('Microsoft.Compute/virtualMachines', 'Microsoft.Network/networkInterfaces');
    const pollUrl = url.replace('Microsoft.Compute', `Microsoft.${provider}`);
    const methods: string[] = [];
    const httpClient = { sendRequest: jest.fn(async (request) => {
      methods.push(request.method);
      return { request, status: 202, headers: createHttpHeaders({ 'azure-asyncoperation': pollUrl, 'retry-after': '0', 'content-type': 'application/json' }), bodyAsText: JSON.stringify({ id: targetId, location: 'eastus', properties: { provisioningState: 'Updating' } }) };
    }) };
    const options = { httpClient, retryOptions: { maxRetries: 0 } };
    const begin = provider === 'Compute'
      ? () => new ComputeManagementClient(account.tokenCredential!, sub, options).virtualMachines.beginUpdate('rg', 'box', {})
      : () => new NetworkManagementClient(account.tokenCredential!, sub, options).networkInterfaces.beginCreateOrUpdate('rg', 'box', { location: 'eastus' });
    const events: CreateWriteEvent[] = [];
    await expect(journalCreateWrite<unknown>(account, targetId, 'create', async (e) => { events.push(e); if (e.phase === 'accepted') throw new Error('process stopped'); }, begin)).rejects.toThrow('process stopped');
    expect(events).toHaveLength(2);
    expect(validCreateReceipt(account, events[1].receipt)).toBe(true);
    expect(events[1].receipt.pollUrl).toBe(pollUrl);
    fetchSpy.mockResolvedValueOnce(new Response('{"status":"Succeeded"}'));
    expect(await readCreateOperation(account, JSON.parse(JSON.stringify(events[1].receipt)))).toBe('Succeeded');
    expect(methods.filter((method) => method !== 'GET')).toEqual([provider === 'Compute' ? 'PATCH' : 'PUT']);
  });
});


describe('Location result endpoints use installed SDK HTTP status semantics', () => {
  it.each([200, 201, 204, 202, 404])('result HTTP %s is interpreted without requiring a status property', async (status) => {
    fetchSpy.mockResolvedValueOnce(new Response(status === 204 ? null : '{}', { status }));
    expect(await readCreateOperation(account, receipt({ mode: 'result' }))).toBe([200, 201, 204].includes(status) ? 'Succeeded' : status === 202 ? 'InProgress' : 'unreadable');
  });
  it('captures actual SDK Location metadata, reconstructs it and resumes the empty 200 result with GET only', async () => {
    const methods: string[] = [];
    const options = { retryOptions: { maxRetries: 0 }, httpClient: { sendRequest: async (request: PipelineRequest) => {
      methods.push(request.method);
      return { request, status: 202, headers: createHttpHeaders({ location: url, 'retry-after': '0', 'content-type': 'application/json' }), bodyAsText: '{}' };
    } } };
    const events: CreateWriteEvent[] = [];
    await expect(journalCreateWrite(account, target, 'delete', async (e) => { events.push(e); if (e.phase === 'accepted') throw new Error('interrupted'); },
      () => new ComputeManagementClient(account.tokenCredential!, sub, options).virtualMachines.beginDelete('rg', 'box'))).rejects.toThrow('interrupted');
    expect(events[1].receipt).toMatchObject({ mode: 'result', pollUrl: url });
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    expect(await readCreateOperation(account, JSON.parse(JSON.stringify(events[1].receipt)))).toBe('Succeeded');
    expect(methods.filter((method) => method !== 'GET')).toEqual(['DELETE']);
  });
});


it('declares regional recovery-read permissions without adding them to any automatic Express grant', () => {
  const capability = requiredCapability('operation-evidence');
  expect(capability).toMatchObject({ scopeLevel: 'subscription', provableBy: 'declared-only', coveredByRoleKey: null });
  const automatic = expressRoleActions([...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES]);
  expect(capability.actions).toHaveLength(3);
  for (const action of capability.actions) expect(automatic).not.toContain(action);
  expect(EXPRESS_EXCLUDED_BUNDLES['operation-evidence']).toMatch(/not added.*automatically/);
});
