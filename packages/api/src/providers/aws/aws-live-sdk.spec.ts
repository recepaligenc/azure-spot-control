import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { EC2Client, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeInstanceAttributeCommand, DescribeSpotInstanceRequestsCommand } from '@aws-sdk/client-ec2';
import { AwsLiveSdk } from './aws-live-sdk';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';

const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime';
const customer = '987654321098';
const fixture = (): CloudConnectionDoc => ({ _id: 'cc' + '1'.repeat(24), orgId: 'org1', provider: 'aws', name: 'test', scopeId: customer,
  regions: ['eu-west-1'], generation: 1, status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
  aws: { roleArn: `arn:aws:iam::${customer}:role/customer-inventory`, externalId: 'random-connection-external-id', vendorPrincipal: vendor } });
describe('AWS live SDK identity and trust protocol (local SDK seam)', () => {
  const prior = process.env.AWS_VENDOR_ROLE_ARN;
  let sts: jest.SpyInstance, ec2: jest.SpyInstance, identities: number;
  const credentials = { AccessKeyId: 'test-access', SecretAccessKey: 'test-secret', SessionToken: 'test-session', Expiration: new Date(Date.now() + 900_000) };
  beforeEach(() => {
    process.env.AWS_VENDOR_ROLE_ARN = vendor; identities = 0;
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof GetCallerIdentityCommand) return ++identities === 1
        ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' }
        : { Account: customer, Arn: `arn:aws:sts::${customer}:assumed-role/customer-inventory/test` };
      if (command instanceof AssumeRoleCommand) {
        if (command.input.ExternalId !== 'random-connection-external-id') throw Object.assign(new Error('sensitive-provider-error'), { name: 'AccessDenied' });
        return { Credentials: credentials };
      }
      throw new Error('Unexpected STS command');
    }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockResolvedValue({ Reservations: [] } as never);
  });
  afterEach(() => { jest.restoreAllMocks(); if (prior === undefined) delete process.env.AWS_VENDOR_ROLE_ARN; else process.env.AWS_VENDOR_ROLE_ARN = prior; });
  it('checks both exact identities, proves absent/wrong ExternalId denial, and counts empty inventory as complete', async () => {
    const result = await new AwsLiveSdk().inventory(fixture(), true);
    expect(result).toMatchObject({ complete: true, resources: [], errors: [] });
    const inputs = sts.mock.calls.map(([command]) => command).filter(c => c instanceof AssumeRoleCommand).map(c => c.input);
    expect(inputs.map(input => input.ExternalId)).toEqual(['random-connection-external-id', undefined, 'random-connection-external-id-invalid']);
    expect(inputs[0]).toMatchObject({ RoleArn: fixture().aws!.roleArn, RoleSessionName: fixture()._id, DurationSeconds: 900 });
    expect(identities).toBe(2); expect(ec2.mock.calls[0][0]).toBeInstanceOf(DescribeInstancesCommand);
    expect(JSON.stringify(result)).not.toMatch(/test-secret|test-session|external-id/);
  });
  it.each(['vendor', 'customer'])('rejects a mismatched %s identity before reading any EC2 data', async bad => {
    const original = sts.getMockImplementation()!;
    sts.mockImplementation(async (...args: unknown[]) => {
      const result = await original(...args);
      if (args[0] instanceof GetCallerIdentityCommand && (bad === 'vendor' ? identities === 1 : identities === 2)) return { ...result, Arn: 'arn:aws:sts::123456789012:assumed-role/unexpected/test' };
      return result;
    });
    await expect(new AwsLiveSdk().inventory(fixture())).rejects.toMatchObject({ response: { code: `${bad}-identity-mismatch` } });
    expect(ec2).not.toHaveBeenCalled();
  });
  it('refuses permissive customer trust that accepts a missing ExternalId', async () => {
    const original = sts.getMockImplementation()!;
    sts.mockImplementation(async (...args: unknown[]) => args[0] instanceof AssumeRoleCommand ? { Credentials: credentials } : original(...args));
    await expect(new AwsLiveSdk().inventory(fixture(), true)).rejects.toMatchObject({ response: { code: 'external-id-not-enforced' } });
    expect(ec2).not.toHaveBeenCalled();
  });
  it('refuses a substituted stored account/vendor before calling AWS', async () => {
    const doc = fixture(); doc.scopeId = '111111111111';
    await expect(new AwsLiveSdk().inventory(doc)).rejects.toMatchObject({ response: { code: 'identity-binding-invalid' } });
    expect(sts).not.toHaveBeenCalled();
  });
  it('follows pagination and reports a denied region without claiming complete inventory', async () => {
    const doc = fixture(); doc.regions.push('us-east-1');
    ec2.mockResolvedValueOnce({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', InstanceLifecycle: 'spot', State: { Name: 'running' }, Tags: [{ Key: 'Name', Value: 'one' }] }] }], NextToken: 'page2' })
      .mockResolvedValueOnce({ Reservations: [] }).mockRejectedValueOnce(Object.assign(new Error('secret provider body'), { name: 'AccessDenied' }));
    const result = await new AwsLiveSdk().inventory(doc);
    expect(ec2.mock.calls[1][0].input.NextToken).toBe('page2');
    expect(result).toMatchObject({ complete: false, resources: [{ id: `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`, name: 'one', spot: true }], errors: [{ scope: 'us-east-1', code: 'permission-denied' }] });
    expect(JSON.stringify(result)).not.toContain('secret provider body');
  });
  it('stops a repeated pagination token and refuses a foreign reservation', async () => {
    ec2.mockResolvedValue({ Reservations: [], NextToken: 'repeat' });
    expect(await new AwsLiveSdk().inventory(fixture())).toMatchObject({ complete: false, errors: [{ code: 'inventory-unavailable' }] });
    expect(ec2).toHaveBeenCalledTimes(2);
    identities = 0; ec2.mockReset().mockResolvedValue({ Reservations: [{ OwnerId: '111111111111', Instances: [{ InstanceId: 'i-123abc' }] }] });
    expect(await new AwsLiveSdk().inventory(fixture())).toMatchObject({ complete: false, resources: [] });
  });
  it('reads one exact VM using existing identity checks, never MaxResults, and returns only safe facts', async () => {
    const destroySts = jest.spyOn(STSClient.prototype, 'destroy'), destroyEc2 = jest.spyOn(EC2Client.prototype, 'destroy');
    ec2.mockResolvedValue({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', InstanceType: 'm7i.large', InstanceLifecycle: 'spot', RootDeviceType: 'ebs', State: { Name: 'running' },
      PrivateIpAddress: '10.0.0.1', ClientToken: 'sensitive-client-token', Tags: [{ Key: 'Name', Value: 'safe-name' }, { Key: 'password', Value: 'sensitive-tag' }] }] }] });
    const resourceId = `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`;
    const result = await new AwsLiveSdk().vm(fixture(), resourceId);
    expect(ec2.mock.calls[0][0].input).toEqual({ InstanceIds: ['i-123abc'] });
    expect(result).toMatchObject({ id: resourceId, name: 'safe-name', machineType: 'm7i.large', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'unknown', management: { power: 'not-enabled', eligibility: 'not-assessed' } });
    expect(identities).toBe(2); expect(destroySts).toHaveBeenCalledTimes(2); expect(destroyEc2).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toMatch(/10\.0\.0\.1|sensitive-|test-secret|test-session/);
  });
  it.each([
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: false }] }, 'absent'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: true }] }, 'present'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large' }] }, 'unknown'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: 'false' }] }, 'unknown'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: false, InstanceStorageInfo: { TotalSizeInGB: 100 } }] }, 'unknown'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: false }], NextToken: 'more' }, 'unknown'],
    [{ InstanceTypes: [{ InstanceType: 'other.large', InstanceStorageSupported: false }] }, 'unknown'],
    [{ InstanceTypes: [{ InstanceType: 'm7i.large', InstanceStorageSupported: false }, { InstanceType: 'm7i.large', InstanceStorageSupported: false }] }, 'unknown'],
    [{ InstanceTypes: [] }, 'unknown'],
    [{ InstanceTypes: [null] }, 'unknown'],
  ])('binds optional storage evidence to exactly the observed instance type: %j', async (body, localStorage) => {
    ec2.mockResolvedValueOnce({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', InstanceType: 'm7i.large', RootDeviceType: 'ebs' }] }] })
      .mockResolvedValueOnce(body);
    const result = await new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`);
    expect(result).toMatchObject({ localStorage, rootStorage: 'persistent', management: { power: 'not-enabled', eligibility: 'not-assessed' } });
    expect(ec2).toHaveBeenCalledTimes(2);
    expect(ec2.mock.calls[1][0]).toBeInstanceOf(DescribeInstanceTypesCommand);
    expect(ec2.mock.calls[1][0].input).toEqual({ InstanceTypes: ['m7i.large'] });
    expect(ec2.mock.calls[1][1]).toEqual(ec2.mock.calls[0][1]);
  });
  it.each(['UnauthorizedOperation', 'TimeoutError'])('keeps verified VM details when optional type evidence fails: %s', async name => {
    ec2.mockResolvedValueOnce({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', InstanceType: 'm7i.large', RootDeviceType: 'ebs' }] }] })
      .mockRejectedValueOnce(Object.assign(new Error('sensitive-type-response'), { name }));
    const result = await new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`);
    expect(result).toMatchObject({ machineType: 'm7i.large', localStorage: 'unknown', rootStorage: 'persistent' });
    expect(JSON.stringify(result)).not.toContain('sensitive-type-response');
  });
  it.each([
    { RootDeviceType: 'instance-store', InstanceType: 'm7i.large' },
    { RootDeviceType: 'ebs' },
    { RootDeviceType: 'ebs', InstanceType: 'invalid/type' },
  ])('does not make optional type reads without usable persistent-root facts: %j', async fields => {
    ec2.mockResolvedValueOnce({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', ...fields }] }] });
    await new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`);
    expect(ec2).toHaveBeenCalledTimes(1);
  });
  it.each([
    'arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc',
    `arn:aws:ec2:us-east-1:${customer}:instance/i-123abc`,
    'https://attacker.test/i-123abc',
  ])('refuses foreign or noncanonical detail resource %s before AWS calls', async id => {
    await expect(new AwsLiveSdk().vm(fixture(), id)).rejects.toMatchObject({ status: 400 });
    expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
  });
  it.each([
    [{ Reservations: [] }, 404],
    [{ Reservations: [{ OwnerId: '111111111111', Instances: [{ InstanceId: 'i-123abc' }] }] }, 503],
    [{ Reservations: [{ Instances: [{ InstanceId: 'i-123abc' }, { InstanceId: 'i-123abc' }] }] }, 503],
    [{ Reservations: [{ Instances: [{ InstanceId: 'i-other' }, { InstanceId: 'i-123abc' }] }] }, 503],
  ])('does not infer identity from response order or ambiguous data', async (body, status) => {
    ec2.mockResolvedValue(body);
    await expect(new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`)).rejects.toMatchObject({ status });
  });
  it.each([['UnauthorizedOperation', 403], ['InvalidInstanceID.NotFound', 404], ['TimeoutError', 503]])('sanitizes detail failure %s and always destroys its client', async (name, status) => {
    const destroy = jest.spyOn(EC2Client.prototype, 'destroy');
    ec2.mockRejectedValue(Object.assign(new Error('sensitive-provider-response'), { name }));
    const failure = await new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`).catch(e => e);
    expect(failure).toMatchObject({ status }); expect(String(failure)).not.toContain('sensitive-provider-response'); expect(destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'invalid Date', expiration: new Date(NaN) }, { label: 'null', expiration: null },
    { label: 'date string', expiration: '2999-01-01T00:00:00.000Z' }, { label: 'expired Date', expiration: new Date(0) },
  ])('rejects malformed or expired STS expiration: $label before using temporary credentials', async ({ expiration }) => {
    const original = sts.getMockImplementation()!;
    sts.mockImplementation(async (...args: unknown[]) => args[0] instanceof AssumeRoleCommand ? { Credentials: { ...credentials, Expiration: expiration } } : original(...args));
    await expect(new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`)).rejects.toThrow('incomplete temporary credentials');
    expect(identities).toBe(1); expect(ec2).not.toHaveBeenCalled();
  });

  describe('verified control identity for read-only VM safety facts', () => {
    const resourceId = `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`;
    const controlled = (): CloudConnectionDoc => {
      const doc = fixture(); doc.status = 'connected';
      doc.aws!.ownershipNonce = 'n' + 'a'.repeat(24);
      doc.aws!.control = { status: 'verified', nonce: doc.aws!.ownershipNonce,
        roleArn: `arn:aws:iam::${customer}:role/spot-control-${doc._id}`, externalId: 'b'.repeat(64),
        preparedAt: new Date(), preparedBy: 'admin', verifiedAt: new Date() };
      return doc;
    };
    it('uses exact control trust and a generated read-only session, never power rights', async () => {
      const doc = controlled();
      sts.mockImplementation((async (command: unknown) => {
        if (command instanceof GetCallerIdentityCommand) return ++identities === 1
          ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' }
          : { Account: customer, Arn: `arn:aws:sts::${customer}:assumed-role/spot-control-${doc._id}/test` };
        if (command instanceof AssumeRoleCommand) {
          expect(command.input.RoleArn).toBe(doc.aws!.control!.roleArn);
          expect(command.input.ExternalId).toBe(doc.aws!.control!.externalId);
          const policy = JSON.parse(command.input.Policy!);
          const actions = policy.Statement.flatMap((row: { Action: string[] }) => row.Action);
          expect(actions.sort()).toEqual(['ec2:DescribeInstanceAttribute', 'ec2:DescribeInstanceTypes', 'ec2:DescribeInstances', 'ec2:DescribeSpotInstanceRequests']);
          expect(JSON.stringify(policy)).not.toMatch(/StartInstances|StopInstances|CreateTags|ce:|iam:/);
          return { Credentials: credentials };
        }
        throw new Error('Unexpected STS request');
      }) as never);
      ec2.mockImplementation((async (command: unknown) => {
        if (command instanceof DescribeInstancesCommand) return { Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc', InstanceType: 't3.micro', RootDeviceType: 'ebs', InstanceLifecycle: 'spot', SpotInstanceRequestId: 'sir-123abc' }] }] };
        if (command instanceof DescribeInstanceTypesCommand) return { InstanceTypes: [{ InstanceType: 't3.micro', InstanceStorageSupported: false }] };
        if (command instanceof DescribeInstanceAttributeCommand) return { InstanceId: 'i-123abc', DisableApiStop: { Value: false } };
        if (command instanceof DescribeSpotInstanceRequestsCommand) return { SpotInstanceRequests: [{ SpotInstanceRequestId: 'sir-123abc', InstanceId: 'i-123abc', Type: 'persistent', State: 'active' }] };
        throw new Error('Unexpected EC2 request');
      }) as never);
      expect(await new AwsLiveSdk().vm(doc, resourceId)).toMatchObject({ localStorage: 'absent', awsPowerFacts: { spotRequestType: 'persistent', stopProtection: 'disabled' }, management: { eligibility: 'not-assessed', power: 'not-enabled' } });
      expect(ec2).toHaveBeenCalledTimes(4);
    });
    it('keeps inventory listing on the original minimal role after control verification', async () => {
      await new AwsLiveSdk().inventory(controlled());
      const command = sts.mock.calls.map(([c]) => c).find(c => c instanceof AssumeRoleCommand)!;
      expect(command.input).toMatchObject({ RoleArn: fixture().aws!.roleArn, ExternalId: fixture().aws!.externalId });
      expect(command.input.Policy).toBeUndefined();
    });
    it.each(['prepared', 'revoked'] as const)('does not consume a %s control binding for VM reads', async status => {
      const doc = controlled(); doc.aws!.control!.status = status;
      ec2.mockResolvedValue({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc' }] }] } as never);
      await new AwsLiveSdk().vm(doc, resourceId);
      expect(sts.mock.calls.map(([c]) => c).find(c => c instanceof AssumeRoleCommand)!.input.RoleArn).toBe(doc.aws!.roleArn);
    });
    it.each(['account', 'external-id', 'nonce', 'verification-date'] as const)('refuses an invalid verified %s before provider calls', async invalid => {
      const doc = controlled();
      if (invalid === 'account') doc.aws!.control!.roleArn = doc.aws!.control!.roleArn.replace(customer, '111111111111');
      if (invalid === 'external-id') doc.aws!.control!.externalId = 'invalid';
      if (invalid === 'nonce') doc.aws!.ownershipNonce = 'n' + 'c'.repeat(24);
      if (invalid === 'verification-date') doc.aws!.control!.verifiedAt = new Date(NaN);
      await expect(new AwsLiveSdk().vm(doc, resourceId)).rejects.toMatchObject({ response: { code: 'control-not-verified' } });
      expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
    });
  });

  describe('optional Spot/protection observations, never power authorization', () => {
    const vm = { InstanceId: 'i-123abc', InstanceType: 'm7i.large', RootDeviceType: 'ebs', InstanceLifecycle: 'spot', SpotInstanceRequestId: 'sir-123abc' };
    const request = { SpotInstanceRequestId: 'sir-123abc', InstanceId: vm.InstanceId, Type: 'persistent', State: 'active' };
    let attr: unknown, spot: unknown;
    beforeEach(() => {
      attr = { InstanceId: vm.InstanceId, DisableApiStop: { Value: false } }; spot = { SpotInstanceRequests: [request] };
      ec2.mockImplementation((async (command: unknown) => {
        if (command instanceof DescribeInstancesCommand) return { Reservations: [{ OwnerId: customer, Instances: [vm] }] };
        if (command instanceof DescribeInstanceTypesCommand) return { InstanceTypes: [{ InstanceType: vm.InstanceType, InstanceStorageSupported: false }] };
        if (command instanceof DescribeInstanceAttributeCommand) return attr;
        if (command instanceof DescribeSpotInstanceRequestsCommand) return spot;
        throw new Error('Unexpected SDK command');
      }) as never);
    });
    const read = () => new AwsLiveSdk().vm(fixture(), `arn:aws:ec2:eu-west-1:${customer}:instance/${vm.InstanceId}`);
    it('binds observations to exact observed VM/request using the same client deadline', async () => {
      expect(await read()).toMatchObject({ awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' }, management: { power: 'not-enabled', eligibility: 'not-assessed' } });
      expect(ec2.mock.calls.find(([c]) => c instanceof DescribeInstanceAttributeCommand)![0].input).toEqual({ InstanceId: vm.InstanceId, Attribute: 'disableApiStop' });
      expect(ec2.mock.calls.find(([c]) => c instanceof DescribeSpotInstanceRequestsCommand)![0].input).toEqual({ SpotInstanceRequestIds: [vm.SpotInstanceRequestId] });
      for (const call of ec2.mock.calls) expect(call[1]).toEqual(ec2.mock.calls[0][1]);
      expect(ec2).toHaveBeenCalledTimes(4);
    });
    it.each([undefined, {}, { InstanceId: 'i-foreign', DisableApiStop: { Value: false } }, { InstanceId: vm.InstanceId, DisableApiStop: {} }, { InstanceId: vm.InstanceId, DisableApiStop: { Value: 'false' } }])('keeps protection unknown for missing/foreign/malformed response %j', async body => {
      attr = body; expect((await read()).awsPowerFacts).toEqual({ spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'unknown' });
    });
    it('preserves positive stop protection', async () => {
      attr = { InstanceId: vm.InstanceId, DisableApiStop: { Value: true } }; expect((await read()).awsPowerFacts?.stopProtection).toBe('enabled');
    });
    it.each([undefined, {}, { SpotInstanceRequests: [] }, { SpotInstanceRequests: [request], NextToken: 'more' }, { SpotInstanceRequests: [request, request] }, { SpotInstanceRequests: [null] }, { SpotInstanceRequests: [{ ...request, InstanceId: 'i-foreign' }] }, { SpotInstanceRequests: [{ ...request, SpotInstanceRequestId: 'sir-foreign' }] }])('keeps request evidence unknown for partial/ambiguous/foreign response %j', async body => {
      spot = body; expect((await read()).awsPowerFacts).toEqual({ spotRequestType: 'unknown', spotRequestState: 'unknown', stopProtection: 'disabled' });
    });
    it.each(['cancelled', 'closed', 'disabled', 'failed', 'open'])('preserves request state %s without claiming eligibility', async state => {
      spot = { SpotInstanceRequests: [{ ...request, Type: 'one-time', State: state }] };
      expect(await read()).toMatchObject({ awsPowerFacts: { spotRequestType: 'one-time', spotRequestState: state }, management: { power: 'not-enabled', eligibility: 'not-assessed' } });
    });
    it('does not return unrecognized provider enums', async () => {
      spot = { SpotInstanceRequests: [{ ...request, Type: 'sensitive-type', State: 'sensitive-state' }] };
      const result = await read(); expect(result.awsPowerFacts).toMatchObject({ spotRequestType: 'unknown', spotRequestState: 'unknown' }); expect(JSON.stringify(result)).not.toContain('sensitive-');
    });
    it.each(['UnauthorizedOperation', 'TimeoutError'])('retains verified VM facts on optional %s without leaking raw errors', async name => {
      const original = ec2.getMockImplementation()!;
      ec2.mockImplementation((async (...args: unknown[]) => {
        if (args[0] instanceof DescribeInstanceAttributeCommand || args[0] instanceof DescribeSpotInstanceRequestsCommand) throw Object.assign(new Error('sensitive-error'), { name });
        return original(...args);
      }) as never);
      const result = await read(); expect(result).toMatchObject({ localStorage: 'absent', awsPowerFacts: { stopProtection: 'unknown', spotRequestType: 'unknown', spotRequestState: 'unknown' } }); expect(JSON.stringify(result)).not.toContain('sensitive-error');
    });
  });

});
