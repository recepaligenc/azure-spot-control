/**
 * Owner decision D3 = CHECK (2026-09-19). The check-2 template must grant EXACTLY the role express connect writes —
 * a check run with a different role would prove something about a role we do not use. This pins that parity.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPRESS_MACHINE_ACTIONS, EXPRESS_ROLE_NOT_ACTIONS } from './express-role-definition';

const template = JSON.parse(readFileSync(join(__dirname, '../../../../../docs/runbooks/d3-check-template.json'), 'utf8')) as {
  resources: Array<{ type: string; properties?: { permissions?: Array<{ actions: string[]; notActions: string[] }>; assignableScopes?: string[] } }>;
};

describe('D3 check template', () => {
  const role = template.resources.find((r) => r.type === 'Microsoft.Authorization/roleDefinitions');

  it('grants exactly the express role\'s actions — no more, no fewer', () => {
    expect(role?.properties?.permissions).toHaveLength(1);
    expect([...role!.properties!.permissions![0].actions].sort()).toEqual([...EXPRESS_MACHINE_ACTIONS].sort());
    expect(role!.properties!.permissions![0].notActions).toEqual([...EXPRESS_ROLE_NOT_ACTIONS]);
  });

  it('is confined to the resource group it is deployed into', () => {
    expect(role?.properties?.assignableScopes).toEqual(['[resourceGroup().id]']);
  });

  it('creates only the four free resource kinds the runbook tells the owner to remove', () => {
    expect(template.resources.map((r) => r.type).sort()).toEqual([
      'Microsoft.Authorization/roleAssignments',
      'Microsoft.Authorization/roleDefinitions',
      'Microsoft.ManagedIdentity/userAssignedIdentities',
      'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials',
    ]);
  });
});
