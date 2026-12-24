import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { EC2Client, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeSpotInstanceRequestsCommand, DescribeInstanceAttributeCommand, StartInstancesCommand, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { AwsControlSdk, AwsPowerWriteRejected } from './aws-control-sdk';
import { awsScheduleIntent } from './aws-schedule-intent';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
const customer = '987654321098', id = 'cc' + 'b'.repeat(24), nonce = 'n' + 'a'.repeat(24);
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime', resourceId = `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`;
const fixture = (): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', name: 'test', scopeId: customer, regions: ['eu-west-1'], generation: 2,
  status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${customer}:role/inventory`, externalId: 'inventory-external-id', vendorPrincipal: vendor,
    control: { status: 'verified', nonce, roleArn: `arn:aws:iam::${customer}:role/spot-control-${id}`, externalId: 'f'.repeat(64), preparedAt: new Date(), preparedBy: 'u1', verifiedAt: new Date() } } });
describe('one-shot AWS control SDK (all SDK I/O mocked)', () => {
  const saved = [process.env.AWS_VENDOR_ROLE_ARN, process.env.AWS_CONTROL_ENABLED, process.env.SCHEDULE_HOLIDAYS];
  let sts: jest.SpyInstance, ec2: jest.SpyInstance, identities: number;
  let vm: Record<string, unknown>, request: Record<string, unknown>, type: Record<string, unknown>, protection: unknown, response: unknown, writeError: unknown;
  const writes = () => ec2.mock.calls.filter(([c]) => (c instanceof StartInstancesCommand || c instanceof StopInstancesCommand) && !c.input.DryRun);
  beforeEach(() => {
    process.env.AWS_VENDOR_ROLE_ARN = vendor; process.env.AWS_CONTROL_ENABLED = 'true'; identities = 0; writeError = undefined;
    process.env.SCHEDULE_HOLIDAYS = '';
    vm = { InstanceId: 'i-123abc', InstanceType: 'm7i.large', InstanceLifecycle: 'spot', RootDeviceType: 'ebs', State: { Name: 'running' }, SpotInstanceRequestId: 'sir-123abc', Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: nonce }] };
    request = { SpotInstanceRequestId: 'sir-123abc', InstanceId: 'i-123abc', Type: 'persistent', State: 'active', Status: { Code: 'fulfilled' } };
    type = { InstanceType: 'm7i.large', InstanceStorageSupported: false }; protection = { InstanceId: 'i-123abc', DisableApiStop: { Value: false } };
    response = { StoppingInstances: [{ InstanceId: 'i-123abc', CurrentState: { Name: 'stopping' } }] };
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (c: unknown) => {
      if (c instanceof GetCallerIdentityCommand) return ++identities === 1 ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' } : { Account: customer, Arn: `arn:aws:sts::${customer}:assumed-role/spot-control-${id}/test` };
      if (c instanceof AssumeRoleCommand) { if (c.input.ExternalId !== 'f'.repeat(64)) throw Object.assign(new Error('sensitive-denial'), { name: 'AccessDenied' }); return { Credentials: { AccessKeyId: 'test', SecretAccessKey: 'sensitive-key', SessionToken: 'sensitive-token', Expiration: new Date(Date.now() + 900_000) } }; }
      throw new Error('Unexpected STS call');
    }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockImplementation((async (c: unknown) => {
      if (c instanceof DescribeInstancesCommand) return { Reservations: [{ OwnerId: customer, Instances: [vm] }] };
      if (c instanceof DescribeInstanceTypesCommand) return { InstanceTypes: [type] };
      if (c instanceof DescribeSpotInstanceRequestsCommand) return { SpotInstanceRequests: [request] };
      if (c instanceof DescribeInstanceAttributeCommand) return protection;
      if (c instanceof StartInstancesCommand || c instanceof StopInstancesCommand) { if (c.input.DryRun) throw Object.assign(new Error('verified'), { name: 'DryRunOperation' }); if (writeError) throw writeError; return response; }
      throw new Error('Unexpected EC2 call');
    }) as never);
  });
  afterEach(() => { jest.restoreAllMocks(); ['AWS_VENDOR_ROLE_ARN', 'AWS_CONTROL_ENABLED', 'SCHEDULE_HOLIDAYS'].forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }); });
  it('sends once after the fence, graceful stop only, with one-VM tag-bound session permissions', async () => {
    const before = jest.fn(async () => { expect(writes()).toHaveLength(0); });
    expect(await new AwsControlSdk().executePower(fixture(), resourceId, 'stop', before)).toEqual({ status: 'accepted', state: 'stopping' });
    expect(before).toHaveBeenCalledTimes(1); expect(writes()).toHaveLength(1); expect(writes()[0][0].input).toEqual({ InstanceIds: ['i-123abc'] });
    const grant = sts.mock.calls.map(([c]) => c).find(c => c instanceof AssumeRoleCommand)!;
    expect(grant.input.RoleArn).toBe(fixture().aws!.control!.roleArn); expect(grant.input.Policy!.length).toBeLessThan(2048);
    const policy = JSON.parse(grant.input.Policy!), bounded = policy.Statement.filter((s: { Resource: string[] }) => !s.Resource.includes('*'));
    expect(bounded).toHaveLength(1); expect(bounded[0].Resource).toEqual([resourceId]); expect(bounded[0].Condition.StringEquals).toEqual({ 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': nonce });
    expect(JSON.stringify(policy)).not.toMatch(/Terminate|CreateTags|DeleteTags|iam:|sts:/);
  });
  it('starts only a positively user-stopped persistent request', async () => {
    vm.State = { Name: 'stopped' }; request.State = 'disabled'; request.Status = { Code: 'instance-stopped-by-user' }; response = { StartingInstances: [{ InstanceId: 'i-123abc', CurrentState: { Name: 'pending' } }] };
    expect(await new AwsControlSdk().executePower(fixture(), resourceId, 'start', async () => {})).toEqual({ status: 'accepted', state: 'pending' }); expect(writes()).toHaveLength(1); expect(writes()[0][0]).toBeInstanceOf(StartInstancesCommand);
  });
  it('observes an already-desired state without fencing or mutation', async () => {
    vm.State = { Name: 'stopped' }; request.State = 'disabled'; const before = jest.fn();
    expect(await new AwsControlSdk().executePower(fixture(), resourceId, 'stop', before)).toEqual({ status: 'observed', state: 'stopped' }); expect(before).not.toHaveBeenCalled(); expect(writes()).toHaveLength(0);
  });
  it('cannot dispatch if fencing fails', async () => { await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => { throw new Error('no fence'); })).rejects.toThrow('no fence'); expect(writes()).toHaveLength(0); });
  it.each([
    ['unmanaged', { Tags: [] }], ['on-demand', { InstanceLifecycle: undefined }], ['ephemeral root', { RootDeviceType: 'instance-store' }], ['missing type', { InstanceType: undefined }], ['foreign VM', { InstanceId: 'i-foreign' }],
    ['foreign owner', { Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: 'foreign' }] }],
    ['fleet', { Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: nonce }, { Key: 'aws:ec2spot:fleet-request-id', Value: 'sfr-1' }] }],
    ['duplicate ownership', { Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: nonce }, { Key: 'SpotOrg', Value: nonce }] }],
  ])('refuses %s before fencing', async (_label, extra) => { Object.assign(vm, extra); const before = jest.fn(); await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', before)).rejects.toThrow(); expect(before).not.toHaveBeenCalled(); expect(writes()).toHaveLength(0); });
  it.each([{ Type: 'one-time' }, { State: 'cancelled' }, { SpotInstanceRequestId: 'sir-foreign' }, { InstanceId: 'i-foreign' }, { LaunchGroup: 'group' }, { AvailabilityZoneGroup: 'group' }])('refuses unsafe request %j', async extra => { Object.assign(request, extra); await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {})).rejects.toThrow(); expect(writes()).toHaveLength(0); });
  it.each([{ InstanceStorageSupported: true }, { InstanceStorageSupported: undefined }, { InstanceStorageInfo: {} }, { InstanceType: 'other.large' }])('refuses uncertain local storage %j', async extra => { Object.assign(type, extra); await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {})).rejects.toThrow(); expect(writes()).toHaveLength(0); });
  it.each([{}, { InstanceId: 'i-foreign', DisableApiStop: { Value: false } }, { InstanceId: 'i-123abc', DisableApiStop: { Value: true } }, { InstanceId: 'i-123abc', DisableApiStop: { Value: 'false' } }])('refuses unknown/foreign/enabled protection %j', async body => { protection = body; await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {})).rejects.toThrow(); expect(writes()).toHaveLength(0); });
  it('refuses restarting provider-interrupted instances', async () => { vm.State = { Name: 'stopped' }; request.State = 'disabled'; request.Status = { Code: 'instance-stopped-no-capacity' }; await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'start', async () => {})).rejects.toThrow(); expect(writes()).toHaveLength(0); });
  it('verifies prepared trust using only dry runs and both wrong/missing ExternalId denials', async () => { const doc = fixture(); doc.aws!.control!.status = 'prepared'; doc.aws!.control!.verifiedAt = null; await new AwsControlSdk().verifyControl(doc, resourceId); expect(writes()).toHaveLength(0); expect(ec2.mock.calls.filter(([c]) => c instanceof StartInstancesCommand || c instanceof StopInstancesCommand)).toHaveLength(2); expect(sts.mock.calls.filter(([c]) => c instanceof AssumeRoleCommand)).toHaveLength(3); });
  it.each(['false', undefined])('refuses disabled runtime %s before AWS', async flag => { if (flag === undefined) delete process.env.AWS_CONTROL_ENABLED; else process.env.AWS_CONTROL_ENABLED = flag; await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {})).rejects.toThrow(); expect(sts).not.toHaveBeenCalled(); });
  it('keeps a lost write response uncertain and never retries', async () => { writeError = new Error('sensitive-network'); const e = await new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {}).catch(e => e); expect(e).toMatchObject({ response: { code: 'power-outcome-unknown' } }); expect(String(e)).not.toContain('sensitive-'); expect(writes()).toHaveLength(1); });
  it('distinguishes definite service rejection', async () => { writeError = Object.assign(new Error('sensitive-denial'), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } }); await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'stop', async () => {})).rejects.toBeInstanceOf(AwsPowerWriteRejected); expect(writes()).toHaveLength(1); });
  it('refuses a start when a schedule closes during the fresh eligibility reads', async () => {
    let now = Date.parse('2026-11-06T17:59:59Z'); jest.spyOn(Date, 'now').mockImplementation(() => now);
    vm.State = { Name: 'stopped' }; request.State = 'disabled'; request.Status = { Code: 'instance-stopped-by-user' };
    const schedule = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5', scheduleTz: 'UTC' };
    (vm.Tags as Array<{ Key: string; Value: string }>).push(...Object.entries(schedule).map(([Key, Value]) => ({ Key, Value })));
    const intent = awsScheduleIntent(vm.Tags as Array<{ Key: string; Value: string }>, 'UTC'); if (intent.status !== 'ready') throw new Error('fixture');
    const original = ec2.getMockImplementation()!;
    ec2.mockImplementation((async (command: unknown) => { const result = await original(command); if (command instanceof DescribeSpotInstanceRequestsCommand) now = Date.parse('2026-11-06T18:00:00Z'); return result; }) as never);
    const before = jest.fn();
    await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'start', before, { revision: intent.revision, fallbackTz: 'UTC' })).rejects.toMatchObject({ response: { code: 'schedule-intent-changed' } });
    expect(writes()).toHaveLength(0); expect(before).not.toHaveBeenCalled();
  });
  it('refuses an older scheduled start after fresh tags acquire a manual stop', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-06T12:00:00Z'));
    vm.State = { Name: 'stopped' }; request.State = 'disabled'; request.Status = { Code: 'instance-stopped-by-user' };
    const schedule = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5', scheduleTz: 'UTC' };
    (vm.Tags as Array<{ Key: string; Value: string }>).push(...Object.entries(schedule).map(([Key, Value]) => ({ Key, Value })));
    const intent = awsScheduleIntent(vm.Tags as Array<{ Key: string; Value: string }>, 'UTC'); if (intent.status !== 'ready') throw new Error('fixture');
    (vm.Tags as Array<{ Key: string; Value: string }>).push({ Key: 'manualOverride', Value: 'stop' }); const before = jest.fn();
    await expect(new AwsControlSdk().executePower(fixture(), resourceId, 'start', before, { revision: intent.revision, fallbackTz: 'UTC' })).rejects.toMatchObject({ response: { code: 'schedule-intent-changed' } });
    expect(writes()).toHaveLength(0); expect(before).not.toHaveBeenCalled();
  });
});
