import { awsControlPolicy } from './aws-control-policy';
import { ConnectionArtifactsService } from '../../org/mt-onboarding/connection-artifacts.service';
import type { GcpWorkloadAssertion } from '../gcp/gcp-workload-assertion.port';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
const id = 'cc' + 'a'.repeat(24), nonce = 'n' + 'b'.repeat(24), account = '123456789012';
const fixture = (): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', scopeId: account, name: 'AWS', regions: ['eu-west-1', 'us-east-1'], generation: 2, status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${account}:role/inventory`, externalId: 'original-inventory-external', vendorPrincipal: 'arn:aws:iam::987654321098:role/vendor', control: { status: 'prepared', nonce, externalId: 'f'.repeat(64), roleArn: `arn:aws:iam::${account}:role/spot-control-${id}`, preparedAt: new Date(), preparedBy: 'u1', verifiedAt: null } } });
describe('deterministically generated, narrowed AWS control permissions', () => {
  it('allows only the generated product-envelope actions and both ownership tags', () => {
    const p = awsControlPolicy(fixture()), actions = p.Statement.flatMap(s => s.Action).sort();
    expect(actions).toEqual(['ec2:DescribeInstanceAttribute', 'ec2:DescribeInstanceTypes', 'ec2:DescribeInstances', 'ec2:DescribeSpotInstanceRequests', 'ec2:StartInstances', 'ec2:StopInstances']);
    expect(p.Statement[0].Resource).toEqual([`arn:aws:ec2:eu-west-1:${account}:instance/*`, `arn:aws:ec2:us-east-1:${account}:instance/*`]);
    expect(p.Statement[0].Condition).toEqual({ StringEquals: { 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': nonce } });
    expect(p.Statement[1].Resource).toEqual(['*']); expect(p.Statement[1].Condition).toBeUndefined();
  });
  it('narrows every resource-bound session permission to the exact selected VM', () => {
    const resourceId = `arn:aws:ec2:eu-west-1:${account}:instance/i-123abc`, p = awsControlPolicy(fixture(), resourceId);
    expect(p.Statement[0].Resource).toEqual([resourceId]); expect(JSON.stringify(p).length).toBeLessThan(2048);
    expect(() => awsControlPolicy(fixture(), resourceId.replace(account, '111111111111'))).toThrow();
    expect(() => awsControlPolicy(fixture(), resourceId.replace('eu-west-1', 'ap-south-1'))).toThrow();
  });
  it('cannot construct control permissions without a real binding nonce', () => { const d = fixture(); d.aws!.control!.nonce = '*'; expect(() => awsControlPolicy(d)).toThrow(); });
  it('keeps the inventory stack intact and emits a separate, scoped control stack', async () => {
    const service = new ConnectionArtifactsService({} as GcpWorkloadAssertion), d = fixture();
    const before = await service.artifact(d), control = await service.artifact(d, 'power'), after = await service.artifact(d);
    expect(after).toEqual(before); const baseline = JSON.parse(before.content), upgraded = JSON.parse(control.content);
    expect(baseline.Resources.InventoryRole.Properties.Policies[0].PolicyDocument.Statement).toEqual([{ Effect: 'Allow', Action: ['ec2:DescribeInstances'], Resource: '*' }]);
    expect(upgraded.Resources.InventoryRole).toBeUndefined(); expect(upgraded.Parameters.RoleName.Default).toBe(`spot-control-${id}`); expect(upgraded.Parameters.ExternalId.Default).toBe('f'.repeat(64));
    expect(upgraded.Resources.ControlRole.Properties.Policies[0].PolicyDocument).toEqual(awsControlPolicy(d));
    expect(upgraded.Resources.ControlRole.Properties.AssumeRolePolicyDocument).toEqual(baseline.Resources.InventoryRole.Properties.AssumeRolePolicyDocument);
    expect(control.content).not.toMatch(/TerminateInstances|CreateTags|DeleteTags|iam:PassRole/);
    // Trust companion actions propagate certificate context; the assumed role
    // itself must never gain STS session-tagging or EC2 ownership-tag writes.
    expect(JSON.stringify(upgraded.Resources.ControlRole.Properties.Policies)).not.toMatch(/sts:TagSession|sts:AssumeRole|sts:SetSourceIdentity/);
    expect(control.instructions.join(' ')).toContain('Starting incurs AWS compute charges');
  });
  it('refuses GCP and revoked control artifacts', async () => {
    const service = new ConnectionArtifactsService({} as GcpWorkloadAssertion), d = fixture(); d.aws!.control!.status = 'revoked';
    await expect(service.artifact(d, 'power')).rejects.toThrow(); d.provider = 'gcp'; await expect(service.artifact(d, 'power')).rejects.toThrow();
  });
});
