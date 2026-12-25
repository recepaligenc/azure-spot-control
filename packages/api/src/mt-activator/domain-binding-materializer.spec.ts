import { AzureDomainBindingMaterializer } from './domain-binding-materializer';
const nicGet = jest.fn();
jest.mock('@azure/arm-network', () => ({ NetworkManagementClient: jest.fn().mockImplementation(() => ({ networkInterfaces: { get: nicGet } })) }));
jest.mock('../azure/azure-credential', () => ({ credentialFor: jest.fn(() => ({})) }));
const sub = '11111111-1111-1111-1111-111111111111';
const root = `/subscriptions/${sub}/resourceGroups/rg/providers/`;
const vmId = root + 'Microsoft.Compute/virtualMachines/box', nicId = root + 'Microsoft.Network/networkInterfaces/nic';
const ctx = { orgId: 'o1', userId: 'u1', role: 'org-admin', subtreeIds: ['o1'] } as const;
const event = { type: 'domain.box-mapped.v1', orgId: 'o1', accountId: 'a1', boxAzureId: vmId } as never;
describe('M6 cloud binding material authority', () => {
  let account: Record<string, unknown>, key: Record<string, unknown>, vm: Record<string, unknown>, mirror: Record<string, unknown>;
  let accounts: { get: jest.Mock }, creds: { toAccountRef: jest.Mock }, azure: { readVm: jest.Mock }, service: AzureDomainBindingMaterializer;
  beforeEach(() => {
    account = { spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa', wifConfig: { vnetCidrs: ['10.4.0.0/16'], upstreamPorts: [443], domainUpstream: { scheme: 'https', port: 443 } } };
    key = { _id: 'key1', kid: 'key1', orgId: 'o1', accountId: 'a1', enabled: true, secret: 'fixture-secret', revocationEpoch: 0 };
    mirror = { accountId: 'a1', vmId: 'instance1' };
    vm = { id: vmId, vmId: 'instance1', tags: { managedBy: 'spot-gatekeeper', spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa' }, nics: [{ id: nicId }] };
    accounts = { get: jest.fn(async () => account) }; creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: sub, scopeRg: 'rg' })) };
    azure = { readVm: jest.fn(async () => vm) };
    const mongo = { registryCollection: jest.fn(() => ({ findOne: jest.fn(async () => key) })) };
    const vms = { getByAzureIdAnyCase: jest.fn(async () => mirror) };
    service = new AzureDomainBindingMaterializer(accounts as never, creds as never, azure as never, mongo as never, vms as never);
    nicGet.mockReset().mockResolvedValue({ id: nicId, virtualMachine: { id: vmId }, ipConfigurations: [{ privateIPAddress: '10.4.2.3' }] });
  });
  it('uses independently scoped policy, existing key and cloud VM/NIC identity', async () => {
    expect(await service.read(ctx as never, event)).toEqual({ signatureKid: 'key1', upstream: { scheme: 'https', addr: '10.4.2.3', port: 443 } });
    expect(nicGet).toHaveBeenCalledWith('rg', 'nic', expect.objectContaining({ abortSignal: expect.anything() }));
  });
  it.each(['account', 'policy', 'key', 'malformedKey', 'scope', 'mirror', 'cloudIdentity', 'owner', 'ownerAlias', 'nicOwner', 'publicIp', 'metadataIp', 'outsideCidr', 'foreignNic'])('fails closed for %s without inventing prerequisites', async mode => {
    if (mode === 'account') accounts.get.mockResolvedValue(null);
    if (mode === 'policy') account.wifConfig = {};
    if (mode === 'key') key.kid = '';
    if (mode === 'malformedKey') key.secret = undefined;
    if (mode === 'scope') creds.toAccountRef.mockResolvedValue({ subscriptionId: sub, scopeRg: 'foreign' });
    if (mode === 'mirror') mirror.vmId = undefined;
    if (mode === 'cloudIdentity') vm.vmId = 'recreated';
    if (mode === 'ownerAlias') vm.tags = { managedBy: 'spot-gatekeeper', spotOrg: 'naaaaaaaaaaaaaaaaaaaaaaaa', SpotOrg: 'nbbbbbbbbbbbbbbbbbbbbbbbb' };
    if (mode === 'owner') vm.tags = { managedBy: 'spot-gatekeeper', spotOrg: 'nbbbbbbbbbbbbbbbbbbbbbbbb' };
    if (mode === 'nicOwner') nicGet.mockResolvedValue({ virtualMachine: { id: vmId + '-other' }, ipConfigurations: [{ privateIPAddress: '10.4.2.3' }] });
    if (['publicIp', 'metadataIp', 'outsideCidr'].includes(mode)) nicGet.mockResolvedValue({ virtualMachine: { id: vmId }, ipConfigurations: [{ privateIPAddress: mode === 'publicIp' ? '8.8.8.8' : mode === 'metadataIp' ? '169.254.169.254' : '10.5.0.1' }] });
    if (mode === 'foreignNic') vm.nics = [{ id: nicId.replace('/resourceGroups/rg/', '/resourceGroups/foreign/') }];
    await expect(service.read(ctx as never, event)).rejects.toThrow();
    if (['account', 'policy', 'key', 'malformedKey', 'scope', 'mirror'].includes(mode)) expect(azure.readVm).not.toHaveBeenCalled();
  });
  it('quarantines authorization denial but leaves transport outages retryable', async () => {
    azure.readVm.mockRejectedValue({ statusCode: 403 });
    await expect(service.read(ctx as never, event)).rejects.toMatchObject({ code: 'cloud-read-denied' });
    azure.readVm.mockRejectedValue(new Error('unavailable'));
    await expect(service.read(ctx as never, event)).rejects.toThrow('unavailable');
  });
});
