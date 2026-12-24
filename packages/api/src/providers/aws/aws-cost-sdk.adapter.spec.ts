import { STSClient } from '@aws-sdk/client-sts';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import type { CloudCostBudget } from '../../org/mt-cloud-connections/cloud-cost-budget.repo';
import { AwsCostSdk } from './aws-cost-sdk';
import { AwsDispatchNotSent, isAdapterUnavailable, type AwsAdapterClient } from './aws-adapter-client';
import type { AwsRoute } from './aws-control-sdk';

// Slice 3 of design/AWS-CSHARP-ADAPTER-PLAN.md: a cost reservation pinned to `csharp` sends the billing trust check and the
// paid query to the adapter as prepare → fence → dispatch. The TypeScript path (aws-cost-sdk.spec.ts) runs unchanged for
// `node` reservations. Every check today's code runs before the send still runs here first, before any adapter call.
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime', account = '987654321098', id = 'cc' + 'b'.repeat(24), nonce = 'n' + 'a'.repeat(24);
const window = { start: '2026-11-01', endExclusive: '2026-11-06' };
const CREDENTIAL = 'x'.repeat(40), TOKEN = 'MTc2NDE1MTIwMDAwMA.ZGlnZXN0.bWFj';
const route: AwsRoute = { path: 'csharp', orgId: 'o1', recordId: 'c'.repeat(32) };
const billingRole = `arn:aws:iam::${account}:role/spot-billing-${id}`;
const fixture = (status: 'prepared' | 'trust-verified' = 'trust-verified'): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', name: 'AWS', scopeId: account, regions: ['eu-west-1'], generation: 2,
  status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${account}:role/inventory`, externalId: 'inventory-trust', vendorPrincipal: vendor, ownershipNonce: nonce,
    billing: { roleArn: billingRole, externalId: 'f'.repeat(64), ownershipNonce: nonce, status, preparedAt: new Date(), preparedBy: 'owner', trustVerifiedAt: status === 'trust-verified' ? new Date() : null } } });
const budget = (over: Partial<CloudCostBudget> = {}): CloudCostBudget => ({ _id: 'budget:' + 'a'.repeat(32), orgId: 'o1', connectionId: id, generation: 2, accountId: account, ownershipNonce: nonce,
  approvedBy: 'owner', authorizationHash: 'd'.repeat(64), maxRequests: 1, consumed: 1, dispatchFence: 0, expiresAt: new Date(Date.now() + 60_000), status: 'active',
  pricingScope: 'primary-billing-view', requestPriceUsd: '0.01', ...over });
const binding = { connectionId: id, accountId: account, regions: ['eu-west-1'], roleArn: billingRole, externalId: 'f'.repeat(64), vendorPrincipal: vendor };
const response = { ResultsByTime: [{ TimePeriod: { Start: window.start, End: window.endExclusive }, Total: { UnblendedCost: { Amount: '12.34', Unit: 'USD' } }, Groups: [], Estimated: true }], GroupDefinitions: [] };

type Call = { path: string; body: Record<string, unknown> };
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

function harness(sdk: AwsCostSdk, answers: Record<string, () => Response | Promise<Response>>, events: string[], capabilities = 'cost') {
  const calls: Call[] = [];
  const client = (sdk as unknown as { adapter: AwsAdapterClient }).adapter;
  client.env = { AWS_ADAPTER_CAPABILITIES: capabilities, AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_ADAPTER_URL: 'http://aws-adapter:8080' };
  client.fetchImpl = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace('http://aws-adapter:8080', '');
    calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    events.push(path);
    const answer = answers[path];
    if (!answer) throw new Error('unexpected adapter call ' + path);
    return answer();
  }) as unknown as typeof fetch;
  return calls;
}
const prepared = () => () => reply(200, { token: TOKEN, preparedAt: new Date().toISOString() });
const dispatched = (body: unknown, status = 200) => () => reply(status, body);
const codeOf = (e: unknown) => (e as { getResponse?: () => { code?: string } }).getResponse?.()?.code;

describe('AWS cost through the C# adapter (pinned csharp reservations)', () => {
  const saved = [process.env.AWS_VENDOR_ROLE_ARN, process.env.AWS_COST_ENABLED];
  let sts: jest.SpyInstance, ce: jest.SpyInstance;
  beforeEach(() => {
    process.env.AWS_VENDOR_ROLE_ARN = vendor; process.env.AWS_COST_ENABLED = 'true';
    // The TypeScript path must never run for a csharp reservation: any SDK call fails the test.
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => { throw new Error('STS must not be called'); }) as never);
    ce = jest.spyOn(CostExplorerClient.prototype, 'send').mockImplementation((async () => { throw new Error('Cost Explorer must not be called'); }) as never);
  });
  afterEach(() => {
    expect(sts).not.toHaveBeenCalled(); expect(ce).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    ['AWS_VENDOR_ROLE_ARN', 'AWS_COST_ENABLED'].forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  });

  it('pins new reservations by the cost switch alone', () => {
    const sdk = new AwsCostSdk(), events: string[] = [];
    harness(sdk, {}, events, 'cost'); expect(sdk.path()).toBe('csharp');
    harness(sdk, {}, events, 'read,control'); expect(sdk.path()).toBe('node');
    harness(sdk, {}, events, 'cost,bogus'); expect(sdk.path()).toBe('node'); // an unknown word fails closed
  });

  describe('billing trust check', () => {
    it('sends the separate billing binding and its nonce, and accepts only verified: true', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      const calls = harness(sdk, { '/v1/cost/trust/verify': () => reply(200, { verified: true }) }, events);
      await sdk.verifyTrust(fixture('prepared'));
      expect(calls).toEqual([{ path: '/v1/cost/trust/verify', body: { binding, nonce } }]);
    });

    it('refuses an answer that does not say exactly verified: true', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/trust/verify': () => reply(200, { verified: 'true' }) }, events);
      expect(isAdapterUnavailable(await sdk.verifyTrust(fixture('prepared')).catch(e => e))).toBe(true);
    });

    it('re-raises the adapter refusal with the same code as today', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/trust/verify': () => reply(403, { code: 'billing-trust-unverified', message: 'A separate active AWS billing trust binding is required.' }) }, events);
      const error = await sdk.verifyTrust(fixture('prepared')).catch(e => e);
      expect(codeOf(error)).toBe('billing-trust-unverified');
    });

    it('refuses a binding that is not prepared before any adapter call', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, {}, events);
      expect(codeOf(await sdk.verifyTrust(fixture('trust-verified')).catch(e => e))).toBe('billing-trust-unverified');
      expect(events).toEqual([]);
    });
  });

  describe('paid query', () => {
    it('runs prepare, then the fence, then dispatch as the very next action, and judges the response with the snapshot rule', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      const calls = harness(sdk, { '/v1/cost/query/prepare': prepared(), '/v1/cost/query/dispatch': dispatched({ outcome: 'accepted', reason: null, response }) }, events);
      const snapshot = await sdk.query(fixture(), budget(), window, async () => { events.push('fence'); }, route);
      expect(snapshot).toMatchObject({ status: 'available', code: 'tagged-slice-coverage-unverified', amount: '12.34', currency: 'USD', estimated: true, accountId: account, window });
      expect(events).toEqual(['/v1/cost/query/prepare', 'fence', '/v1/cost/query/dispatch']);
      const [prepare, dispatch] = calls;
      expect(prepare.body).toEqual({ binding, nonce, window, dispatch: { orgId: 'o1', recordId: 'c'.repeat(32), phase: 'cost' }, generation: '2' });
      expect(dispatch.body).toEqual({ ...prepare.body, token: TOKEN });
    });

    it('records an incomplete accepted response as unavailable, never as an amount', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/query/prepare': prepared(), '/v1/cost/query/dispatch': dispatched({ outcome: 'accepted', reason: null, response: { ...response, NextPageToken: 'present' } }) }, events);
      expect(await sdk.query(fixture(), budget(), window, async () => undefined, route)).toMatchObject({ status: 'unavailable', amount: null, code: 'cost-response-incomplete' });
    });

    it.each([
      ['the switch is off', () => { process.env.AWS_COST_ENABLED = 'false'; }, budget()],
      ['the budget belongs to another generation', () => undefined, budget({ generation: 3 })],
      ['the budget is revoked', () => undefined, budget({ status: 'revoked' })],
      ['the budget expired', () => undefined, budget({ expiresAt: new Date(Date.now() - 1) })],
      ['the budget names another nonce', () => undefined, budget({ ownershipNonce: 'n' + 'b'.repeat(24) })],
    ])('refuses before any adapter call when %s', async (_name, arrange, theBudget) => {
      const sdk = new AwsCostSdk(), events: string[] = [], fence = jest.fn();
      harness(sdk, {}, events); arrange();
      await expect(sdk.query(fixture(), theBudget, window, fence, route)).rejects.toThrow();
      expect(events).toEqual([]); expect(fence).not.toHaveBeenCalled();
    });

    it('refuses a window that has not elapsed before any adapter call', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [], fence = jest.fn();
      harness(sdk, {}, events);
      const today = new Date().toISOString().slice(0, 10), next = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const open = { start: today.slice(0, 8) + '01', endExclusive: next };
      await expect(sdk.query(fixture(), budget(), open, fence, route)).rejects.toThrow();
      expect(events).toEqual([]); expect(fence).not.toHaveBeenCalled();
    });

    it.each([
      ['an unreachable adapter', () => { throw new TypeError('fetch failed'); }],
      ['a binding refusal', () => reply(403, { code: 'billing-trust-unverified', message: 'A separate active AWS billing trust binding is required.' })],
      ['a prepare answer with an extra-shaped token', () => reply(200, { token: 'not a token', preparedAt: new Date().toISOString() })],
      ['a prepare answer with a bad instant', () => reply(200, { token: TOKEN, preparedAt: '2026-11-06' })],
    ])('never fences after %s at prepare', async (_name, answer) => {
      const sdk = new AwsCostSdk(), events: string[] = [], fence = jest.fn();
      harness(sdk, { '/v1/cost/query/prepare': answer }, events);
      await expect(sdk.query(fixture(), budget(), window, fence, route)).rejects.toThrow();
      expect(fence).not.toHaveBeenCalled(); expect(events).toEqual(['/v1/cost/query/prepare']);
    });

    it('re-checks the switch after prepare and never fences when it was turned off', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [], fence = jest.fn();
      harness(sdk, { '/v1/cost/query/prepare': () => { process.env.AWS_COST_ENABLED = 'false'; return prepared()(); } }, events);
      await expect(sdk.query(fixture(), budget(), window, fence, route)).rejects.toThrow('disabled before dispatch');
      expect(fence).not.toHaveBeenCalled(); expect(events).toEqual(['/v1/cost/query/prepare']);
    });

    it('never dispatches when the fence refuses', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/query/prepare': prepared() }, events);
      await expect(sdk.query(fixture(), budget(), window, async () => { throw new Error('revoked'); }, route)).rejects.toThrow('revoked');
      expect(events).toEqual(['/v1/cost/query/prepare']);
    });

    it('an explicit not-sent answer is the only answer that proves nothing was billed', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/query/prepare': prepared(), '/v1/cost/query/dispatch': dispatched({ outcome: 'not-sent', reason: 'facts-changed', response: null }) }, events);
      const error = await sdk.query(fixture(), budget(), window, async () => undefined, route).catch(e => e);
      expect(error).toBeInstanceOf(AwsDispatchNotSent); expect((error as AwsDispatchNotSent).reason).toBe('facts-changed');
    });

    it('a definite AWS refusal is cost-forbidden', async () => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/query/prepare': prepared(), '/v1/cost/query/dispatch': dispatched({ outcome: 'rejected', reason: 'cost-forbidden', response: null }) }, events);
      expect(codeOf(await sdk.query(fixture(), budget(), window, async () => undefined, route).catch(e => e))).toBe('cost-forbidden');
    });

    it.each([
      ['outcome-unknown', dispatched({ outcome: 'outcome-unknown', reason: 'cost-query-outcome-unknown', response: null })],
      ['duplicate-dispatch', dispatched({ outcome: 'duplicate-dispatch', reason: null, response: null })],
      ['observed (a cost query has no already-desired state)', dispatched({ outcome: 'observed', reason: null, response })],
      ['accepted without a response', dispatched({ outcome: 'accepted', reason: null, response: null })],
      ['accepted with an array response', dispatched({ outcome: 'accepted', reason: null, response: [response] })],
      ['an unknown outcome word', dispatched({ outcome: 'billed', reason: null, response })],
      ['a non-200 answer', dispatched({ code: 'unauthenticated', message: 'x' }, 401)],
      ['an unreadable body', () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }) as unknown as Response],
      ['a transport failure after the request was opened', () => { throw new TypeError('socket hang up'); }],
    ])('treats %s as outcome-unknown', async (_name, answer) => {
      const sdk = new AwsCostSdk(), events: string[] = [];
      harness(sdk, { '/v1/cost/query/prepare': prepared(), '/v1/cost/query/dispatch': answer }, events);
      const error = await sdk.query(fixture(), budget(), window, async () => undefined, route).catch(e => e);
      expect(error).not.toBeInstanceOf(AwsDispatchNotSent);
      expect(codeOf(error)).toBe('cost-query-outcome-unknown');
    });
  });
});
