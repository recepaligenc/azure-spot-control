import { STSClient } from '@aws-sdk/client-sts';
import { EC2Client } from '@aws-sdk/client-ec2';
import { AwsControlSdk, AwsPowerWriteRejected, type AwsRoute } from './aws-control-sdk';
import { AwsIntentWriteRejected, AwsScheduleSdk } from './aws-schedule-sdk';
import { AwsDispatchNotSent, type AwsAdapterClient } from './aws-adapter-client';
import { awsScheduleIntent } from './aws-schedule-intent';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';

// Slice 2 of design/AWS-CSHARP-ADAPTER-PLAN.md: a record pinned to `csharp` sends power and intent writes as
// prepare → (guard) → fence → dispatch to the adapter. The TypeScript path (aws-control-sdk.spec.ts,
// aws-schedule-sdk.spec.ts) runs unchanged for `node` records. Plan §5 counter-examples (b), (d), (e) from the API side.
const customer = '987654321098', id = 'cc' + 'b'.repeat(24), nonce = 'n' + 'a'.repeat(24);
const vendor = 'arn:aws:iam::123456789012:role/vendor-runtime', resourceId = `arn:aws:ec2:eu-west-1:${customer}:instance/i-123abc`;
const CREDENTIAL = 'x'.repeat(40);
const route: AwsRoute = { path: 'csharp', orgId: 'o1', recordId: 'a'.repeat(32) };
const fixture = (): CloudConnectionDoc => ({ _id: id, orgId: 'o1', provider: 'aws', name: 'test', scopeId: customer, regions: ['eu-west-1'], generation: 2,
  status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
  aws: { roleArn: `arn:aws:iam::${customer}:role/inventory`, externalId: 'inventory-external-id', vendorPrincipal: vendor, ownershipNonce: nonce,
    control: { status: 'verified', nonce, roleArn: `arn:aws:iam::${customer}:role/spot-control-${id}`, externalId: 'f'.repeat(64), preparedAt: new Date(), preparedBy: 'u1', verifiedAt: new Date() },
    schedule: { status: 'verified', nonce, roleArn: `arn:aws:iam::${customer}:role/spot-schedule-${id}`, externalId: 'e'.repeat(64), preparedAt: new Date(), preparedBy: 'u1', verifiedAt: new Date() } } } as CloudConnectionDoc);

type Call = { path: string; body: Record<string, unknown> };
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
const TOKEN = 'MTc2NDE1MTIwMDAwMA.ZGlnZXN0.bWFj';
const NOW = () => new Date().toISOString();

/** A contract-speaking fake adapter; `answers` maps a path to its next answer (or a thrown transport error). */
function harness<T extends AwsControlSdk | AwsScheduleSdk>(sdk: T, answers: Record<string, () => Response | Promise<Response>>, events: string[]) {
  const calls: Call[] = [];
  const client = (sdk as unknown as { adapter: AwsAdapterClient }).adapter;
  client.env = { AWS_ADAPTER_CAPABILITIES: 'read,control', AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_ADAPTER_URL: 'http://aws-adapter:8080' };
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

describe('AWS control through the C# adapter (pinned csharp records)', () => {
  const saved = [process.env.AWS_VENDOR_ROLE_ARN, process.env.AWS_CONTROL_ENABLED, process.env.AWS_SCHEDULE_ENABLED, process.env.SCHEDULE_HOLIDAYS];
  let sts: jest.SpyInstance, ec2: jest.SpyInstance;
  beforeEach(() => {
    Object.assign(process.env, { AWS_VENDOR_ROLE_ARN: vendor, AWS_CONTROL_ENABLED: 'true', AWS_SCHEDULE_ENABLED: 'true', SCHEDULE_HOLIDAYS: '' });
    // The TypeScript path must never run for a csharp record: any SDK call fails the test.
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => { throw new Error('STS must not be called'); }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockImplementation((async () => { throw new Error('EC2 must not be called'); }) as never);
  });
  afterEach(() => {
    expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    ['AWS_VENDOR_ROLE_ARN', 'AWS_CONTROL_ENABLED', 'AWS_SCHEDULE_ENABLED', 'SCHEDULE_HOLIDAYS'].forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
  });

  const prepared = (over: Record<string, unknown> = {}) => () => reply(200, { token: TOKEN, preparedAt: NOW(), alreadyDesired: false, state: 'running', intentTags: null, ...over });
  const dispatched = (outcome: string, state: string | null = null, reason: string | null = null) => () => reply(200, { outcome, state, reason });

  describe('power', () => {
    it('(d) runs prepare, then the fence, then dispatch as the very next action, with the control binding and one dispatch identity', async () => {
      const events: string[] = [], sdk = new AwsControlSdk();
      const calls = harness(sdk, { '/v1/control/power/prepare': prepared(), '/v1/control/power/dispatch': dispatched('accepted', 'stopping') }, events);
      const result = await sdk.executePower(fixture(), resourceId, 'stop', async () => { events.push('fence'); }, undefined, route);
      expect(result).toEqual({ status: 'accepted', state: 'stopping' });
      expect(events).toEqual(['/v1/control/power/prepare', 'fence', '/v1/control/power/dispatch']);
      const [prepare, dispatch] = calls;
      expect(prepare.body).toEqual({ binding: { connectionId: id, accountId: customer, regions: ['eu-west-1'], roleArn: `arn:aws:iam::${customer}:role/spot-control-${id}`, externalId: 'f'.repeat(64), vendorPrincipal: vendor },
        nonce, resourceId, action: 'stop', intentGuard: false, dispatch: { orgId: 'o1', recordId: 'a'.repeat(32), phase: 'power' }, generation: '2' });
      expect(dispatch.body).toEqual({ ...prepare.body, token: TOKEN });
    });

    it('observes an already-desired box without fencing or dispatching', async () => {
      const events: string[] = [], sdk = new AwsControlSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/power/prepare': prepared({ alreadyDesired: true, state: 'stopped' }) }, events);
      expect(await sdk.executePower(fixture(), resourceId, 'stop', fence, undefined, route)).toEqual({ status: 'observed', state: 'stopped' });
      expect(fence).not.toHaveBeenCalled(); expect(events).toEqual(['/v1/control/power/prepare']);
    });

    it('a prepare refusal keeps its TypeScript code and never reaches the fence', async () => {
      const events: string[] = [], sdk = new AwsControlSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/power/prepare': () => reply(409, { code: 'stop-protection-unverified', message: 'x' }) }, events);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', fence, undefined, route)).rejects.toMatchObject({ status: 409, response: { code: 'stop-protection-unverified' } });
      expect(fence).not.toHaveBeenCalled();
    });

    it.each([
      ['a malformed token', { token: 'not a token' }],
      ['an impossible time', { preparedAt: '2026-02-30T00:00:00.000Z' }],
      ['an unknown state', { state: 'exploded' }],
      ['tags without a guard', { intentTags: [] }],
      ['"already desired" while still running (P-10)', { alreadyDesired: true, state: 'running' }],
      ['"not desired" while already stopped (P-10)', { alreadyDesired: false, state: 'stopped' }],
    ])('a prepare answer with %s is unavailable before the fence', async (_label, over) => {
      const sdk = new AwsControlSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/power/prepare': prepared(over) }, []);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', fence, undefined, route)).rejects.toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
      expect(fence).not.toHaveBeenCalled();
    });

    it('a failed fence never opens the dispatch request', async () => {
      const events: string[] = [], sdk = new AwsControlSdk();
      harness(sdk, { '/v1/control/power/prepare': prepared() }, events);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', async () => { throw new Error('no fence'); }, undefined, route)).rejects.toThrow('no fence');
      expect(events).toEqual(['/v1/control/power/prepare']);
    });

    it.each([
      ['not-sent', dispatched('not-sent', null, 'facts-changed'), AwsDispatchNotSent],
      ['rejected', dispatched('rejected', null, 'provider-rejected'), AwsPowerWriteRejected],
    ])('a %s dispatch answer becomes its own error', async (_label, answer, type) => {
      const sdk = new AwsControlSdk();
      harness(sdk, { '/v1/control/power/prepare': prepared(), '/v1/control/power/dispatch': answer }, []);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', async () => undefined, undefined, route)).rejects.toBeInstanceOf(type);
    });

    it.each([
      ['(e) duplicate-dispatch', dispatched('duplicate-dispatch')],
      ['(b) a lost answer', () => { throw new TypeError('fetch failed'); }],
      ['a 500', () => reply(500, { code: 'adapter-error', message: 'x' })],
      ['a 400 at dispatch', () => reply(400, { code: 'bad-request', message: 'x' })],
      ['an unknown outcome word', dispatched('maybe')],
      ['accepted with a wrong state', dispatched('accepted', 'pending')],
      ['observed with a state other than the desired one (P-10)', dispatched('observed', 'running')],
      ['observed without a state (P-10)', dispatched('observed')],
      ['an unreadable body', () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }) as unknown as Response],
    ])('%s after the fence is power-outcome-unknown, sent once and never retried', async (_label, answer) => {
      const events: string[] = [], sdk = new AwsControlSdk();
      harness(sdk, { '/v1/control/power/prepare': prepared(), '/v1/control/power/dispatch': answer }, events);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', async () => undefined, undefined, route)).rejects.toMatchObject({ status: 503, response: { code: 'power-outcome-unknown' } });
      expect(events.filter(e => e.endsWith('/dispatch'))).toHaveLength(1);
    });

    it('a configuration fault found at dispatch is not-sent: no request is opened (P-11)', async () => {
      const events: string[] = [], sdk = new AwsControlSdk();
      harness(sdk, { '/v1/control/power/prepare': prepared() }, events);
      const client = (sdk as unknown as { adapter: AwsAdapterClient }).adapter;
      const error = await sdk.executePower(fixture(), resourceId, 'stop', async () => { client.env = { ...client.env, AWS_ADAPTER_SERVICE_CREDENTIAL: '' }; }, undefined, route).catch(e => e);
      expect(error).toBeInstanceOf(AwsDispatchNotSent);
      expect((error as AwsDispatchNotSent).reason).toBe('adapter-unconfigured');
      expect(events).toEqual(['/v1/control/power/prepare']);
    });

    it('a scheduled action checks the intent from the prepared tags before the fence', async () => {
      const tz = 'UTC', days = '1,2,3,4,5,6,7';
      const tags = [{ key: 'scheduleEnabled', value: 'true' }, { key: 'openUk', value: '00:00' }, { key: 'closeUk', value: '00:01' }, { key: 'days', value: days }, { key: 'scheduleTz', value: tz }];
      const revision = (awsScheduleIntent(tags.map(t => ({ Key: t.key, Value: t.value })), tz) as { revision: string }).revision;
      const sdk = new AwsControlSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/power/prepare': prepared({ intentTags: [...tags, { key: 'manualOverride', value: 'run' }] }) }, []);
      await expect(sdk.executePower(fixture(), resourceId, 'stop', fence, { revision, fallbackTz: tz }, route)).rejects.toMatchObject({ status: 409, response: { code: 'schedule-intent-changed' } });
      expect(fence).not.toHaveBeenCalled();
    });

    it('verify goes to the adapter with the prepared control binding when the switch is on', async () => {
      const events: string[] = [], sdk = new AwsControlSdk(), doc = fixture();
      doc.aws!.control!.status = 'prepared'; doc.aws!.control!.verifiedAt = null;
      const calls = harness(sdk, { '/v1/control/power/verify': () => reply(200, { verified: true }) }, events);
      await sdk.verifyControl(doc, resourceId);
      expect(calls[0].body).toMatchObject({ nonce, resourceId, binding: { roleArn: `arn:aws:iam::${customer}:role/spot-control-${id}` } });
    });

    it.each([
      ['an empty object', {}], ['verified false', { verified: false }], ['verified as a string', { verified: 'true' }], ['an array', [{ verified: true }]],
    ])('a control verify answer with %s never counts as verified (R4)', async (_label, body) => {
      const sdk = new AwsControlSdk(), doc = fixture();
      doc.aws!.control!.status = 'prepared'; doc.aws!.control!.verifiedAt = null;
      harness(sdk, { '/v1/control/power/verify': () => reply(200, body) }, []);
      await expect(sdk.verifyControl(doc, resourceId)).rejects.toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
    });

    it.each([
      ['an empty object', {}], ['verified false', { verified: false }], ['an array', [{ verified: true }]],
    ])('a schedule verify answer with %s never counts as verified (R4)', async (_label, body) => {
      const sdk = new AwsScheduleSdk(), doc = fixture();
      doc.aws!.schedule!.status = 'prepared'; doc.aws!.schedule!.verifiedAt = null;
      harness(sdk, { '/v1/control/schedule/verify': () => reply(200, body) }, []);
      await expect(sdk.verifySchedule(doc, resourceId)).rejects.toMatchObject({ status: 503, response: { code: 'aws-adapter-unavailable' } });
    });

    it('control without read keeps the TypeScript path (plan §4)', () => {
      const sdk = new AwsControlSdk();
      harness(sdk, {}, []);
      (sdk as unknown as { adapter: AwsAdapterClient }).adapter.env.AWS_ADAPTER_CAPABILITIES = 'control';
      expect(sdk.path()).toBe('node');
      (sdk as unknown as { adapter: AwsAdapterClient }).adapter.env.AWS_ADAPTER_CAPABILITIES = 'read,control';
      expect(sdk.path()).toBe('csharp');
    });
  });

  describe('schedule intent', () => {
    const intentTags = [{ key: 'manualOverride', value: 'none' }];
    const revision = (awsScheduleIntent([{ Key: 'manualOverride', Value: 'none' }], 'UTC') as { revision: string }).revision;
    const value = { kind: 'override' as const, override: 'stop' as const, requestId: 'c'.repeat(32) };
    const intentPrepared = (tags = intentTags) => () => reply(200, { token: TOKEN, preparedAt: NOW(), intentTags: tags });

    it('(d) prepares with the schedule binding, checks the revision, fences, then dispatches the exact patch', async () => {
      const events: string[] = [], sdk = new AwsScheduleSdk();
      const calls = harness(sdk, { '/v1/control/schedule/prepare': intentPrepared(), '/v1/control/schedule/dispatch': dispatched('accepted') }, events);
      const result = await sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', async () => { events.push('fence'); }, route);
      expect(result.status).toBe('accepted');
      expect(events).toEqual(['/v1/control/schedule/prepare', 'fence', '/v1/control/schedule/dispatch']);
      expect(calls[0].body).toMatchObject({ binding: { roleArn: `arn:aws:iam::${customer}:role/spot-schedule-${id}`, externalId: 'e'.repeat(64) },
        patch: { manualOverride: 'stop', manualOverrideUntil: '', manualOverrideMeta: JSON.stringify({ actionId: 'c'.repeat(32), source: 'manual' }) },
        dispatch: { orgId: 'o1', recordId: 'a'.repeat(32), phase: 'intent' } });
      expect(calls[1].body).toEqual({ ...calls[0].body, token: TOKEN });
    });

    it('a changed or ambiguous intent is refused before the fence', async () => {
      for (const tags of [[{ key: 'manualOverride', value: 'run' }], [...intentTags, { key: 'ManualOverride', value: 'none' }]]) {
        const sdk = new AwsScheduleSdk(), fence = jest.fn();
        harness(sdk, { '/v1/control/schedule/prepare': intentPrepared(tags) }, []);
        await expect(sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', fence, route)).rejects.toMatchObject({ status: 409 });
        expect(fence).not.toHaveBeenCalled();
      }
    });

    it('the tag limit refusal keeps its code and never reaches the fence', async () => {
      const sdk = new AwsScheduleSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/schedule/prepare': () => reply(409, { code: 'intent-tag-limit', message: 'x' }) }, []);
      await expect(sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', fence, route)).rejects.toMatchObject({ status: 409, response: { code: 'intent-tag-limit' } });
      expect(fence).not.toHaveBeenCalled();
    });

    it('a prepared tag outside the intent keys is unavailable', async () => {
      const sdk = new AwsScheduleSdk(), fence = jest.fn();
      harness(sdk, { '/v1/control/schedule/prepare': intentPrepared([{ key: 'managedBy', value: 'x' }]) }, []);
      await expect(sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', fence, route)).rejects.toMatchObject({ status: 503 });
      expect(fence).not.toHaveBeenCalled();
    });

    it.each([
      ['not-sent', dispatched('not-sent', null, 'facts-changed'), AwsDispatchNotSent],
      ['rejected', dispatched('rejected'), AwsIntentWriteRejected],
    ])('a %s dispatch answer becomes its own error', async (_label, answer, type) => {
      const sdk = new AwsScheduleSdk();
      harness(sdk, { '/v1/control/schedule/prepare': intentPrepared(), '/v1/control/schedule/dispatch': answer }, []);
      await expect(sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', async () => undefined, route)).rejects.toBeInstanceOf(type);
    });

    it.each([['duplicate-dispatch', dispatched('duplicate-dispatch')], ['a lost answer', () => { throw new TypeError('fetch failed'); }]])(
      '%s is intent-outcome-unknown', async (_label, answer) => {
        const sdk = new AwsScheduleSdk();
        harness(sdk, { '/v1/control/schedule/prepare': intentPrepared(), '/v1/control/schedule/dispatch': answer }, []);
        await expect(sdk.executeIntent(fixture(), resourceId, revision, value, 'UTC', async () => undefined, route)).rejects.toMatchObject({ status: 503, response: { code: 'intent-outcome-unknown' } });
      });

    it('observe follows the pinned path: csharp reads the adapter even with the switch off, node never does', async () => {
      const sdk = new AwsScheduleSdk(), events: string[] = [];
      harness(sdk, { '/v1/control/schedule/observe': () => reply(200, { intentTags, state: 'running', observedAt: '2026-11-26T10:00:00.000Z' }) }, events);
      (sdk as unknown as { adapter: AwsAdapterClient }).adapter.env.AWS_ADAPTER_CAPABILITIES = '';
      const read = await sdk.observe(fixture(), resourceId, 'UTC', 'csharp');
      expect(read).toMatchObject({ state: 'running', observedAt: '2026-11-26T10:00:00.000Z', intent: { status: 'ready', revision } });
      expect(events).toEqual(['/v1/control/schedule/observe']);
    });
  });
});

describe('a node-pinned record stays on TypeScript with the switch on (plan §5 A5)', () => {
  it('executePower without a csharp route never calls the adapter', async () => {
    const saved = process.env.AWS_CONTROL_ENABLED; process.env.AWS_CONTROL_ENABLED = 'true';
    const sdk = new AwsControlSdk(), events: string[] = [];
    harness(sdk, {}, events);
    const sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => { throw new Error('ts-path-reached'); }) as never);
    process.env.AWS_VENDOR_ROLE_ARN = vendor;
    await expect(sdk.executePower(fixture(), resourceId, 'stop', async () => undefined, undefined, { ...route, path: 'node' })).rejects.toThrow();
    expect(sts).toHaveBeenCalled(); expect(events).toEqual([]);
    jest.restoreAllMocks(); if (saved === undefined) delete process.env.AWS_CONTROL_ENABLED; else process.env.AWS_CONTROL_ENABLED = saved;
  });
});
