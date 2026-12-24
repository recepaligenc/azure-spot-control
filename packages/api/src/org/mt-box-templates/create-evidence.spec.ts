import { AWAITED_PREFIX, awaitedDeleteUrl, CreateEvidenceFactory } from './create-evidence';
import type { IntendedResource, KeptDiskHoldDoc } from './box-template.types';
import type { OrgContext } from '../org.service';

/**
 * What the app can honestly READ as evidence of a create (design §3.2 R5-02/R6-02/R7-02). The only operation url it can read is
 * one its own awaited compensation delete wrote; every other reads `unreadable` (so an attempt stays unresolved — the safe
 * direction). A resource is read BY IDENTITY: a missing id, a failing credential or an unreachable Azure is `unreadable`, never `absent`.
 */
const ctx = { orgId: 'o1', userId: 'u1' } as OrgContext;
const ACCT = { _id: 'a1', subscriptionId: 'sub1' };
const res = (key: IntendedResource['key'], id: string | null = `/subscriptions/sub1/resourceGroups/rg/providers/P/T/${key}`): IntendedResource => ({ key, name: `n-${key}`, id, at: 't' });

function make(over: { account?: unknown; azure?: Record<string, jest.Mock> } = {}) {
  const accounts = { get: jest.fn(async () => ('account' in over ? over.account : ACCT)) };
  const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: 'sub1', tenantId: 'tenant' })) };
  const azure = {
    readVm: jest.fn(async (): Promise<unknown> => null), readNic: jest.fn(async (): Promise<unknown> => null), readResource: jest.fn(async (): Promise<unknown> => null),
    ...over.azure,
  };
  return { f: new CreateEvidenceFactory(accounts as never, creds as never, azure as never), accounts, creds, azure };
}

describe('CreateEvidenceFactory — operations', () => {
  it('an operation url written by our own awaited compensation delete reads Succeeded; any other url is unreadable', async () => {
    const { f } = make();
    const ev = f.forAccount(ctx, 'a1');
    expect(awaitedDeleteUrl('nic', 'devbox-nic').startsWith(AWAITED_PREFIX)).toBe(true);
    expect(await ev.readOperation(awaitedDeleteUrl('nic', 'devbox-nic'))).toBe('Succeeded');
    expect(await ev.readOperation('https://management.azure.com/subscriptions/x/providers/Microsoft.Compute/locations/westeurope/operations/abc')).toBe('unreadable');
    expect(await ev.readOperation('')).toBe('unreadable');
  });
});

describe('CreateEvidenceFactory — a resource is read by identity', () => {
  it.each([
    ['vm', 'readVm'], ['nic', 'readNic'],
  ] as const)('%s → %s: present when Azure returns it, absent when Azure answers "no such resource"', async (key, fn) => {
    const { f, azure } = make();
    const ev = f.forAccount(ctx, 'a1');
    expect(await ev.readResource(res(key))).toBe('absent');
    azure[fn].mockResolvedValue({ id: 'x' });
    expect(await ev.readResource(res(key))).toBe('present');
  });

  it.each([
    ['public-ip', 'public-ip'], ['nsg', 'nsg'], ['os-disk', 'disk'], ['data-disk', 'disk'],
  ] as const)('%s is read as a %s', async (key, kind) => {
    const { f, azure } = make();
    azure.readResource.mockResolvedValue({ id: 'x' });
    expect(await f.forAccount(ctx, 'a1').readResource(res(key))).toBe('present');
    expect(azure.readResource).toHaveBeenCalledWith(expect.anything(), kind, expect.stringContaining(`/${key}`));
  });

  it('a resource with no deterministic id (a generated data-disk name) is UNREADABLE — never "absent"', async () => {
    const { f, azure } = make();
    expect(await f.forAccount(ctx, 'a1').readResource(res('data-disk', null))).toBe('unreadable');
    expect(azure.readResource).not.toHaveBeenCalled();
  });

  it('an Azure read that fails, or an account that is gone, is unreadable — absence is only ever Azure\'s own "no such resource"', async () => {
    const down = make({ azure: { readVm: jest.fn(async () => { throw new Error('503'); }) } });
    expect(await down.f.forAccount(ctx, 'a1').readResource(res('vm'))).toBe('unreadable');
    const gone = make({ account: null });
    expect(await gone.f.forAccount(ctx, 'a1').readResource(res('vm'))).toBe('unreadable');
  });

  it('resolves the credential ONLY when a read needs one (an attempt with nothing intended never touches it)', async () => {
    const { f, accounts } = make();
    const ev = f.forAccount(ctx, 'a1');
    await ev.readOperation(awaitedDeleteUrl('vm', 'x'));
    expect(accounts.get).not.toHaveBeenCalled();
    await ev.readResource(res('vm'));
    await ev.readResource(res('nic'));
    expect(accounts.get).toHaveBeenCalledTimes(1); // and once per evidence object
  });
});

describe('CreateEvidenceFactory — the sweeper\'s probe', () => {
  const hold = (over: Partial<KeptDiskHoldDoc> = {}) => ({
    diskIdLower: '/subscriptions/sub1/resourcegroups/rg/providers/microsoft.compute/disks/d1', instanceId: 'uid-1', accountId: 'a1',
    targetVm: '/subscriptions/sub1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', ...over,
  }) as KeptDiskHoldDoc;

  it('readVm: absent / present with and without the disk in its list (ids compare case-insensitively) / unreadable', async () => {
    const { f, azure } = make();
    const probe = f.probeFor(ctx);
    expect(await probe.readVm(hold())).toEqual({ state: 'absent' });
    azure.readVm.mockResolvedValue({ provisioningState: 'Succeeded', dataDisks: [] });
    expect(await probe.readVm(hold())).toEqual({ state: 'present', provisioning: 'Succeeded', hasDisk: false });
    azure.readVm.mockResolvedValue({ provisioningState: 'Updating', dataDisks: [{ id: '/subscriptions/sub1/resourceGroups/RG/providers/Microsoft.Compute/disks/D1' }] });
    expect(await probe.readVm(hold())).toEqual({ state: 'present', provisioning: 'Updating', hasDisk: true });
    azure.readVm.mockRejectedValue(new Error('503'));
    expect(await probe.readVm(hold())).toEqual({ state: 'unreadable' });
    expect(await probe.readVm(hold({ targetVm: null }))).toEqual({ state: 'unreadable' }); // no target recorded: nothing to read
  });

  it('readDisk is identity-bound: a DIFFERENT instance at the address means the held disk is gone', async () => {
    const { f, azure } = make();
    const probe = f.probeFor(ctx);
    expect(await probe.readDisk(hold())).toEqual({ state: 'gone' }); // 404
    azure.readResource.mockResolvedValue({ instanceId: 'uid-OTHER', provisioningState: 'Succeeded', attachedTo: null });
    expect(await probe.readDisk(hold())).toEqual({ state: 'gone' });
    azure.readResource.mockResolvedValue({ instanceId: 'uid-1', provisioningState: 'Deleting', attachedTo: null });
    expect(await probe.readDisk(hold())).toEqual({ state: 'present', deleting: true, provisioningState: 'Deleting', attachedTo: null });
    azure.readResource.mockResolvedValue({ instanceId: 'uid-1', provisioningState: 'Succeeded', attachedTo: '/x/vm' });
    expect(await probe.readDisk(hold())).toEqual({ state: 'present', deleting: false, provisioningState: 'Succeeded', attachedTo: '/x/vm' });
    azure.readResource.mockRejectedValue(new Error('503'));
    expect(await probe.readDisk(hold())).toEqual({ state: 'unreadable' });
  });
});


describe('CreateEvidenceFactory — receipt belongs to this exact attempt/resource', () => {
  const binding = { orgId: 'o1', accountId: 'a1', attemptId: 'attempt1', requestId: 'request1', payloadHash: 'hash1' };
  const resource = res('vm', '/subscriptions/sub1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box');
  const op = { key: 'vm' as const, purpose: 'create' as const, operationId: 'op1', url: 'arm-operation:op1', acceptedAt: 'now', binding, resourceId: resource.id!,
    receipt: { targetId: resource.id!, subscriptionId: 'sub1', tenantId: 'tenant', terminal: 'Succeeded' as const } };
  const progress = { binding, intended: [resource] };
  it('accepts only the same org/account/request/hash/resource binding; no token or network for a foreign operation', async () => {
    const { f, accounts } = make();
    const evidence = f.forAccount(ctx, 'a1');
    expect(await evidence.readOperation(op.url, op, resource, progress)).toBe('Succeeded');
    accounts.get.mockClear();
    for (const key of ['orgId', 'accountId', 'attemptId', 'requestId', 'payloadHash']) {
      expect(await evidence.readOperation(op.url, { ...op, binding: { ...binding, [key]: 'other' } }, resource, progress)).toBe('unreadable');
    }
    expect(await evidence.readOperation(op.url, { ...op, resourceId: resource.id! + '-other' }, resource, progress)).toBe('unreadable');
    expect(await evidence.readOperation('unconfirmed:op1', op, resource, progress)).toBe('unreadable');
    expect(await evidence.readOperation(op.url, { ...op, receipt: { ...op.receipt, targetId: resource.id! + '-other' } }, resource, progress)).toBe('unreadable');
    expect(accounts.get).not.toHaveBeenCalled();
  });
  it('legacy awaited delete markers cannot prove a differently named resource or create operation', async () => {
    const { f } = make(); const evidence = f.forAccount(ctx, 'a1');
    const url = awaitedDeleteUrl('vm', 'different');
    expect(await evidence.readOperation(url, { key: 'vm', purpose: 'delete', url, acceptedAt: 't' }, resource)).toBe('unreadable');
    expect(await evidence.readOperation(awaitedDeleteUrl('vm', resource.name), { key: 'vm', purpose: 'create', url, acceptedAt: 't' }, resource)).toBe('unreadable');
  });
});
