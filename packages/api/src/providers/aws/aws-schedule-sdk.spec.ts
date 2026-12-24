import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { CreateTagsCommand, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeSpotInstanceRequestsCommand, EC2Client } from '@aws-sdk/client-ec2';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { AWS_OVERRIDE_KEYS, AWS_SCHEDULE_KEYS } from './aws-schedule-intent';
import { AwsIntentWriteRejected, AwsScheduleSdk } from './aws-schedule-sdk';
const account = '987654321098', id = 'cc' + 'b'.repeat(24), nonce = 'n' + 'a'.repeat(24);
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime', resourceId = `arn:aws:ec2:eu-west-1:${account}:instance/i-123abc`;
const fixture = (): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', name: 'test', scopeId: account, regions: ['eu-west-1'], generation: 3,
  status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${account}:role/inventory`, externalId: 'inventory', vendorPrincipal: vendor, ownershipNonce: nonce,
    control: { status: 'verified', nonce, roleArn: `arn:aws:iam::${account}:role/spot-control-${id}`, externalId: 'f'.repeat(64), preparedAt: new Date(), preparedBy: 'u1', verifiedAt: new Date() },
    schedule: { status: 'verified', nonce, roleArn: `arn:aws:iam::${account}:role/spot-schedule-${id}`, externalId: 'e'.repeat(64), preparedAt: new Date(), preparedBy: 'u1', verifiedAt: new Date() } } });
const window = { kind: 'schedule' as const, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [5, 1] }, tz: 'Europe/London' };
describe('separate AWS schedule role and fenced intent SDK (all provider I/O fake)', () => {
  const saved = [process.env.AWS_VENDOR_ROLE_ARN, process.env.AWS_SCHEDULE_ENABLED];
  let sts: jest.SpyInstance, ec2: jest.SpyInstance, identities: number, vm: Record<string, unknown>, error: unknown, dryRunSucceeds: boolean;
  const writes = () => ec2.mock.calls.filter(([command]) => command instanceof CreateTagsCommand && !command.input.DryRun);
  beforeEach(() => {
    process.env.AWS_VENDOR_ROLE_ARN = vendor; process.env.AWS_SCHEDULE_ENABLED = 'true'; identities = 0; error = undefined; dryRunSucceeds = false;
    vm = { InstanceId: 'i-123abc', InstanceType: 'm7i.large', InstanceLifecycle: 'spot', RootDeviceType: 'ebs', SpotInstanceRequestId: 'sir-123abc', State: { Name: 'running' },
      Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: nonce }, { Key: 'Name', Value: 'preserve-me' }] };
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof GetCallerIdentityCommand) return ++identities % 2 === 1 ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' }
        : { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/spot-schedule-${id}/test` };
      if (command instanceof AssumeRoleCommand) {
        if (command.input.ExternalId !== 'e'.repeat(64)) throw Object.assign(new Error('private reason'), { name: 'AccessDenied' });
        return { Credentials: { AccessKeyId: 'fake', SecretAccessKey: 'fake-secret', SessionToken: 'fake-token', Expiration: new Date(Date.now() + 900000) } };
      }
      throw new Error('Unexpected STS command');
    }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof DescribeInstancesCommand) return { Reservations: [{ OwnerId: account, Instances: [vm] }] };
      if (command instanceof DescribeInstanceTypesCommand) return { InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: false }] };
      if (command instanceof DescribeSpotInstanceRequestsCommand) return { SpotInstanceRequests: [{ SpotInstanceRequestId: 'sir-123abc', InstanceId: 'i-123abc', Type: 'persistent', State: 'active' }] };
      if (command instanceof CreateTagsCommand) {
        if (command.input.DryRun) { if (dryRunSucceeds) return {}; throw Object.assign(new Error('dry'), { name: 'DryRunOperation' }); }
        if (error) throw error; return {};
      }
      throw new Error('Unexpected EC2 command');
    }) as never);
  });
  afterEach(() => { jest.restoreAllMocks(); ['AWS_VENDOR_ROLE_ARN', 'AWS_SCHEDULE_ENABLED'].forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); });
  const revision = async (connection = fixture()) => {
    const observed = await new AwsScheduleSdk().observe(connection, resourceId, 'UTC');
    if (observed.intent.status !== 'ready') throw new Error('Expected valid fixture intent'); return observed.intent.revision;
  };
  it('writes only5schedule keys after the fence and leaves unrelated tags intact', async () => {
    const before = jest.fn(async () => { expect(writes()).toHaveLength(0); });
    const result = await new AwsScheduleSdk().executeIntent(fixture(), resourceId, await revision(), window, 'UTC', before);
    expect(result.status).toBe('accepted'); expect(before).toHaveBeenCalledTimes(1); expect(writes()).toHaveLength(1);
    expect(writes()[0][0].input).toEqual({ Resources: ['i-123abc'], Tags: [
      { Key: 'scheduleEnabled', Value: 'true' }, { Key: 'openUk', Value: '08:00' }, { Key: 'closeUk', Value: '18:00' },
      { Key: 'days', Value: '1,5' }, { Key: 'scheduleTz', Value: 'Europe/London' },
    ] });
    expect(vm.Tags).toContainEqual({ Key: 'Name', Value: 'preserve-me' });
  });
  it('uses the separate exact schedule role and one owned instance/tag-key restricted session', async () => {
    await revision(); const grant = sts.mock.calls.map(([c]) => c).find(c => c instanceof AssumeRoleCommand)!;
    expect(grant.input.RoleArn).toBe(fixture().aws!.schedule!.roleArn); const policy = JSON.parse(grant.input.Policy!);
    expect(JSON.stringify(policy)).not.toMatch(/StartInstances|StopInstances|Terminate|DeleteTags|iam:/);
    const write = policy.Statement.find((row: { Action: string[] }) => row.Action.includes('ec2:CreateTags'));
    expect(write.Resource).toEqual([resourceId]); expect(write.Condition.Null).toEqual({ 'aws:TagKeys': 'false' });
    expect(write.Condition['ForAllValues:StringEquals']['aws:TagKeys']).toEqual([...AWS_SCHEDULE_KEYS, ...AWS_OVERRIDE_KEYS]);
    expect(write.Condition.StringEquals).toEqual({ 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': nonce });
  });
  it('clears only the schedule keys when disabling and preserves manual intent', async () => {
    await new AwsScheduleSdk().executeIntent(fixture(), resourceId, await revision(), { ...window, schedule: { enabled: false, openUk: null, closeUk: null, days: [] } }, 'UTC', async () => {});
    expect(writes()[0][0].input.Tags).toContainEqual({ Key: 'scheduleEnabled', Value: 'false' });
    expect(writes()[0][0].input.Tags?.map((t: { Key: string }) => t.Key)).toEqual([...AWS_SCHEDULE_KEYS]);
  });
  it('manual commands stamp a sticky override and stable action provenance, never schedule keys', async () => {
    await new AwsScheduleSdk().executeIntent(fixture(), resourceId, await revision(), { kind: 'override', override: 'stop', requestId: 'a'.repeat(32) }, 'UTC', async () => {});
    expect(writes()[0][0].input.Tags).toEqual([{ Key: 'manualOverride', Value: 'stop' }, { Key: 'manualOverrideUntil', Value: '' },
      { Key: 'manualOverrideMeta', Value: JSON.stringify({ actionId: 'a'.repeat(32), source: 'manual' }) }]);
  });
  it('refuses a failed durable fence without sending any tag write', async () => {
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, await revision(), window, 'UTC', async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    expect(writes()).toHaveLength(0);
  });
  it('refuses stale or ambiguous intent before the fence', async () => {
    const version = await revision(), before = jest.fn();
    (vm.Tags as Array<{ Key: string; Value: string }>).push({ Key: 'manualOverride', Value: 'stop' });
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, version, window, 'UTC', before)).rejects.toThrow('changed');
    (vm.Tags as Array<{ Key: string; Value: string }>).push({ Key: 'MANUALOVERRIDE', Value: 'run' });
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, version, window, 'UTC', before)).rejects.toThrow('unreadable');
    expect(before).not.toHaveBeenCalled(); expect(writes()).toHaveLength(0);
  });
  it('refuses tag-cap overflow before the fence', async () => {
    const version = await revision(), before = jest.fn();
    for (let i = 0; i < 47; i++) (vm.Tags as Array<{ Key: string; Value: string }>).push({ Key: 'custom' + i, Value: 'v' });
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, version, window, 'UTC', before)).rejects.toThrow('tag limit'); expect(before).not.toHaveBeenCalled(); expect(writes()).toHaveLength(0);
  });
  it('keeps a definite AWS refusal separate from an unknown response', async () => {
    const version = await revision(); error = Object.assign(new Error('private denial'), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } });
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, version, window, 'UTC', async () => {})).rejects.toBeInstanceOf(AwsIntentWriteRejected);
    error = new Error('private lost response');
    await expect(new AwsScheduleSdk().executeIntent(fixture(), resourceId, version, window, 'UTC', async () => {})).rejects.toMatchObject({ response: { code: 'intent-outcome-unknown' } });
    expect(writes()).toHaveLength(2); // two explicit calls here; neither call retried itself.
  });
  it('proves trust and dry-run permission without applying any tag', async () => {
    const connection = fixture(); connection.aws!.schedule!.status = 'prepared'; connection.aws!.schedule!.verifiedAt = null;
    await new AwsScheduleSdk().verifySchedule(connection, resourceId); expect(writes()).toHaveLength(0);
    const trust = sts.mock.calls.map(([c]) => c).filter(c => c instanceof AssumeRoleCommand).map(c => c.input.ExternalId);
    expect(trust).toEqual(['e'.repeat(64), undefined, 'e'.repeat(64) + '-invalid']);
    expect(ec2.mock.calls.find(([c]) => c instanceof CreateTagsCommand)![0].input.DryRun).toBe(true);
  });
  it('does not mistake ordinary success for dry-run permission proof', async () => {
    const connection = fixture(); connection.aws!.schedule!.status = 'prepared'; dryRunSucceeds = true;
    await expect(new AwsScheduleSdk().verifySchedule(connection, resourceId)).rejects.toThrow('not verified'); expect(writes()).toHaveLength(0);
  });
  it.each(['disabled', 'missing', 'prepared', 'foreign-role', 'inconsistent-nonce', 'revoked-control'])('refuses %s binding before credentials', async kind => {
    const connection = fixture();
    if (kind === 'disabled') delete process.env.AWS_SCHEDULE_ENABLED;
    if (kind === 'missing') delete connection.aws!.schedule;
    if (kind === 'prepared') connection.aws!.schedule!.status = 'prepared';
    if (kind === 'foreign-role') connection.aws!.schedule!.roleArn = `arn:aws:iam::111111111111:role/spot-schedule-${id}`;
    if (kind === 'inconsistent-nonce') connection.aws!.schedule!.nonce = 'n' + 'c'.repeat(24);
    if (kind === 'revoked-control') connection.aws!.control!.status = 'revoked';
    await expect(new AwsScheduleSdk().observe(connection, resourceId, 'UTC')).rejects.toThrow(); expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
  });
  it('rejects foreign-account resources before credentials', async () => {
    await expect(new AwsScheduleSdk().observe(fixture(), resourceId.replace(account, '111111111111'), 'UTC')).rejects.toThrow(); expect(sts).not.toHaveBeenCalled();
  });
});
