import { AzureComputeService } from './azure-compute.service';
import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { AzureOperationError } from './azure-error';

/**
 * EVERY AZURE STEP OF A BOX CREATE FAILS AS A TYPED, CATEGORISED ERROR (test-box readiness F3, 2026-10-07).
 *
 * The invariant, and its boundary: each method the create-box provisioner calls — vmExists, ensureVnetSubnet,
 * createNsgWithSshRule, createNic, attachPublicIp, createSpotVm, attachDisk — turns an Azure refusal into an
 * `AzureOperationError` carrying the category, so the create route can tell the operator WHICH step failed and WHY.
 * They used to throw a plain Error, which the global filter renders as "Internal server error". Since review W23-02
 * the box actions the money switch gates, plus detach and snapshot delete, are typed too. The remaining wrap sites
 * (describe, list, max price, run-command, NSG rule, low-level deletes) are still plain errors — follow-up
 * BOX-DIAG-02, not silently assumed fixed.
 *
 * The refusals are the documented Azure Resource Manager error shapes, sanitized: the 409 a subscription returns when
 * a resource provider is not registered, and the 403 for a missing role. A client that refuses EVERY call stands in
 * for the SDK, so the test does not depend on which call inside a method fails first.
 */
const unregistered = () => Object.assign(
  new Error("The subscription is not registered to use namespace 'Microsoft.Network'. See https://aka.ms/rps-not-found for how to register subscriptions."),
  { statusCode: 409, code: 'MissingSubscriptionRegistration' },
);
const missingRole = () => Object.assign(
  new Error("The client 'app' with object id 'oid' does not have authorization to perform action 'Microsoft.Network/networkInterfaces/write' over scope '/subscriptions/s/resourceGroups/rg'."),
  { statusCode: 403, code: 'AuthorizationFailed' },
);

/** Any `client.<group>.<method>(…)` rejects with `raw()`. */
function refusingClient(raw: () => Error): unknown {
  const refuse = async () => { throw raw(); };
  return new Proxy({}, { get: () => new Proxy(refuse, { get: () => refuse }) });
}

const NONCE = 'n0123456789abcdef01234567'; // a well-formed connection code: a malformed one is refused before any Azure call
const account = { id: 'a1', subscriptionId: 's1', source: 'sp' } as never;
const tags = { managedBy: 'spot-gatekeeper' };
const vmParams = {
  rg: 'rg', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5',
  image: { publisher: 'Canonical', offer: 'ubuntu', sku: '22_04-lts', version: 'latest' },
  nicId: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/devbox-nic',
  adminUsername: 'azureuser', sshPublicKey: 'ssh-ed25519 AAAA', maxPrice: -1, tags,
};

function services(raw: () => Error) {
  const compute = new AzureComputeService();
  const network = new AzureNetworkService();
  const disks = new AzureDiskService();
  for (const svc of [compute, network, disks]) jest.spyOn(svc as never, 'clientFor').mockReturnValue(refusingClient(raw) as never);
  return { compute, network, disks };
}

const steps: Array<[string, (s: ReturnType<typeof services>) => Promise<unknown>]> = [
  ['check VM existence', (s) => s.compute.vmExists(account, 'rg', 'devbox')],
  ['ensure vnet/subnet', (s) => s.network.ensureVnetSubnet(account, 'rg', 'eastus', NONCE)],
  ['create NSG', (s) => s.network.createNsgWithSshRule(account, 'rg', 'devbox-nsg', 'eastus', '203.0.113.7/32', tags)],
  ['create NIC', (s) => s.network.createNic(account, 'rg', 'devbox-nic', 'eastus', '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default', tags, { orgNonce: NONCE })],
  ['attach public ip', (s) => s.network.attachPublicIp(account, 'rg', 'devbox-nic', 'eastus', 'devbox-ip', NONCE, tags)],
  ['create VM', (s) => s.compute.createSpotVm(account, vmParams)],
  ['attach disk', (s) => s.disks.attachDisk(account, 'rg', 'devbox', 32, 'Premium_LRS', NONCE, tags)],
  // box actions, typed since review W23-02 (each used to reach the operator as "Internal server error")
  ['grow disk', (s) => s.disks.growDisk(account, 'rg', 'devbox-data', 128)],
  ['detach disk', (s) => s.disks.detachDisk(account, 'rg', 'devbox', '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d', true, NONCE)],
  ['create snapshot', (s) => s.disks.createSnapshot(account, 'rg', 'devbox', 'os', 'snap1', NONCE)],
  ['restore snapshot', (s) => s.disks.restoreSnapshot(account, 'rg', 'eastus', '/x/snap1', 'restored', NONCE)],
  ['create disk from snapshot', (s) => s.disks.createDiskFromSnapshot(account, 'rg', 'clone-os', '/x/snap1', 'eastus', NONCE)],
  ['delete snapshot', (s) => s.disks.deleteSnapshot(account, 'rg', 'snap1', NONCE)],
  ['resize', (s) => s.compute.resize(account, 'rg', 'devbox', 'Standard_F16s_v2')],
  ['provision Bastion', (s) => s.network.provisionBastionHost(account, { vnetId: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/v/subnets/default', bastionName: 'bas', subnetPrefix: '10.0.1.0/26', region: 'eastus' }, NONCE)],
];

// createSpotVm sits behind the money gate (R5); these run against a refusing fake, never Azure.
const PREV = process.env.ALLOW_LIVE_VM_CREATE;
beforeAll(() => { process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
afterAll(() => {
  if (PREV === undefined) delete process.env.ALLOW_LIVE_VM_CREATE;
  else process.env.ALLOW_LIVE_VM_CREATE = PREV;
});

describe('create-path and box-action Azure steps fail as typed, categorised errors', () => {
  it.each(steps)('%s: an unregistered resource provider → provider_not_registered, naming the service', async (step, run) => {
    const err = await run(services(unregistered)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AzureOperationError);
    expect(err).toMatchObject({ step, category: 'provider_not_registered' });
    expect((err as Error).message).toMatch(new RegExp(`^${step.replace('/', '\\/')} failed: .*Microsoft\\.Network`));
    expect((err as Error).message).not.toContain('aka.ms');
  });

  it.each(steps)('%s: a missing role → forbidden, never "retry shortly"', async (_step, run) => {
    const err = await run(services(missingRole)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AzureOperationError);
    expect((err as AzureOperationError).category).toBe('forbidden');
    expect((err as Error).message).not.toContain("'app'");
  });
});
