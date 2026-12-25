/**
 * W1 parity tests (design/CAPABILITY-MANAGEMENT-DESIGN.md §11, §8). The capability-intent contracts and the
 * canonical Azure permission model are ONE source of truth — these tests fail loudly if they drift, and pin the
 * create/network action set to the real provisioner saga (codex round-1 F8).
 */
import {
  TOGGLEABLE_CAPABILITIES,
  isToggleableCapability,
  AZURE_REQUIRED_CAPABILITIES,
  requiredCapability,
  type AzureCapabilityBundleKey,
} from '@idlezero/contracts';

describe('capability model parity', () => {
  const modelKeys = new Set<AzureCapabilityBundleKey>(AZURE_REQUIRED_CAPABILITIES.map((b) => b.key));

  it('every toggleable capability is a real bundle key in the canonical permission model', () => {
    for (const key of TOGGLEABLE_CAPABILITIES) {
      expect(modelKeys.has(key)).toBe(true);
    }
  });

  it('the floor (observe) and install-time (events) bundles are NOT toggleable', () => {
    expect(isToggleableCapability('observe')).toBe(false);
    expect(isToggleableCapability('events')).toBe(false);
    // network is detected WITH create (one user-facing capability) — not a separate toggle
    expect(isToggleableCapability('network')).toBe(false);
  });

  it('isToggleableCapability narrows exactly the declared set', () => {
    expect([...TOGGLEABLE_CAPABILITIES].every((k) => isToggleableCapability(k))).toBe(true);
    expect(isToggleableCapability('nonsense')).toBe(false);
  });

  // §8 / round-1 F8: the network bundle must cover every network action the live create saga performs
  // (mt-vm-provisioner.liveFlow + compensate), INCLUDING the reverse-order compensation deletes — a create that
  // cannot compensate its own partial failure must be treated as NOT granted.
  it('the network bundle covers the full create saga action set incl. compensation deletes', () => {
    const net = new Set(requiredCapability('network').actions);
    const sagaNetworkActions = [
      // ensureVnetSubnet
      'Microsoft.Network/virtualNetworks/read',
      'Microsoft.Network/virtualNetworks/write',
      'Microsoft.Network/virtualNetworks/subnets/read',
      'Microsoft.Network/virtualNetworks/subnets/write',
      'Microsoft.Network/virtualNetworks/subnets/join/action',
      // createNic (+ join to subnet/nsg)
      'Microsoft.Network/networkInterfaces/write',
      'Microsoft.Network/networkInterfaces/join/action',
      // createNsgWithSshRule (+ join, since the NIC references the NSG)
      'Microsoft.Network/networkSecurityGroups/write',
      'Microsoft.Network/networkSecurityGroups/join/action',
      // attachPublicIp
      'Microsoft.Network/publicIPAddresses/write',
      'Microsoft.Network/publicIPAddresses/join/action',
      // compensation deletes (compensate())
      'Microsoft.Network/networkInterfaces/delete',
      'Microsoft.Network/publicIPAddresses/delete',
      'Microsoft.Network/networkSecurityGroups/delete',
    ];
    for (const action of sagaNetworkActions) {
      expect(net.has(action)).toBe(true);
    }
  });

  it('the create bundle covers compute + data-disk write AND delete (compensation)', () => {
    const create = new Set(requiredCapability('create').actions);
    for (const action of [
      'Microsoft.Compute/virtualMachines/write',
      'Microsoft.Compute/virtualMachines/delete',
      'Microsoft.Compute/disks/write',
      'Microsoft.Compute/disks/delete',
    ]) {
      expect(create.has(action)).toBe(true);
    }
  });
});
