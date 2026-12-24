import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { EC2Client, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeInstanceAttributeCommand, DescribeSpotInstanceRequestsCommand } from '@aws-sdk/client-ec2';
import { AwsLiveSdk } from './aws-live-sdk';
import type { AwsAdapterClient } from './aws-adapter-client';
import type { AwsAdapterInventoryV1, AwsAdapterVmV1 } from '../../../../contracts/src/aws-adapter';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';

// The forwarding seam of AwsLiveSdk (PLAN PLAT-P2-015, slice 1): with the `read` capability on, inventory() and vm() go to the
// adapter; otherwise the TypeScript path of aws-live-sdk.spec.ts runs unchanged.
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime';
const customer = '987654321098';
const CREDENTIAL = 'x'.repeat(40);
const ADAPTER_ENV = { AWS_ADAPTER_CAPABILITIES: 'read', AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_ADAPTER_URL: 'http://aws-adapter:8080' };
const resourceId = `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`;
const fixture = (): CloudConnectionDoc => ({ _id: 'cc' + '1'.repeat(24), orgId: 'org1', provider: 'aws', name: 'test', scopeId: customer,
  regions: ['eu-west-1'], generation: 1, status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
  aws: { roleArn: `arn:aws:iam::${customer}:role/customer-inventory`, externalId: 'random-connection-external-id', vendorPrincipal: vendor } });
const controlled = (): CloudConnectionDoc => {
  const doc = fixture(); doc.status = 'connected';
  doc.aws!.ownershipNonce = 'n' + 'a'.repeat(24);
  doc.aws!.control = { status: 'verified', nonce: doc.aws!.ownershipNonce,
    roleArn: `arn:aws:iam::${customer}:role/spot-control-${doc._id}`, externalId: 'b'.repeat(64),
    preparedAt: new Date(), preparedBy: 'admin', verifiedAt: new Date() };
  return doc;
};

/** Exposes the adapter client field so a test can replace its environment and transport. */
class TestSdk extends AwsLiveSdk { client(): AwsAdapterClient { return this.adapter; } }
type Fetch = jest.Mock<Promise<Response>, [string, RequestInit]>;
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const inventoryAnswer = (): AwsAdapterInventoryV1 => ({
  resources: [{ id: `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`, name: 'one', location: 'eu-west-1', state: 'running', spot: true }],
  complete: true, errors: [], asOf: '2026-11-26T00:00:00.000Z' });
const vmAnswer = (over: Partial<AwsAdapterVmV1> = {}): AwsAdapterVmV1 => ({ region: 'eu-west-1',
  instance: { instanceId: 'i-123abc', name: 'safe-name', state: 'running', instanceType: 't3.micro', instanceLifecycle: 'spot', rootDeviceType: 'ebs' },
  localStorage: 'absent', powerFacts: { spotRequestType: 'persistent', spotRequestState: 'active', stopProtection: 'disabled' }, ...over });

describe('AwsLiveSdk forwarding to the AWS adapter (read capability)', () => {
  const prior = process.env.AWS_VENDOR_ROLE_ARN;
  let sts: jest.SpyInstance, ec2: jest.SpyInstance, fetchImpl: Fetch, identities: number;
  const credentials = { AccessKeyId: 'test-access', SecretAccessKey: 'test-secret', SessionToken: 'test-session', Expiration: new Date(Date.now() + 900_000) };
  const sdkWith = (env: NodeJS.ProcessEnv = ADAPTER_ENV): TestSdk => {
    const sdk = new TestSdk();
    sdk.client().env = env; sdk.client().fetchImpl = fetchImpl as unknown as typeof fetch;
    return sdk;
  };
  const sent = (call = 0) => ({ url: fetchImpl.mock.calls[call][0], init: fetchImpl.mock.calls[call][1], body: JSON.parse(String(fetchImpl.mock.calls[call][1].body)) });

  beforeEach(() => {
    process.env.AWS_VENDOR_ROLE_ARN = vendor; identities = 0;
    fetchImpl = jest.fn();
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof GetCallerIdentityCommand) return ++identities === 1
        ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' }
        : { Account: customer, Arn: `arn:aws:sts::${customer}:assumed-role/customer-inventory/test` };
      if (command instanceof AssumeRoleCommand) return { Credentials: credentials };
      throw new Error('Unexpected STS command');
    }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockResolvedValue({ Reservations: [] } as never);
  });
  afterEach(() => { jest.restoreAllMocks(); if (prior === undefined) delete process.env.AWS_VENDOR_ROLE_ARN; else process.env.AWS_VENDOR_ROLE_ARN = prior; });

  describe('inventory', () => {
    it.each([true, false])('forwards the binding and checkTrust=%s and makes no AWS SDK call', async checkTrust => {
      fetchImpl.mockResolvedValue(reply(200, inventoryAnswer()));
      const result = await sdkWith().inventory(fixture(), checkTrust);
      expect(result).toEqual(inventoryAnswer());
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const { url, init, body } = sent();
      expect(url).toBe('http://aws-adapter:8080/v1/read/inventory');
      expect((init.headers as Record<string, string>)['x-adapter-credential']).toBe(CREDENTIAL);
      expect(body).toEqual({ checkTrust, binding: { connectionId: fixture()._id, accountId: customer, regions: ['eu-west-1'],
        roleArn: fixture().aws!.roleArn, externalId: 'random-connection-external-id', vendorPrincipal: vendor } });
      expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
    });

    it('uses the minimal inventory role even after control verification', async () => {
      fetchImpl.mockResolvedValue(reply(200, inventoryAnswer()));
      await sdkWith().inventory(controlled());
      expect(sent().body.binding).toMatchObject({ roleArn: fixture().aws!.roleArn, externalId: fixture().aws!.externalId });
    });

    it('refuses a substituted account with identity-binding-invalid before any request', async () => {
      const doc = fixture(); doc.scopeId = '111111111111';
      await expect(sdkWith().inventory(doc)).rejects.toMatchObject({ status: 403, response: { code: 'identity-binding-invalid' } });
      expect(fetchImpl).not.toHaveBeenCalled(); expect(sts).not.toHaveBeenCalled();
    });

    it.each([
      ['a foreign vendor principal', (d: CloudConnectionDoc) => { d.aws!.vendorPrincipal = 'arn:aws:iam::222222222222:role/vendor-runtime'; }],
      ['no regions', (d: CloudConnectionDoc) => { d.regions = []; }],
      ['a non-AWS provider', (d: CloudConnectionDoc) => { d.provider = 'gcp'; }],
      ['no AWS binding', (d: CloudConnectionDoc) => { delete d.aws; }],
    ])('refuses %s with identity-binding-invalid before any request', async (_label, mutate) => {
      const doc = fixture(); mutate(doc);
      await expect(sdkWith().inventory(doc)).rejects.toMatchObject({ response: { code: 'identity-binding-invalid' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      ['a malformed connection id', (d: CloudConnectionDoc) => { d._id = 'not-a-connection-id'; }],
      ['a region the adapter refuses', (d: CloudConnectionDoc) => { d.regions = ['cn-north-1']; }],
      ['an ExternalId that is too short', (d: CloudConnectionDoc) => { d.aws!.externalId = 'x'; }],
    ])('review round 1, F5: refuses %s before forwarding', async (_label, mutate) => {
      const doc = fixture(); mutate(doc);
      await expect(sdkWith().inventory(doc)).rejects.toMatchObject({ response: { code: 'identity-binding-invalid' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('answers vendor-unconfigured before any request when this process has no vendor role', async () => {
      delete process.env.AWS_VENDOR_ROLE_ARN;
      await expect(sdkWith().inventory(fixture())).rejects.toMatchObject({ status: 503, response: { code: 'vendor-unconfigured' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      ['a non-object', 'text'],
      ['no resources array', { ...inventoryAnswer(), resources: undefined }],
      ['a non-boolean complete', { ...inventoryAnswer(), complete: 'yes' }],
      ['no errors array', { ...inventoryAnswer(), errors: {} }],
      ['no asOf', { ...inventoryAnswer(), asOf: undefined }],
      ['a resource of another account', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], id: 'arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc' }] }],
      ['a resource that is not an EC2 ARN', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], id: `arn:aws:s3:::${customer}:instance/x` }] }],
      ['a resource with a non-boolean spot', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], spot: 'true' }] }],
      ['a resource with a non-string name', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], name: 5 }] }],
      ['a null resource', { ...inventoryAnswer(), resources: [null] }],
      ['an error row without a code', { ...inventoryAnswer(), errors: [{ scope: 'eu-west-1' }] }],
      // review round 1, F2: account substring tricks, other regions, location mismatch, bad timestamp, unknown codes
      ['a malformed ARN that only contains the account', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], id: `arn:aws:ec2:eu-west-1:x:${customer}:instance/i-123abc` }] }],
      ['a resource in an unconfigured region', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], id: `arn:aws:ec2:us-east-1:${customer}:instance/i-123abc`, location: 'us-east-1' }] }],
      ['a location that differs from the ARN region', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], location: 'us-east-1' }] }],
      ['an instance id that is not canonical', { ...inventoryAnswer(), resources: [{ ...inventoryAnswer().resources[0], id: `arn:aws:ec2:eu-west-1:${customer}:instance/vol-123` }] }],
      ['an asOf that is not an instant', { ...inventoryAnswer(), asOf: 'yesterday' }],
      ['an asOf on an impossible date', { ...inventoryAnswer(), asOf: '2026-02-30T00:00:00.000Z' }],
      ['an error for an unconfigured region', { ...inventoryAnswer(), complete: false, errors: [{ scope: 'us-east-1', code: 'permission-denied' }] }],
      ['an unknown error code', { ...inventoryAnswer(), complete: false, errors: [{ scope: 'eu-west-1', code: 'sensitive-provider-text' }] }],
      ['complete with errors', { ...inventoryAnswer(), complete: true, errors: [{ scope: 'eu-west-1', code: 'permission-denied' }] }],
      ['incomplete without errors', { ...inventoryAnswer(), complete: false }],
    ])('refuses an answer with %s as aws-adapter-unavailable', async (_label, body) => {
      fetchImpl.mockResolvedValue(reply(200, body));
      await expect(sdkWith().inventory(fixture())).rejects.toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
    });

    it('returns only the contract fields of a well-formed answer', async () => {
      fetchImpl.mockResolvedValue(reply(200, { ...inventoryAnswer(), extra: 'x', resources: [{ ...inventoryAnswer().resources[0], secret: 'x' }] }));
      expect(await sdkWith().inventory(fixture())).toEqual(inventoryAnswer());
    });
  });

  describe('vm', () => {
    it('sends sessionPolicy null for the minimal binding', async () => {
      fetchImpl.mockResolvedValue(reply(200, vmAnswer()));
      await sdkWith().vm(fixture(), resourceId);
      const { url, body } = sent();
      expect(url).toBe('http://aws-adapter:8080/v1/read/vm');
      expect(body).toEqual({ resourceId, sessionPolicy: null, binding: { connectionId: fixture()._id, accountId: customer, regions: ['eu-west-1'],
        roleArn: fixture().aws!.roleArn, externalId: 'random-connection-external-id', vendorPrincipal: vendor } });
      expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
    });

    it('sends the control role, its externalId and a read-only session policy for a verified control binding', async () => {
      const doc = controlled();
      fetchImpl.mockResolvedValue(reply(200, vmAnswer()));
      await sdkWith().vm(doc, resourceId);
      const { body } = sent();
      expect(body.binding).toMatchObject({ roleArn: doc.aws!.control!.roleArn, externalId: doc.aws!.control!.externalId, accountId: customer, connectionId: doc._id });
      expect(typeof body.sessionPolicy).toBe('string');
      const policy = JSON.parse(body.sessionPolicy);
      const actions = policy.Statement.flatMap((row: { Action: string[] }) => row.Action);
      expect(actions.sort()).toEqual(['ec2:DescribeInstanceAttribute', 'ec2:DescribeInstanceTypes', 'ec2:DescribeInstances', 'ec2:DescribeSpotInstanceRequests']);
      expect(JSON.stringify(policy)).not.toMatch(/StartInstances|StopInstances|CreateTags|ce:|iam:/);
    });

    it.each(['account', 'external-id', 'nonce', 'verification-date'] as const)('refuses an invalid verified %s with control-not-verified before any request', async invalid => {
      const doc = controlled();
      if (invalid === 'account') doc.aws!.control!.roleArn = doc.aws!.control!.roleArn.replace(customer, '111111111111');
      if (invalid === 'external-id') doc.aws!.control!.externalId = 'invalid';
      if (invalid === 'nonce') doc.aws!.ownershipNonce = 'n' + 'c'.repeat(24);
      if (invalid === 'verification-date') doc.aws!.control!.verifiedAt = new Date(NaN);
      await expect(sdkWith().vm(doc, resourceId)).rejects.toMatchObject({ response: { code: 'control-not-verified' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      'arn:aws:ec2:eu-west-1:111111111111:instance/i-123abc',
      `arn:aws:ec2:us-east-1:${customer}:instance/i-123abc`,
      'https://attacker.test/i-123abc',
    ])('refuses foreign or noncanonical resource %s before any request', async id => {
      await expect(sdkWith().vm(fixture(), id)).rejects.toMatchObject({ status: 400 });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses a substituted account with identity-binding-invalid before any request', async () => {
      const doc = fixture(); doc.aws!.roleArn = doc.aws!.roleArn.replace(customer, '111111111111');
      await expect(sdkWith().vm(doc, resourceId)).rejects.toMatchObject({ response: { code: 'identity-binding-invalid' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      ['a different region', vmAnswer({ region: 'us-east-1' })],
      ['a different instance id', vmAnswer({ instance: { ...vmAnswer().instance, instanceId: 'i-999999' } })],
    ])('refuses an answer for %s as aws-adapter-unavailable', async (_label, body) => {
      fetchImpl.mockResolvedValue(reply(200, body));
      await expect(sdkWith().vm(fixture(), resourceId)).rejects.toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
    });

    it.each([
      ['a non-object', 'text'],
      ['no instance', { region: 'eu-west-1', localStorage: null, powerFacts: null }],
      ['a numeric instance type', vmAnswer({ instance: { ...vmAnswer().instance, instanceType: 5 as never } })],
      ['an unknown localStorage word', vmAnswer({ localStorage: 'maybe' as never })],
      ['an unknown spot request state', vmAnswer({ powerFacts: { spotRequestType: 'persistent', spotRequestState: 'sensitive-state', stopProtection: 'disabled' } })],
      ['missing power facts', { ...vmAnswer(), powerFacts: undefined }],
    ])('refuses an answer with %s as aws-adapter-unavailable', async (_label, body) => {
      fetchImpl.mockResolvedValue(reply(200, body));
      const failure = await sdkWith().vm(fixture(), resourceId).catch(e => e);
      expect(failure).toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
      expect(JSON.stringify(failure.getResponse())).not.toContain('sensitive-state');
    });

    // The adapter result must equal what the TypeScript path returns for the same AWS facts (only asOf is a clock reading).
    describe('equals the TypeScript path for the same AWS facts', () => {
      const request = { SpotInstanceRequestId: 'sir-123abc', InstanceId: 'i-123abc', Type: 'persistent', State: 'active' };
      const cases: Array<{ label: string; doc: () => CloudConnectionDoc; instance: Record<string, unknown>; types?: unknown; attr?: unknown; spot?: unknown; adapter: AwsAdapterVmV1 }> = [
        { label: 'a spot EBS box with every observation', doc: controlled,
          instance: { InstanceId: 'i-123abc', InstanceType: 't3.micro', RootDeviceType: 'ebs', InstanceLifecycle: 'spot', SpotInstanceRequestId: 'sir-123abc', State: { Name: 'running' }, Tags: [{ Key: 'Name', Value: 'safe-name' }] },
          types: { InstanceTypes: [{ InstanceType: 't3.micro', InstanceStorageSupported: false }] }, attr: { InstanceId: 'i-123abc', DisableApiStop: { Value: false } }, spot: { SpotInstanceRequests: [request] },
          adapter: vmAnswer() },
        { label: 'a spot EBS box whose request and protection are unobserved', doc: fixture,
          instance: { InstanceId: 'i-123abc', InstanceType: 'm7i.large', RootDeviceType: 'ebs', InstanceLifecycle: 'spot', State: { Name: 'stopped' } },
          types: { InstanceTypes: [{ InstanceType: 'm7i.large' }] }, attr: undefined,
          adapter: vmAnswer({ instance: { instanceId: 'i-123abc', name: null, state: 'stopped', instanceType: 'm7i.large', instanceLifecycle: 'spot', rootDeviceType: 'ebs' }, localStorage: null,
            powerFacts: { spotRequestType: 'unknown', spotRequestState: 'unknown', stopProtection: 'unknown' } }) },
        { label: 'an instance-store box with no tags and no type', doc: fixture,
          instance: { InstanceId: 'i-123abc', RootDeviceType: 'instance-store', State: { Name: 'running' } },
          adapter: vmAnswer({ instance: { instanceId: 'i-123abc', name: null, state: 'running', instanceType: null, instanceLifecycle: null, rootDeviceType: 'instance-store' }, localStorage: null, powerFacts: null }) },
        { label: 'a box with unknown state and root device, and an invalid instance type', doc: fixture,
          instance: { InstanceId: 'i-123abc', InstanceType: 'invalid/type', State: { Name: 'weird' }, Tags: [{ Key: 'Name', Value: 'bad\nname' }] },
          adapter: vmAnswer({ instance: { instanceId: 'i-123abc', name: 'bad\nname', state: 'weird', instanceType: 'invalid/type', instanceLifecycle: null, rootDeviceType: null }, localStorage: null, powerFacts: null }) },
        { label: 'an on-demand EBS box with present local storage', doc: fixture,
          instance: { InstanceId: 'i-123abc', InstanceType: 'm5d.large', RootDeviceType: 'ebs', State: { Name: 'running' }, Tags: [{ Key: 'Name', Value: 'od' }] },
          types: { InstanceTypes: [{ InstanceType: 'm5d.large', InstanceStorageSupported: true }] },
          adapter: vmAnswer({ instance: { instanceId: 'i-123abc', name: 'od', state: 'running', instanceType: 'm5d.large', instanceLifecycle: null, rootDeviceType: 'ebs' }, localStorage: 'present', powerFacts: null }) },
      ];
      it.each(cases)('$label', async ({ doc, instance, types, attr, spot, adapter }) => {
        ec2.mockImplementation((async (command: unknown) => {
          if (command instanceof DescribeInstancesCommand) return { Reservations: [{ OwnerId: customer, Instances: [instance] }] };
          if (command instanceof DescribeInstanceTypesCommand) return types;
          if (command instanceof DescribeInstanceAttributeCommand) return attr;
          if (command instanceof DescribeSpotInstanceRequestsCommand) return spot;
          throw new Error('Unexpected EC2 request');
        }) as never);
        sts.mockImplementation((async (command: unknown) => {
          if (command instanceof GetCallerIdentityCommand) return ++identities === 1
            ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' }
            : { Account: customer, Arn: `arn:aws:sts::${customer}:assumed-role/${doc().aws!.control ? `spot-control-${doc()._id}` : 'customer-inventory'}/test` };
          if (command instanceof AssumeRoleCommand) return { Credentials: credentials };
          throw new Error('Unexpected STS command');
        }) as never);
        const viaSdk = await sdkWith({}).vm(doc(), resourceId);
        expect(sts).toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();

        fetchImpl.mockResolvedValue(reply(200, adapter));
        const viaAdapter = await sdkWith().vm(doc(), resourceId);
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        const { asOf: sdkAsOf, ...sdkFields } = viaSdk, { asOf: adapterAsOf, ...adapterFields } = viaAdapter;
        expect(typeof sdkAsOf).toBe('string'); expect(typeof adapterAsOf).toBe('string');
        expect(adapterFields).toEqual(sdkFields);
      });
    });
  });

  describe('switch', () => {
    it.each([
      ['capabilities are empty', { ...ADAPTER_ENV, AWS_ADAPTER_CAPABILITIES: '' }],
      ['capabilities are unset', { AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL }],
      ['an unknown capability word is present', { ...ADAPTER_ENV, AWS_ADAPTER_CAPABILITIES: 'read,bogus' }],
      ['only another capability is on', { ...ADAPTER_ENV, AWS_ADAPTER_CAPABILITIES: 'cost' }],
    ])('runs the TypeScript path when %s', async (_label, env) => {
      const sdk = sdkWith(env);
      expect(await sdk.inventory(fixture())).toMatchObject({ complete: true, resources: [], errors: [] });
      identities = 0;
      ec2.mockResolvedValue({ Reservations: [{ OwnerId: customer, Instances: [{ InstanceId: 'i-123abc' }] }] } as never);
      expect(await sdk.vm(fixture(), resourceId)).toMatchObject({ id: resourceId });
      expect(sts).toHaveBeenCalled(); expect(ec2).toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe('adapter refusals surface as the same exceptions as the TypeScript path', () => {
    const summary = (e: unknown) => ({ status: (e as { status: number }).status, response: (e as { getResponse(): unknown }).getResponse() });

    it('identity-binding-invalid answers 403 with the same body', async () => {
      const doc = fixture(); doc.scopeId = '111111111111';
      const viaSdk = await sdkWith({}).inventory(doc).catch(e => e);
      fetchImpl.mockResolvedValue(reply(403, { code: 'identity-binding-invalid', message: 'AWS connection identity does not match its configured trust' }));
      const viaAdapter = await sdkWith().inventory(fixture()).catch(e => e);
      expect(summary(viaAdapter)).toEqual(summary(viaSdk));
      expect(viaAdapter.status).toBe(403);
    });

    it('vm-not-found answers 404 with the same body', async () => {
      const viaSdk = await sdkWith({}).vm(fixture(), resourceId).catch(e => e); // the default EC2 fake returns no reservation
      fetchImpl.mockResolvedValue(reply(404, { code: 'vm-not-found', message: 'VM not found in this connection' }));
      const viaAdapter = await sdkWith().vm(fixture(), resourceId).catch(e => e);
      expect(summary(viaAdapter)).toEqual(summary(viaSdk));
      expect(viaAdapter.status).toBe(404);
    });

    it('provider-unavailable answers 503 with the same body', async () => {
      ec2.mockRejectedValue(Object.assign(new Error('sensitive-provider-response'), { name: 'TimeoutError' }));
      const viaSdk = await sdkWith({}).vm(fixture(), resourceId).catch(e => e);
      fetchImpl.mockResolvedValue(reply(503, { code: 'provider-unavailable', message: 'AWS could not return fresh VM details' }));
      const viaAdapter = await sdkWith().vm(fixture(), resourceId).catch(e => e);
      expect(summary(viaAdapter)).toEqual(summary(viaSdk));
      expect(viaAdapter.status).toBe(503);
    });

    it('permission-denied answers 403', async () => {
      fetchImpl.mockResolvedValue(reply(403, { code: 'permission-denied', message: 'AWS rejected this VM read' }));
      await expect(sdkWith().vm(fixture(), resourceId)).rejects.toMatchObject({ status: 403, response: { code: 'permission-denied' } });
    });

    it('an unreachable adapter answers aws-adapter-unavailable and never the credential', async () => {
      fetchImpl.mockRejectedValue(new Error(`connect ECONNREFUSED ${CREDENTIAL}`));
      const failure = await sdkWith().inventory(fixture()).catch(e => e);
      expect(failure).toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
      expect(JSON.stringify(failure.getResponse())).not.toContain(CREDENTIAL);
      expect(sts).not.toHaveBeenCalled();
    });
  });
});
