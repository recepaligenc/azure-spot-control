import { CloudControlService } from './cloud-control.service';
import type { CloudConnectionsRepo, CloudConnectionDoc } from './cloud-connections.repo';
import type { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import type { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import type { OrgService, OrgContext } from '../org.service';
import type { MongoAuditRepo } from '../repos/audit.repo';
const ctx = { orgId: 'org-a', userId: 'owner', role: 'org-admin' } as OrgContext;
const id = 'cc' + 'a'.repeat(24), resourceId = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-0123456789abcdef0';
const binding = { status: 'prepared' as const, nonce: 'n' + 'a'.repeat(24), roleArn: `arn:aws:iam::123456789012:role/spot-control-${id}`, externalId: 'b'.repeat(64), preparedAt: new Date(), preparedBy: 'owner', verifiedAt: null };
describe('AWS control enrollment authority', () => {
  let doc: CloudConnectionDoc;
  let role: string;
  const repo = { get: jest.fn(), prepareAwsControl: jest.fn(), verifyAwsControl: jest.fn(), revokeAwsControl: jest.fn() };
  const sdk = { verifyControl: jest.fn() };
  const artifacts = { artifact: jest.fn() };
  const orgs = { resolveContext: jest.fn() };
  const audit = { append: jest.fn() };
  let service: CloudControlService;
  beforeEach(() => {
    jest.resetAllMocks(); role = 'org-admin';
    doc = { _id: id, orgId: ctx.orgId, provider: 'aws', status: 'connected', scopeId: '123456789012', regions: ['eu-west-1'], generation: 2, aws: { roleArn: 'inventory-role', externalId: 'inventory-trust' } } as CloudConnectionDoc;
    repo.get.mockImplementation(async () => doc);
    repo.prepareAwsControl.mockImplementation(async (_ctx, _doc, control) => ({ ...doc, aws: { ...doc.aws, control } }));
    repo.verifyAwsControl.mockImplementation(async () => ({ ...doc, generation: 3 }));
    repo.revokeAwsControl.mockImplementation(async () => ({ ...doc, generation: 3 }));
    orgs.resolveContext.mockImplementation(async () => ({ ...ctx, role }));
    artifacts.artifact.mockResolvedValue({ filename: 'control.json', content: '{}', sha256: 'hash', instructions: [] });
    service = new CloudControlService(repo as unknown as CloudConnectionsRepo, sdk as unknown as AwsControlSdk, artifacts as unknown as ConnectionArtifactsService, orgs as unknown as OrgService, audit as unknown as MongoAuditRepo);
  });
  it('prepares separate random trust without changing inventory authority', async () => {
    await service.prepare(ctx, id, { expectedGeneration: 2 });
    const control = repo.prepareAwsControl.mock.calls[0][2];
    expect(control).toMatchObject({ status: 'prepared', roleArn: binding.roleArn, preparedBy: ctx.userId });
    expect(control.nonce).toMatch(/^n[a-f0-9]{24}$/); expect(control.externalId).toMatch(/^[a-f0-9]{64}$/);
    expect(doc.aws!.externalId).toBe('inventory-trust');
    expect(artifacts.artifact).toHaveBeenCalledWith(expect.objectContaining({ aws: expect.objectContaining({ externalId: 'inventory-trust', control }) }), 'power');
    expect(sdk.verifyControl).not.toHaveBeenCalled();
  });
  it('reopening prepared setup preserves the original binding', async () => {
    doc.aws!.control = binding;
    await service.prepare(ctx, id, { expectedGeneration: 2 });
    expect(repo.prepareAwsControl).not.toHaveBeenCalled();
    expect(artifacts.artifact).toHaveBeenCalledWith(doc, 'power');
  });
  it('refuses stale generation and a caller whose admin membership changed', async () => {
    await expect(service.prepare(ctx, id, { expectedGeneration: 1 })).rejects.toThrow('generation changed');
    role = 'operator';
    await expect(service.prepare(ctx, id, { expectedGeneration: 2 })).rejects.toThrow('current workspace admin');
    expect(repo.prepareAwsControl).not.toHaveBeenCalled();
  });
  it('never publishes verified authority if admin access was revoked during provider dry runs', async () => {
    doc.aws!.control = binding;
    sdk.verifyControl.mockImplementation(async () => { role = 'viewer'; });
    await expect(service.verify(ctx, id, { expectedGeneration: 2, resourceId, setupApplied: true })).rejects.toThrow('current workspace admin');
    expect(repo.verifyAwsControl).not.toHaveBeenCalled();
  });
  it('requires setup acknowledgment and sanitizes provider failures', async () => {
    doc.aws!.control = binding;
    await expect(service.verify(ctx, id, { expectedGeneration: 2, resourceId, setupApplied: false })).rejects.toThrow('Confirm the separate');
    expect(sdk.verifyControl).not.toHaveBeenCalled();
    sdk.verifyControl.mockRejectedValue(new Error('private provider secret'));
    await expect(service.verify(ctx, id, { expectedGeneration: 2, resourceId, setupApplied: true })).rejects.toThrow('No power action was sent');
    expect(repo.verifyAwsControl).not.toHaveBeenCalled();
  });
  it('rejects verification if the durable binding changed during dry runs', async () => {
    doc.aws!.control = binding; repo.verifyAwsControl.mockResolvedValue(null);
    await expect(service.verify(ctx, id, { expectedGeneration: 2, resourceId, setupApplied: true })).rejects.toThrow('Connection changed during');
  });
  it('retains durable revocation even when the audit projection fails', async () => {
    doc.aws!.control = binding; audit.append.mockRejectedValue(new Error('audit unavailable'));
    await expect(service.revoke(ctx, id, { expectedGeneration: 2 })).resolves.toEqual({ revoked: true, generation: 3 });
    expect(repo.revokeAwsControl).toHaveBeenCalledWith(ctx, doc);
    expect(sdk.verifyControl).not.toHaveBeenCalled();
  });
});
