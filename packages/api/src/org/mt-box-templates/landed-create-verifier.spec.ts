import { AzureLandedCreateVerifier } from './landed-create-verifier';
const sub = '11111111-1111-1111-1111-111111111111', base = `/subscriptions/${sub}/resourceGroups/rg/providers/`;
const vmId = base + 'Microsoft.Compute/virtualMachines/box', osId = base + 'Microsoft.Compute/disks/os', nicId = base + 'Microsoft.Network/networkInterfaces/nic', dataId = base + 'Microsoft.Compute/disks/data';
const ctx = { orgId: 'o1', userId: 'u1', role: 'org-admin', subtreeIds: ['o1'] } as never;
describe('fresh landed completion verification', () => {
  let row: Record<string, unknown>, vm: Record<string, unknown>, nic: Record<string, unknown>, os: Record<string, unknown>, data: Record<string, unknown>;
  let reads: { readVm: jest.Mock; readNic: jest.Mock; readResource: jest.Mock }, operation: jest.Mock, service: AzureLandedCreateVerifier;
  beforeEach(() => {
    const tags = { managedBy: 'spot-gatekeeper', spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa', spotCreateId: 'original' };
    row = { _id: 'original', azureId: vmId, accountId: 'a1', createRequestId: 'req', payloadHash: 'hash', createdVmId: 'vm-original', createdOsDiskId: 'os-original',
      createProgress: { requested: { publicIp: false, dataDisk: { kind: 'kept', diskId: dataId, instanceId: 'data-original' } }, intended: [
        { key: 'vm', id: vmId }, { key: 'nic', id: nicId }, { key: 'os-disk', id: osId }, { key: 'data-disk', id: dataId }], operations: [], verified: [] } };
    vm = { id: vmId, vmId: 'vm-original', provisioningState: 'Succeeded', tags, osDisk: { id: osId }, dataDisks: [{ id: dataId }], nics: [{ id: nicId }] };
    nic = { id: nicId, tags, provisioningState: 'Succeeded', instanceId: null, ipConfigs: [], nsgId: null };
    os = { id: osId, tags: {}, provisioningState: 'Succeeded', instanceId: 'os-original', attachedTo: vmId };
    data = { id: dataId, tags: {}, provisioningState: 'Succeeded', instanceId: 'data-original', attachedTo: vmId };
    reads = { readVm: jest.fn(async () => vm), readNic: jest.fn(async () => nic), readResource: jest.fn(async (_r, _k, id) => id === osId ? os : data) };
    operation = jest.fn(async () => 'Succeeded');
    service = new AzureLandedCreateVerifier({ get: jest.fn(async () => ({ spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa' })) } as never,
      { toAccountRef: jest.fn(async () => ({ subscriptionId: sub, scopeRg: 'rg' })) } as never, reads as never, { forAccount: jest.fn(() => ({ readOperation: operation })) } as never);
  });
  it('proves the original VM and exact attached OS/kept disk instances without demanding tags on an OS disk', async () => {
    expect((await service.verify(ctx, row)).map(r => r.key)).toEqual(['vm', 'nic', 'os-disk', 'data-disk']);
    expect(reads.readVm).toHaveBeenCalledTimes(1);
  });
  it.each(['vm-replaced', 'os-replaced', 'data-replaced', 'detached', 'wrong-nic', 'owner-alias', 'missing-identity', 'foreign-scope', 'unknown-operation', 'binding'])('refuses %s and never turns ambiguity into completion', async mode => {
    if (mode === 'vm-replaced') vm.vmId = 'replacement';
    if (mode === 'os-replaced') os.instanceId = 'replacement';
    if (mode === 'data-replaced') data.instanceId = 'replacement';
    if (mode === 'detached') data.attachedTo = vmId + '-other';
    if (mode === 'wrong-nic') vm.nics = [{ id: nicId + '-other' }];
    if (mode === 'owner-alias') vm.tags = { ...(vm.tags as object), SpotOrg: 'nbbbbbbbbbbbbbbbbbbbbbbbb' };
    if (mode === 'missing-identity') delete row.createdVmId;
    if (mode === 'foreign-scope') row.azureId = vmId.replace('/resourceGroups/rg/', '/resourceGroups/foreign/');
    const progress = row.createProgress as { operations: unknown[]; binding?: object };
    if (mode === 'unknown-operation') { progress.operations = [{ key: 'vm', url: 'arm-operation:unknown' }]; operation.mockResolvedValue('unreadable'); }
    if (mode === 'binding') progress.binding = { orgId: 'foreign' };
    await expect(service.verify(ctx, row)).rejects.toThrow('Fresh Azure identity');
  });
});
