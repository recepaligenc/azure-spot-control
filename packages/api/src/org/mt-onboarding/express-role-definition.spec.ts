import {
  EXPRESS_MACHINE_ACTIONS, EXPRESS_SUBSCRIPTION_ACTIONS, EXPRESS_V1_COST_ACTIONS, EXPRESS_V1_MACHINE_ACTIONS,
  ExpressScopeRefused, expressCostRoleDefinition, expressCostRoleDefinitionV1, expressRoleDefinition,
  expressRoleDefinitionV1, grantScope, isResourceGroupScope, isSubscriptionWide, retainedBeyondCurrent,
} from './express-role-definition';
import { assignmentIdFor } from './express-grant-writer';
import { AZURE_REQUIRED_CAPABILITIES, requiredCapability } from '../../../../contracts/src/azure-permission-model';
import {
  EXPRESS_BUNDLE_LINES, EXPRESS_EXCLUDED_BUNDLES, EXPRESS_MACHINE_BUNDLES, EXPRESS_SUBSCRIPTION_BUNDLES,
} from '../../../../contracts/src/express-manifest';

/**
 * GRANT-1 (approved 2026-10-08). The roles are COMPUTED from the express permission manifest; these tests pin the
 * result exactly, so any widening is a visible, argued diff. A least-privilege claim is worth what it excludes.
 */
const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const RG = grantScope(SUB, 'rg-prod');

describe('the machine role (manifest v2) — exactly the approved set', () => {
  it('is EXACTLY the approved set — an addition must fail this test, whatever its prefix', () => {
    expect([...EXPRESS_MACHINE_ACTIONS].sort()).toEqual([
      'Microsoft.Authorization/denyAssignments/read',
      'Microsoft.Authorization/locks/read',
      'Microsoft.Compute/disks/delete',
      'Microsoft.Compute/disks/read',
      'Microsoft.Compute/disks/write',
      'Microsoft.Compute/snapshots/delete',
      'Microsoft.Compute/snapshots/read',
      'Microsoft.Compute/snapshots/write',
      'Microsoft.Compute/virtualMachines/deallocate/action',
      'Microsoft.Compute/virtualMachines/delete',
      'Microsoft.Compute/virtualMachines/instanceView/read',
      'Microsoft.Compute/virtualMachines/read',
      'Microsoft.Compute/virtualMachines/redeploy/action',
      'Microsoft.Compute/virtualMachines/reimage/action',
      'Microsoft.Compute/virtualMachines/start/action',
      'Microsoft.Compute/virtualMachines/write',
      'Microsoft.Network/bastionHosts/read',
      'Microsoft.Network/bastionHosts/write',
      'Microsoft.Network/networkInterfaces/delete',
      'Microsoft.Network/networkInterfaces/join/action',
      'Microsoft.Network/networkInterfaces/read',
      'Microsoft.Network/networkInterfaces/write',
      'Microsoft.Network/networkSecurityGroups/delete',
      'Microsoft.Network/networkSecurityGroups/join/action',
      'Microsoft.Network/networkSecurityGroups/read',
      'Microsoft.Network/networkSecurityGroups/securityRules/read',
      'Microsoft.Network/networkSecurityGroups/securityRules/write',
      'Microsoft.Network/networkSecurityGroups/write',
      'Microsoft.Network/publicIPAddresses/delete',
      'Microsoft.Network/publicIPAddresses/join/action',
      'Microsoft.Network/publicIPAddresses/read',
      'Microsoft.Network/publicIPAddresses/write',
      'Microsoft.Network/virtualNetworks/read',
      'Microsoft.Network/virtualNetworks/subnets/join/action',
      'Microsoft.Network/virtualNetworks/subnets/read',
      'Microsoft.Network/virtualNetworks/subnets/write',
      'Microsoft.Network/virtualNetworks/write',
      'Microsoft.Resources/subscriptions/resourceGroups/read',
      'Microsoft.Resources/tags/write',
    ].sort());
  });

  it('is the union of the manifest bundles and nothing else — the role cannot drift from the model', () => {
    const union = new Set(EXPRESS_MACHINE_BUNDLES.flatMap((b) => [...requiredCapability(b).actions]));
    expect(new Set(EXPRESS_MACHINE_ACTIONS)).toEqual(union);
  });

  it('contains no wildcard at any level', () => {
    for (const a of EXPRESS_MACHINE_ACTIONS) expect(a).not.toContain('*');
  });

  it('holds under Microsoft.Authorization only the two narrow safety reads — never a write, never the wildcard (D2=SELF)', () => {
    expect(EXPRESS_MACHINE_ACTIONS.filter((a) => a.startsWith('Microsoft.Authorization/')).sort())
      .toEqual(['Microsoft.Authorization/denyAssignments/read', 'Microsoft.Authorization/locks/read']);
  });

  it('names the guest-execution actions it must NOT contain (RUNCOMMAND=HAYIR), so they cannot arrive quietly', () => {
    for (const forbidden of [
      'Microsoft.Compute/virtualMachines/extensions/write',
      'Microsoft.Compute/virtualMachines/runCommand/action',
      'Microsoft.Compute/virtualMachines/runCommands/write',
    ]) expect(EXPRESS_MACHINE_ACTIONS).not.toContain(forbidden);
  });

  it('takes every bundle from the resource-group level of the model', () => {
    for (const b of EXPRESS_MACHINE_BUNDLES) expect(requiredCapability(b).scopeLevel).toBe('rg');
  });
});

describe('the subscription role — read-only except the one scoring action the owner accepted (SCORE=INCLUDE)', () => {
  it('is EXACTLY the approved set', () => {
    expect([...EXPRESS_SUBSCRIPTION_ACTIONS].sort()).toEqual([
      'Microsoft.Compute/locations/placementScores/generate/action',
      'Microsoft.Compute/locations/usages/read',
      'Microsoft.Compute/skus/read',
      'Microsoft.CostManagement/query/read',
      'Microsoft.Insights/eventtypes/values/read',
      'Microsoft.Resources/subscriptions/locations/read',
      'Microsoft.Resources/subscriptions/providers/read',
    ].sort());
  });

  it('every action reads, except exactly the placement score', () => {
    const nonRead = EXPRESS_SUBSCRIPTION_ACTIONS.filter((a) => !a.endsWith('/read'));
    expect(nonRead).toEqual(['Microsoft.Compute/locations/placementScores/generate/action']);
  });

  it('can touch no machine at all, holds nothing under Microsoft.Authorization, and no wildcard', () => {
    for (const a of EXPRESS_SUBSCRIPTION_ACTIONS) {
      expect(a).not.toContain('virtualMachines');
      expect(a.startsWith('Microsoft.Authorization/')).toBe(false);
      expect(a).not.toContain('*');
    }
  });

  it('takes every bundle from the subscription level of the model, and never the quota WRITE', () => {
    for (const b of EXPRESS_SUBSCRIPTION_BUNDLES) expect(requiredCapability(b).scopeLevel).toBe('subscription');
    expect(EXPRESS_SUBSCRIPTION_ACTIONS).not.toContain('Microsoft.Quota/quotas/write');
  });

  it('uses the canonical billed-cost capability (query/read, never query/action)', () => {
    expect(EXPRESS_SUBSCRIPTION_ACTIONS).toContain(requiredCapability('cost-billed').actions[0]);
    expect(EXPRESS_SUBSCRIPTION_ACTIONS).not.toContain('Microsoft.CostManagement/query/action');
  });
});

describe('the two grants stay apart — the whole point of RG+SUB', () => {
  it('shares no action between them', () => {
    for (const a of EXPRESS_SUBSCRIPTION_ACTIONS) expect(EXPRESS_MACHINE_ACTIONS).not.toContain(a);
  });
  it('keeps every machine-changing action inside the resource-group grant', () => {
    const changing = EXPRESS_MACHINE_ACTIONS.filter((a) => !a.endsWith('/read'));
    expect(changing.length).toBeGreaterThan(0);
    for (const c of changing) expect(EXPRESS_SUBSCRIPTION_ACTIONS).not.toContain(c);
  });
});

describe('the manifest decides; excluded bundles are named', () => {
  it('grants none of the excluded bundles', () => {
    const granted = new Set<string>([...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES]);
    for (const key of Object.keys(EXPRESS_EXCLUDED_BUNDLES)) expect(granted.has(key)).toBe(false);
    expect(Object.keys(EXPRESS_EXCLUDED_BUNDLES).sort()).toEqual(['boot-diagnostics', 'events', 'introspect', 'operation-evidence', 'quota-request', 'run-command']);
  });
  it('accounts for every model bundle: granted or excluded with a reason', () => {
    const decided = new Set<string>([...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES, ...Object.keys(EXPRESS_EXCLUDED_BUNDLES)]);
    for (const b of AZURE_REQUIRED_CAPABILITIES) expect(decided.has(b.key)).toBe(true);
  });
  it('the preview lines match the granted bundles in BOTH directions (W5 parity)', () => {
    const granted = [...EXPRESS_MACHINE_BUNDLES, ...EXPRESS_SUBSCRIPTION_BUNDLES].sort();
    expect(Object.keys(EXPRESS_BUNDLE_LINES).sort()).toEqual(granted);
    for (const line of Object.values(EXPRESS_BUNDLE_LINES)) expect(line.trim().length).toBeGreaterThan(10);
  });
});

describe('the scope it is assigned at (owner answer SCOPE=RG)', () => {
  it('is the resource group the customer picked', () => {
    expect(RG).toBe(`/subscriptions/${SUB}/resourceGroups/rg-prod`);
    expect(isResourceGroupScope(RG)).toBe(true);
  });
  it('REFUSES a whole-subscription machine grant for manifest v2', () => {
    expect(() => expressRoleDefinition(grantScope(SUB, null), 1)).toThrow(ExpressScopeRefused);
    expect(isResourceGroupScope(grantScope(SUB, null))).toBe(false);
    expect(isSubscriptionWide(grantScope(SUB, null))).toBe(true);
  });
  it('does not mistake a nested path for a resource group', () => {
    expect(isResourceGroupScope(`${RG}/providers/Microsoft.Compute/virtualMachines/x`)).toBe(false);
  });
});

describe('the definitions themselves', () => {
  it('are assignable ONLY where they are assigned', () => {
    expect(expressRoleDefinition(RG, 1).assignableScopes).toEqual([RG]);
    expect(expressCostRoleDefinition(SUB, 1).assignableScopes).toEqual([`/subscriptions/${SUB}`]);
  });

  it('name the v2 machine role readably AND uniquely, and derive NEW ids so the v1 role is never edited', () => {
    const v2 = expressRoleDefinition(RG, 1).roleName;
    const v1 = expressRoleDefinitionV1(RG).roleName;
    expect(v2).toMatch(/^Spot Gatekeeper v2 \(rg-prod\) [0-9a-f]{8}$/);
    expect(assignmentIdFor(RG, 'role-definition', v2)).not.toBe(assignmentIdFor(RG, 'role-definition', v1));
  });

  it('name the subscription role v3, a new identity beside the cost reader v2 role', () => {
    const scope = `/subscriptions/${SUB}`;
    expect(expressCostRoleDefinition(SUB, 1).roleName).toMatch(/^Spot Gatekeeper reader v3 [0-9a-f]{8}$/);
    expect(assignmentIdFor(scope, 'role-definition', expressCostRoleDefinition(SUB, 1).roleName))
      .not.toBe(assignmentIdFor(scope, 'role-definition', expressCostRoleDefinitionV1(SUB).roleName));
  });

  it.each([
    ['rg-prod', 'Spot Gatekeeper (rg-prod) ea90a820', '4126ca6a-6441-de90-83bc-cdfbacc27d23', 'c6a3a748-fcf4-e672-f477-42041006ad62'],
    [null, 'Spot Gatekeeper (subscription) 5a6a2e44', '2cb8fc29-609c-6fe5-4752-ba0ca3dae7b9', 'f7ce33df-aed8-903f-c39b-fbc523b442ea'],
  ] as const)('FROZEN: the v1 machine role and assignment identity for %s stay derivable', (rg, name, roleId, assignmentId) => {
    const scope = grantScope(SUB, rg);
    expect(expressRoleDefinitionV1(scope).roleName).toBe(name);
    expect(assignmentIdFor(scope, 'role-definition', name)).toBe(roleId);
    expect(assignmentIdFor(scope, 'bbbbbbbb-2222-3333-4444-555555555555',
      `${scope}/providers/Microsoft.Authorization/roleDefinitions/${roleId}`)).toBe(assignmentId);
  });

  it('FROZEN: the cost reader v2 identity stays derivable', () => {
    const scope = grantScope(SUB, null);
    const name = expressCostRoleDefinitionV1(SUB).roleName;
    expect(name).toBe('Spot Gatekeeper cost reader v2 5a6a2e44');
    expect(assignmentIdFor(scope, 'role-definition', name)).toBe('6761fd2b-4938-8674-3057-5820be784dca');
  });

  it('gives DIFFERENT names to same-named groups in different subscriptions', () => {
    const other = 'ffffffff-9999-8888-7777-666666666666';
    expect(expressRoleDefinition(RG, 1).roleName).not.toBe(expressRoleDefinition(grantScope(other, 'rg-prod'), 1).roleName);
  });

  it('describe themselves in words an administrator can check the claim against', () => {
    const d = expressRoleDefinition(RG, 1).description;
    expect(d).toMatch(/create, start, stop, maintain and delete/i);
    expect(d).toMatch(/the app only deletes what it created/i);
    expect(d).toMatch(/grants no other access/i);
    expect(expressCostRoleDefinition(SUB, 1).description).toMatch(/cannot see, start, stop or change any machine/i);
  });
});

describe('what an older grant still holds beyond v2 — shown, never silently kept', () => {
  it('is computed from the frozen v1 lists, not hand-written', () => {
    expect(retainedBeyondCurrent()).toEqual(['Microsoft.Consumption/usageDetails/read']);
    for (const a of retainedBeyondCurrent()) expect([...EXPRESS_V1_MACHINE_ACTIONS, ...EXPRESS_V1_COST_ACTIONS]).toContain(a);
  });
});
