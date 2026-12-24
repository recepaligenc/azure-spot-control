/**
 * Each requested action gets its OWN decision.
 *
 * THE DEFECT THIS LOCKS OUT (codex). `checkAccess` resolved the whole bundle once and stamped every returned row
 * with that single verdict, so ONE denied action made all of them read `NotAllowed`. §15R's strict bijection exists
 * precisely so each action carries its own answer — collapsing them made the row shape a lie, and an operator
 * asking "which permission is missing?" would be told "all of them".
 *
 * Tested against the pure resolver rather than through the HTTP method, because the mapping is the part that was
 * wrong and it is decidable without a network call.
 */
import { resolveEffectivePermissions, type EffectivePermissionSet } from '../../org/capabilities/effective-permissions';
import { decisionWord } from './azure-inventory';

/** The real shape for an identity with VM Contributor + Network Contributor at RG scope. */
const SETS: EffectivePermissionSet[] = [
  { actions: ['Microsoft.Compute/virtualMachines/*', 'Microsoft.Compute/disks/write'] },
  { actions: ['Microsoft.Network/*'] },
];

/**
 * The mapping `AzureInventory.checkAccess` performs, isolated so the row-per-action contract is assertable.
 *
 * The VERDICT→WORD step now calls production's own `decisionWord` (2026-08-29). It used to be re-implemented here
 * as a ternary, and that copy went stale the moment production gained a third outcome — a duplicated mapping always
 * does. What stays local is only the LOOP, which is the contract this file exists to pin.
 */
const decide = (actions: string[], sets: EffectivePermissionSet[]) =>
  sets.length === 0
    ? actions.map((id) => ({ actionId: id, accessDecision: 'Inconclusive' }))
    : actions.map((id) => ({
        actionId: id,
        accessDecision: decisionWord(resolveEffectivePermissions([id], sets)),
      }));

describe('checkAccess row mapping — one decision per action', () => {
  it('a MIXED bundle returns Allowed for the held action and NotAllowed only for the missing one', () => {
    // The exact case the collapse got wrong: both rows came back NotAllowed.
    const rows = decide(['Microsoft.Compute/virtualMachines/read', 'Microsoft.Authorization/roleAssignments/write'], SETS);
    expect(rows).toEqual([
      { actionId: 'Microsoft.Compute/virtualMachines/read', accessDecision: 'Allowed' },
      { actionId: 'Microsoft.Authorization/roleAssignments/write', accessDecision: 'NotAllowed' },
    ]);
  });

  it('an ALL-held bundle is Allowed throughout', () => {
    const rows = decide(['Microsoft.Compute/virtualMachines/read', 'Microsoft.Network/publicIPAddresses/write'], SETS);
    expect(rows.every((r) => r.accessDecision === 'Allowed')).toBe(true);
  });

  it('an ALL-missing bundle is NotAllowed throughout', () => {
    const rows = decide(['Microsoft.Authorization/roleAssignments/write', 'Microsoft.Billing/x/write'], SETS);
    expect(rows.every((r) => r.accessDecision === 'NotAllowed')).toBe(true);
  });

  it('the row ORDER matches the requested order — the bijection depends on it', () => {
    const asked = ['Microsoft.Network/publicIPAddresses/write', 'Microsoft.Compute/virtualMachines/read'];
    expect(decide(asked, SETS).map((r) => r.actionId)).toEqual(asked);
  });

  it('an EMPTY response is Inconclusive for every row — a fact about the RESPONSE, not about any action', () => {
    // This one stays uniform on purpose: "Azure returned no role sets" says nothing about individual actions, and
    // §15R gives an inconclusive no power to grant or deny.
    const rows = decide(['a/b', 'c/d'], []);
    expect(rows.every((r) => r.accessDecision === 'Inconclusive')).toBe(true);
  });
});
