import { AzurePolicyService } from './azure-policy.service';

async function* gen(items: unknown[]) {
  for (const i of items) yield i;
}
function svcWith(states: unknown[] | Error) {
  const svc = new AzurePolicyService();
  const client = {
    policyStates: {
      listQueryResultsForResource: jest.fn((scope: string, resourceId: string) => {
        (svcWith as unknown as { lastArgs?: unknown }).lastArgs = { scope, resourceId };
        if (states instanceof Error) throw states;
        return gen(states);
      }),
    },
  };
  jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
  return { svc, client };
}
const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const RID = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1';

describe('AzurePolicyService.getCompliance', () => {
  it('compliant when every state is Compliant; queries the latest states for the resource', async () => {
    const { svc, client } = svcWith([{ policyAssignmentId: 'a', policyDefinitionId: 'p1', complianceState: 'Compliant' }, { policyAssignmentId: 'a', policyDefinitionId: 'p2', complianceState: 'Compliant' }]);
    expect(await svc.getCompliance(account, RID)).toEqual({ compliant: true, nonCompliantPolicies: 0, evaluatedPolicies: 2, truncated: false });
    expect(client.policyStates.listQueryResultsForResource).toHaveBeenCalledWith('latest', RID);
  });

  it('counts NonCompliant states (by complianceState OR isCompliant=false) → not compliant', async () => {
    const { svc } = svcWith([
      { policyAssignmentId: 'a', policyDefinitionId: 'p1', complianceState: 'Compliant' },
      { policyAssignmentId: 'a', policyDefinitionId: 'p2', complianceState: 'NonCompliant' },
      { policyAssignmentId: 'b', policyDefinitionId: 'p3', isCompliant: false },
    ]);
    expect(await svc.getCompliance(account, RID)).toEqual({ compliant: false, nonCompliantPolicies: 2, evaluatedPolicies: 3, truncated: false });
  });

  it('DEDUPES an initiative emitting multiple states for the SAME assignment+definition (codex) — counts once', async () => {
    const same = { policyAssignmentId: 'init-1', policyDefinitionReferenceId: 'def-1', complianceState: 'NonCompliant' };
    const { svc } = svcWith([same, { ...same }, { ...same }]); // 3 state records, 1 actual non-compliant policy
    expect(await svc.getCompliance(account, RID)).toMatchObject({ nonCompliantPolicies: 1, evaluatedPolicies: 1 });
  });

  it('no evaluated policies → compliant (no known violations)', async () => {
    const { svc } = svcWith([]);
    expect(await svc.getCompliance(account, RID)).toEqual({ compliant: true, nonCompliantPolicies: 0, evaluatedPolicies: 0, truncated: false });
  });

  it('PROPAGATES a read error (sanitized) — never a silent false "compliant"', async () => {
    const { svc } = svcWith(new Error('Forbidden'));
    await expect(svc.getCompliance(account, RID)).rejects.toThrow(/read policy compliance failed/i);
  });
});
