import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import type { CloudCostBudget } from '../../org/mt-cloud-connections/cloud-cost-budget.repo';
import { AwsCostSdk } from './aws-cost-sdk';
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime', account = '987654321098', id = 'cc' + 'b'.repeat(24), nonce = 'n' + 'a'.repeat(24);
const window = { start: '2026-11-01', endExclusive: '2026-11-06' };
const fixture = (): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', name: 'AWS', scopeId: account, regions: ['eu-west-1'], generation: 2,
  status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${account}:role/inventory`, externalId: 'inventory-trust', vendorPrincipal: vendor, ownershipNonce: nonce,
    billing: { roleArn: `arn:aws:iam::${account}:role/spot-billing-${id}`, externalId: 'f'.repeat(64), ownershipNonce: nonce, status: 'trust-verified', preparedAt: new Date(), preparedBy: 'owner', trustVerifiedAt: new Date() } } });
const budget = (): CloudCostBudget => ({ _id: 'budget:' + 'a'.repeat(32), orgId: 'o1', connectionId: id, generation: 2, accountId: account, ownershipNonce: nonce,
  approvedBy: 'owner', authorizationHash: 'd'.repeat(64), maxRequests: 1, consumed: 1, dispatchFence: 0, expiresAt: new Date(Date.now() + 60_000), status: 'active', pricingScope: 'primary-billing-view', requestPriceUsd: '0.01' });
describe('billed Cost Explorer transport — all SDK I/O mocked', () => {
  const saved = [process.env.AWS_VENDOR_ROLE_ARN, process.env.AWS_COST_ENABLED];
  let sts: jest.SpyInstance, ce: jest.SpyInstance, identities: number, response: unknown, failure: unknown;
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-06T12:00:00Z'));
    process.env.AWS_VENDOR_ROLE_ARN = vendor; process.env.AWS_COST_ENABLED = 'true'; identities = 0; failure = undefined;
    response = { ResultsByTime: [{ TimePeriod: { Start: window.start, End: window.endExclusive }, Total: { UnblendedCost: { Amount: '12.34000000000001', Unit: 'USD' } }, Estimated: true }] };
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof GetCallerIdentityCommand) return ++identities === 1 ? { Account: '123456789012', Arn: 'arn:aws:sts::123456789012:assumed-role/vendor-runtime/test' } : { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/spot-billing-${id}/test` };
      if (command instanceof AssumeRoleCommand) {
        if (command.input.ExternalId !== 'f'.repeat(64)) throw Object.assign(new Error('private trust failure'), { name: 'AccessDenied' });
        return { Credentials: { AccessKeyId: 'fake', SecretAccessKey: 'private-key', SessionToken: 'private-token', Expiration: new Date(Date.now() + 900_000) } };
      }
      throw new Error('Unexpected STS command');
    }) as never);
    ce = jest.spyOn(CostExplorerClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (!(command instanceof GetCostAndUsageCommand)) throw new Error('Unexpected billed API');
      if (failure) throw failure; return response;
    }) as never);
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); ['AWS_VENDOR_ROLE_ARN', 'AWS_COST_ENABLED'].forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); });
  it('sends once after the fence, primary view only, with selected account and both exact tags', async () => {
    const fence = jest.fn(async () => { expect(ce).not.toHaveBeenCalled(); });
    expect(await new AwsCostSdk().query(fixture(), budget(), window, fence)).toMatchObject({ status: 'available', amount: '12.34000000000001', estimated: true, providerDataThrough: null, completeAccountBill: false });
    expect(fence).toHaveBeenCalledTimes(1); expect(ce).toHaveBeenCalledTimes(1);
    const input = (ce.mock.calls[0][0] as GetCostAndUsageCommand).input;
    expect(input.BillingViewArn).toBe(`arn:aws:billing::${account}:billingview/primary`);
    expect(input.Filter).toEqual({ And: [{ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [account] } }, { Tags: { Key: 'managedBy', Values: ['spot-gatekeeper'], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] } }, { Tags: { Key: 'spotOrg', Values: [nonce], MatchOptions: ['EQUALS', 'CASE_SENSITIVE'] } }] });
    expect(input).not.toHaveProperty('NextPageToken');
    const client = ce.mock.contexts[0] as CostExplorerClient; expect(await client.config.maxAttempts()).toBe(1); expect(await client.config.region()).toBe('us-east-1');
    const assume = sts.mock.calls.find(([c]) => c instanceof AssumeRoleCommand)![0] as AssumeRoleCommand;
    expect(assume.input.RoleArn).toBe(`arn:aws:iam::${account}:role/spot-billing-${id}`);
    const policy = JSON.parse(assume.input.Policy!);
    expect(policy.Statement).toContainEqual({ Effect: 'Allow', Action: ['ce:GetCostAndUsage'], Resource: [`arn:aws:billing::${account}:billingview/primary`] });
    expect(JSON.stringify(policy)).not.toMatch(/ec2:|iam:|ModifyBilling|Update|Create|Delete/);
  });
  it('trust verification tests missing/wrong ExternalId without spending a billed query', async () => {
    const doc = fixture(); doc.aws!.billing!.status = 'prepared'; doc.aws!.billing!.trustVerifiedAt = null;
    await new AwsCostSdk().verifyTrust(doc); expect(sts.mock.calls.filter(([c]) => c instanceof AssumeRoleCommand)).toHaveLength(3); expect(ce).not.toHaveBeenCalled();
  });
  it.each(['false', undefined])('blocks a disabled deployment before AWS: %s', async flag => {
    if (flag === undefined) delete process.env.AWS_COST_ENABLED; else process.env.AWS_COST_ENABLED = flag;
    await expect(new AwsCostSdk().query(fixture(), budget(), window, jest.fn())).rejects.toThrow('disabled'); expect(sts).not.toHaveBeenCalled(); expect(ce).not.toHaveBeenCalled();
  });
  it('does not send if the persisted fence fails', async () => {
    await expect(new AwsCostSdk().query(fixture(), budget(), window, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked'); expect(ce).not.toHaveBeenCalled();
  });
  it('never retries or leaks raw details after a lost paid response', async () => {
    failure = new Error('private network detail'); const error = await new AwsCostSdk().query(fixture(), budget(), window, async () => {}).catch(e => e);
    expect(error.response.code).toBe('cost-query-outcome-unknown'); expect(String(error)).not.toContain('private'); expect(ce).toHaveBeenCalledTimes(1);
  });
  it('distinguishes definite access denial from zero billed cost', async () => {
    failure = Object.assign(new Error('private IAM detail'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }); const error = await new AwsCostSdk().query(fixture(), budget(), window, async () => {}).catch(e => e);
    expect(error.response.code).toBe('cost-forbidden'); expect(String(error)).not.toContain('private'); expect(ce).toHaveBeenCalledTimes(1);
  });
  it('refuses a partial response without fetching a second billed page', async () => {
    response = { ...(response as object), NextPageToken: 'next' };
    expect(await new AwsCostSdk().query(fixture(), budget(), window, async () => {})).toMatchObject({ status: 'unavailable', amount: null }); expect(ce).toHaveBeenCalledTimes(1);
  });
  it.each(['orgId', 'connectionId', 'accountId', 'ownershipNonce'] as const)('rejects a foreign budget field %s before AWS', async key => {
    const grant = budget(); grant[key] = 'foreign'; await expect(new AwsCostSdk().query(fixture(), grant, window, jest.fn())).rejects.toThrow('paid-query authorization'); expect(sts).not.toHaveBeenCalled();
  });
  it('rejects revoked trust, expired budgets and stale connection generations before AWS', async () => {
    const doc = fixture(); doc.aws!.billing!.status = 'revoked'; await expect(new AwsCostSdk().query(doc, budget(), window, jest.fn())).rejects.toThrow('billing trust');
    const expired = budget(); expired.expiresAt = new Date(0); await expect(new AwsCostSdk().query(fixture(), expired, window, jest.fn())).rejects.toThrow('paid-query authorization');
    const stale = budget(); stale.generation = 1; await expect(new AwsCostSdk().query(fixture(), stale, window, jest.fn())).rejects.toThrow('paid-query authorization'); expect(sts).not.toHaveBeenCalled();
  });
  it('rejects a borrowed billing role and mismatched ownership scope before AWS', async () => {
    const doc = fixture(); doc.aws!.billing!.roleArn = 'arn:aws:iam::987654321098:role/other'; await expect(new AwsCostSdk().query(doc, budget(), window, jest.fn())).rejects.toThrow('billing trust');
    doc.aws!.billing!.roleArn = `arn:aws:iam::${account}:role/spot-billing-${id}`; doc.aws!.ownershipNonce = 'n' + 'b'.repeat(24); await expect(new AwsCostSdk().query(doc, budget(), window, jest.fn())).rejects.toThrow('billing trust'); expect(sts).not.toHaveBeenCalled();
  });
  it('refuses a malformed ownership code, and a code whose billing role has the other generation of names, before AWS', async () => {
    for (const code of ['x' + 'a'.repeat(24), 'n' + 'a'.repeat(23), 'i' + 'a'.repeat(24)]) {
      const doc = fixture(); doc.aws!.ownershipNonce = code; doc.aws!.billing!.ownershipNonce = code;
      await expect(new AwsCostSdk().query(doc, { ...budget(), ownershipNonce: code }, window, jest.fn())).rejects.toThrow('billing trust');
      doc.aws!.billing!.status = 'prepared';
      await expect(new AwsCostSdk().verifyTrust(doc)).rejects.toThrow('billing trust');
    }
    expect(sts).not.toHaveBeenCalled(); expect(ce).not.toHaveBeenCalled();
  });
});
