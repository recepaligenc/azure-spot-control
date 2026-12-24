import { Test } from '@nestjs/testing';
import { Logger, type INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import type { CloudScheduleInputV1, CloudScheduleViewV1 } from '../../contracts/src/cloud-connections';
import { adminOfNewOrg, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';
import { STSClient } from '@aws-sdk/client-sts';
import { EC2Client } from '@aws-sdk/client-ec2';

/**
 * PLAT-P2-016 (slice 2 of design/AWS-CSHARP-ADAPTER-PLAN.md): with AWS_ADAPTER_CAPABILITIES=read,control the REAL
 * AwsControlSdk, AwsScheduleSdk and AwsLiveSdk — none overridden — send schedule-tag and power writes to the adapter as
 * prepare → fence → dispatch. A local fake speaks the adapter contract and simulates one box. Proves through HTTP and real
 * Mongo: the path is pinned on the record (§4), one record's intent and power phases are two dispatch identities (f),
 * `not-sent` releases the lock (§3.3), `duplicate-dispatch` keeps it as outcome-unknown (e), and a csharp record is
 * recovered through the adapter after the switch is turned off (A5).
 */
describe('AWS control through the C# adapter (real SDK classes, contract-speaking fake adapter, real Mongo)', () => {
  const CREDENTIAL = 'e2e-adapter-credential-0123456789abcdef0123';
  const VENDOR = 'arn:aws:iam::987654321098:role/vendor-runtime';
  const ACCOUNT = '123456789012', resourceId = `arn:aws:ec2:eu-west-1:${ACCOUNT}:instance/i-123abc`, nonce = 'n' + 'a'.repeat(24);
  const ENV_KEYS = ['AWS_ADAPTER_CAPABILITIES', 'AWS_ADAPTER_URL', 'AWS_ADAPTER_SERVICE_CREDENTIAL', 'AWS_VENDOR_ROLE_ARN', 'AWS_CONTROL_ENABLED', 'AWS_SCHEDULE_ENABLED', 'SCHEDULE_HOLIDAYS'];
  const saved: Record<string, string | undefined> = {};
  let fake: Server, app: INestApplication, store: OrgStore, actor: Actor, id: string, base: string;

  // The simulated box and the fake's script.
  let tags: Record<string, string>, state: string;
  let seen: Array<{ path: string; body: Record<string, unknown> }>;
  let dispatched: Set<string>;
  let next: Record<string, string | undefined>; // path → forced dispatch outcome
  let refusePrepare: Record<string, string | undefined>; // path → forced 409 refusal code at prepare
  let onDispatch: ((path: string) => void) | undefined; // runs when a dispatch is accepted (A5: flip the switch between phases)
  let verifyAnswer: Record<string, () => [number, unknown]>; // path → verify answer (review R4/R5)
  let down: Set<string>; // paths whose connection is dropped without an answer (adapter unreachable)
  // Tripwire (review round 2): the TypeScript path builds AWS clients from the host's ambient profile. No case here may reach
  // it — every record is pinned to the adapter — and any SDK send fails the run instead of calling AWS.
  let sts: jest.SpyInstance, ec2: jest.SpyInstance;
  const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });
  const intentTags = () => Object.entries(tags).filter(([k]) => ['scheduleEnabled', 'openUk', 'closeUk', 'days', 'scheduleTz', 'manualOverride', 'manualOverrideUntil', 'manualOverrideMeta'].includes(k))
    .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => ({ key, value }));
  const now = () => new Date().toISOString();

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') throw new Error('Run through scripts/e2e.sh');
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => { throw new Error('ambient STS must not be called'); }) as never);
    ec2 = jest.spyOn(EC2Client.prototype, 'send').mockImplementation((async () => { throw new Error('ambient EC2 must not be called'); }) as never);
    fake = createServer(async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
      const path = req.url ?? '';
      seen.push({ path, body });
      if (down.has(path)) { req.socket.destroy(); return; }
      res.setHeader('content-type', 'application/json');
      const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
      if (req.headers['x-adapter-credential'] !== CREDENTIAL) return send(401, { code: 'unauthenticated', message: 'Missing or invalid service credential' });
      const token = 'dG9rZW4.' + randomBytes(6).toString('hex') + '.bWFj';
      const identity = (d: unknown) => { const x = d as { orgId: string; recordId: string; phase: string }; return `${x.orgId}|${x.recordId}|${x.phase}`; };
      switch (path) {
        case '/v1/control/power/verify':
        case '/v1/control/schedule/verify': { const [status, value] = verifyAnswer[path](); return send(status, value); }
        case '/v1/control/schedule/observe': return send(200, { intentTags: intentTags(), state, observedAt: now() });
        case '/v1/control/schedule/prepare':
          if (refusePrepare[path]) { const code = refusePrepare[path]; refusePrepare[path] = undefined; return send(409, { code, message: 'refused' }); }
          return send(200, { token, preparedAt: now(), intentTags: intentTags() });
        case '/v1/control/power/prepare': {
          if (refusePrepare[path]) { const code = refusePrepare[path]; refusePrepare[path] = undefined; return send(409, { code, message: 'refused' }); }
          const desired = body.action === 'start' ? 'running' : 'stopped';
          return send(200, { token, preparedAt: now(), alreadyDesired: state === desired, state, intentTags: body.intentGuard ? intentTags() : null });
        }
        case '/v1/control/schedule/dispatch':
        case '/v1/control/power/dispatch': {
          const key = identity(body.dispatch);
          if (dispatched.has(key)) return send(200, { outcome: 'duplicate-dispatch', state: null, reason: null });
          dispatched.add(key);
          const forced = next[path]; next[path] = undefined;
          if (forced) return send(200, { outcome: forced, state: null, reason: forced === 'not-sent' ? 'facts-changed' : forced === 'rejected' ? 'provider-rejected' : null });
          onDispatch?.(path);
          if (path.includes('schedule')) { tags = { ...tags, ...(body.patch as Record<string, string>) }; return send(200, { outcome: 'accepted', state: null, reason: null }); }
          state = body.action === 'start' ? 'running' : 'stopped';
          return send(200, { outcome: 'accepted', state: body.action === 'start' ? 'pending' : 'stopping', reason: null });
        }
        case '/v1/read/vm':
          return send(200, { region: 'eu-west-1', instance: { instanceId: 'i-123abc', name: 'box', state, instanceType: 'm7i.large', instanceLifecycle: 'spot', rootDeviceType: 'ebs' },
            localStorage: 'absent', powerFacts: { spotRequestType: 'persistent', spotRequestState: state === 'running' ? 'active' : 'disabled', stopProtection: 'disabled' } });
        default: return send(404, { code: 'adapter-error', message: 'unknown route' });
      }
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    Object.assign(process.env, { AWS_ADAPTER_CAPABILITIES: 'read,control', AWS_ADAPTER_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
      AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_VENDOR_ROLE_ARN: VENDOR, AWS_CONTROL_ENABLED: 'true', AWS_SCHEDULE_ENABLED: 'true', SCHEDULE_HOLIDAYS: '' });
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init();
    assertMongoIfRequired(app.get(MongoService).isConnected()); store = app.get(OrgStore);
    await seedUsers(app, ['adapter-control-admin']); actor = await adminOfNewOrg(app, 'adapter-control-admin', 'Adapter control');
  });
  afterAll(async () => {
    expect(sts).not.toHaveBeenCalled(); expect(ec2).not.toHaveBeenCalled();
    sts.mockRestore(); ec2.mockRestore();
    await app?.close(); await new Promise<void>(r => (fake ? fake.close(() => r()) : r()));
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const col = () => store.for(actor.orgId).collection<CloudConnectionDoc>('cloud_connections');
  const commands = () => store.for(actor.orgId).collection<{ _id: string } & Record<string, unknown>>('cloud_power');
  const post = (path: string, data: object) => actor.agent.post(base + path).set('x-csrf-token', actor.csrf).send(data);
  const view = async (): Promise<CloudScheduleViewV1> => (await actor.agent.get(base + '/schedule').query({ resourceId }).expect(200)).body;
  const saveInput = async (): Promise<CloudScheduleInputV1> => {
    const current = await view();
    return { requestId: randomBytes(16).toString('hex'), resourceId, expectedGeneration: 1, expectedCommandVersion: current.commandVersion,
      expectedRevision: current.revision!, acknowledgeComputeCharges: true, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' } };
  };
  const stop = (version: number) => ({ resourceId, requestId: randomBytes(16).toString('hex'), action: 'stop', expectedGeneration: 1, expectedPowerVersion: version, acknowledgeComputeCharges: false });
  const dispatches = () => seen.filter(s => s.path.endsWith('/dispatch')).map(s => s.body.dispatch as { recordId: string; phase: string });

  beforeEach(async () => {
    process.env.AWS_ADAPTER_CAPABILITIES = 'read,control';
    tags = { managedBy: 'spot-gatekeeper', spotOrg: nonce, scheduleEnabled: 'false', scheduleTz: 'Europe/London' }; state = 'running';
    seen = []; dispatched = new Set(); next = {}; refusePrepare = {}; onDispatch = undefined; down = new Set();
    verifyAnswer = { '/v1/control/power/verify': () => [200, { verified: true }], '/v1/control/schedule/verify': () => [200, { verified: true }] };
    await commands().deleteMany({});
    id = 'cc' + randomBytes(12).toString('hex'); base = '/api/mt/cloud-connections/' + id;
    await col().insertOne({ _id: id, orgId: actor.orgId, provider: 'aws', name: 'Adapter control', scopeId: ACCOUNT, regions: ['eu-west-1'], generation: 1,
      status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
      aws: { roleArn: `arn:aws:iam::${ACCOUNT}:role/inventory`, vendorPrincipal: VENDOR, externalId: 'inventory-external-id', ownershipNonce: nonce,
        control: { status: 'verified', nonce, roleArn: `arn:aws:iam::${ACCOUNT}:role/spot-control-${id}`, externalId: 'c'.repeat(64), preparedAt: new Date(), preparedBy: actor.ctx.userId, verifiedAt: new Date() },
        schedule: { status: 'verified', nonce, roleArn: `arn:aws:iam::${ACCOUNT}:role/spot-schedule-${id}`, externalId: 'e'.repeat(64), preparedAt: new Date(), preparedBy: actor.ctx.userId, verifiedAt: new Date() } } } as CloudConnectionDoc);
  });

  it('a schedule save is pinned csharp, prepared and dispatched once with the schedule binding, then observed through the adapter', async () => {
    const input = await saveInput();
    expect((await post('/schedule', input).expect(202)).body.status).toBe('accepted');
    expect(await commands().findOne({ _id: 'req:' + input.requestId })).toMatchObject({ adapterPath: 'csharp', status: 'accepted' });
    expect(seen.map(s => s.path)).toEqual(['/v1/control/schedule/observe', '/v1/control/schedule/observe', '/v1/control/schedule/prepare', '/v1/control/schedule/dispatch']);
    const dispatch = seen[3].body;
    expect(dispatch).toMatchObject({ nonce, resourceId, dispatch: { orgId: actor.orgId, recordId: input.requestId, phase: 'intent' }, generation: '1',
      binding: { roleArn: `arn:aws:iam::${ACCOUNT}:role/spot-schedule-${id}`, externalId: 'e'.repeat(64) } });
    expect(tags).toMatchObject({ scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5' });
    expect((await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200)).body.status).toBe('observed');
  });

  it('(f) a manual stop after a schedule dispatches its intent and power phases as two identities of one record, and is recovered on the adapter after the switch is off', async () => {
    const input = await saveInput(); await post('/schedule', input).expect(202);
    await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200);
    const command = stop(1);
    expect((await post('/power', command).expect(202)).body).toMatchObject({ status: 'accepted', observedState: 'stopping' });
    expect(dispatches().filter(d => d.recordId === command.requestId).map(d => d.phase)).toEqual(['intent', 'power']);
    expect(tags.manualOverride).toBe('stop');
    expect(await commands().findOne({ _id: 'req:' + command.requestId })).toMatchObject({ adapterPath: 'csharp', dispatchPhase: 'power' });

    process.env.AWS_ADAPTER_CAPABILITIES = ''; // switched off: the pinned record still recovers through the adapter
    const before = seen.length;
    expect((await actor.agent.get(base + '/power/' + command.requestId).expect(200)).body).toMatchObject({ status: 'observed', observedState: 'stopped' });
    expect(seen.slice(before).map(s => s.path)).toEqual(expect.arrayContaining(['/v1/control/schedule/observe', '/v1/read/vm']));
  });

  it('an adapter not-sent after the fence records failed dispatch-not-sent, logs its reason and releases the lock', async () => {
    next['/v1/control/power/dispatch'] = 'not-sent';
    const first = stop(0);
    const warn = jest.spyOn(Logger.prototype, 'warn');
    expect((await post('/power', first).expect(202)).body).toMatchObject({ status: 'failed', code: 'dispatch-not-sent' });
    expect(warn).toHaveBeenCalledWith(`aws dispatch not-sent request=${first.requestId} phase=power reason=facts-changed`);
    warn.mockRestore();
    expect(state).toBe('running');
    expect((await post('/power', stop(1)).expect(202)).body.status).toBe('accepted'); // the lock was released
  });

  it('(e) a duplicate-dispatch answer is recorded as outcome-unknown and keeps the lock', async () => {
    const first = stop(0);
    dispatched.add(`${actor.orgId}|${first.requestId}|power`); // the adapter already saw this identity
    expect((await post('/power', first).expect(202)).body).toMatchObject({ status: 'outcome-unknown', code: 'power-outcome-unknown' });
    await post('/power', stop(1)).expect(409);
    expect(state).toBe('running');
  });
  // ─── plan §5 counter-example (i): every §3.3 row leaves the record and the lock in the stated state ───

  /** A schedule is saved and observed first, so a manual stop then writes its intent tag before the power change (two phases). */
  const scheduled = async () => {
    const input = await saveInput(); await post('/schedule', input).expect(202);
    await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200);
  };
  const record = (requestId: string) => commands().findOne({ _id: 'req:' + requestId });

  it('(i) a standalone schedule save whose dispatch is not-sent is failed intent-not-sent, and the next save is not blocked', async () => {
    next['/v1/control/schedule/dispatch'] = 'not-sent';
    const input = await saveInput();
    expect((await post('/schedule', input).expect(202)).body).toMatchObject({ status: 'failed' });
    expect(await record(input.requestId)).toMatchObject({ adapterPath: 'csharp', status: 'failed', code: 'intent-not-sent' });
    expect(tags.scheduleEnabled).toBe('false');
    expect((await post('/schedule', await saveInput()).expect(202)).body.status).toBe('accepted'); // the lock was released
  });

  it('(i) a standalone schedule save whose dispatch is rejected is failed intent-preflight-or-provider-refused, lock released', async () => {
    next['/v1/control/schedule/dispatch'] = 'rejected';
    const input = await saveInput();
    await post('/schedule', input).expect(202);
    expect(await record(input.requestId)).toMatchObject({ status: 'failed', code: 'intent-preflight-or-provider-refused' });
    expect((await post('/schedule', await saveInput()).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a refused power prepare is failed preflight-refused before any fence or dispatch, lock released', async () => {
    refusePrepare['/v1/control/power/prepare'] = 'stop-protection-unverified';
    const first = stop(0);
    const answer = (await post('/power', first)).body as Record<string, unknown>;
    expect(await record(first.requestId)).toMatchObject({ adapterPath: 'csharp', status: 'failed', code: 'preflight-refused' });
    expect(answer).not.toMatchObject({ status: 'accepted' });
    expect(dispatches()).toEqual([]);
    expect((await post('/power', stop(1)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a manual stop whose intent dispatch is not-sent is failed intent-not-sent, nothing changed, lock released', async () => {
    await scheduled();
    next['/v1/control/schedule/dispatch'] = 'not-sent';
    const command = stop(1);
    await post('/power', command).expect(202);
    expect(await record(command.requestId)).toMatchObject({ status: 'failed', code: 'intent-not-sent', dispatchPhase: 'intent' });
    expect(dispatches().filter(d => d.recordId === command.requestId).map(d => d.phase)).toEqual(['intent']);
    expect([tags.manualOverride, state]).toEqual([undefined, 'running']);
    expect((await post('/power', stop(2)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a manual stop whose intent dispatch is rejected is failed intent-provider-rejected, lock released', async () => {
    await scheduled();
    next['/v1/control/schedule/dispatch'] = 'rejected';
    const command = stop(1);
    await post('/power', command).expect(202);
    expect(await record(command.requestId)).toMatchObject({ status: 'failed', code: 'intent-provider-rejected' });
    expect((await post('/power', stop(2)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a manual stop whose power dispatch is not-sent after an accepted intent is failed power-refused-after-intent, lock released', async () => {
    await scheduled();
    next['/v1/control/power/dispatch'] = 'not-sent';
    const command = stop(1);
    await post('/power', command).expect(202);
    expect(await record(command.requestId)).toMatchObject({ status: 'failed', code: 'power-refused-after-intent' });
    expect(dispatches().filter(d => d.recordId === command.requestId).map(d => d.phase)).toEqual(['intent', 'power']);
    expect([tags.manualOverride, state]).toEqual(['stop', 'running']);
    expect((await post('/power', stop(2)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a manual stop whose power prepare is refused after an accepted intent is failed power-refused-after-intent, lock released', async () => {
    await scheduled();
    refusePrepare['/v1/control/power/prepare'] = 'running-request-required';
    const command = stop(1);
    await post('/power', command).expect(202);
    expect(await record(command.requestId)).toMatchObject({ status: 'failed', code: 'power-refused-after-intent' });
    expect(dispatches().filter(d => d.recordId === command.requestId).map(d => d.phase)).toEqual(['intent']);
    expect((await post('/power', stop(2)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a standalone schedule save whose prepare is refused is failed intent-preflight-or-provider-refused, nothing dispatched, lock released', async () => {
    refusePrepare['/v1/control/schedule/prepare'] = 'intent-tag-limit';
    const input = await saveInput();
    await post('/schedule', input);
    expect(await record(input.requestId)).toMatchObject({ status: 'failed', code: 'intent-preflight-or-provider-refused' });
    expect(dispatches()).toEqual([]);
    expect((await post('/schedule', await saveInput()).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a manual stop whose first-phase (intent) prepare is refused is failed preflight-refused, nothing dispatched, lock released', async () => {
    await scheduled();
    refusePrepare['/v1/control/schedule/prepare'] = 'ownership-unverified';
    const command = stop(1);
    await post('/power', command);
    expect(await record(command.requestId)).toMatchObject({ status: 'failed', code: 'preflight-refused' });
    expect(dispatches().filter(d => d.recordId === command.requestId)).toEqual([]);
    expect((await post('/power', stop(2)).expect(202)).body.status).toBe('accepted');
  });

  it('(i) a power dispatch rejected by AWS is failed provider-rejected, lock released', async () => {
    next['/v1/control/power/dispatch'] = 'rejected';
    const first = stop(0);
    await post('/power', first).expect(202);
    expect(await record(first.requestId)).toMatchObject({ status: 'failed', code: 'provider-rejected' });
    expect((await post('/power', stop(1)).expect(202)).body.status).toBe('accepted');
  });

  it('(e) a duplicate answer to the intent dispatch of a manual stop is outcome-unknown and keeps the lock', async () => {
    await scheduled();
    const command = stop(1);
    dispatched.add(`${actor.orgId}|${command.requestId}|intent`);
    expect((await post('/power', command).expect(202)).body.status).toBe('outcome-unknown');
    await post('/power', stop(2)).expect(409);
    expect([tags.manualOverride, state]).toEqual([undefined, 'running']);
  });

  it('(e) a duplicate answer to a standalone schedule dispatch is outcome-unknown and keeps the lock', async () => {
    const input = await saveInput();
    dispatched.add(`${actor.orgId}|${input.requestId}|intent`);
    await post('/schedule', input);
    expect(await record(input.requestId)).toMatchObject({ status: 'outcome-unknown' });
    await post('/schedule', await saveInput()).expect(409);
  });

  // ─── domain pass P-2 (plan §8): an unreachable adapter keeps its own code, never "AWS refused" ───

  it('an adapter unreachable at power prepare is failed aws-adapter-unavailable, nothing fenced, lock released', async () => {
    down.add('/v1/control/power/prepare');
    const first = stop(0);
    expect((await post('/power', first).expect(202)).body).toMatchObject({ status: 'failed', code: 'aws-adapter-unavailable' });
    expect(await record(first.requestId)).toMatchObject({ fencedAt: null });
    down.clear();
    expect((await post('/power', stop(1)).expect(202)).body.status).toBe('accepted');
  });

  it('an adapter unreachable at schedule prepare is failed aws-adapter-unavailable, lock released', async () => {
    down.add('/v1/control/schedule/prepare');
    const input = await saveInput();
    await post('/schedule', input);
    expect(await record(input.requestId)).toMatchObject({ status: 'failed', code: 'aws-adapter-unavailable' });
    down.clear();
    expect((await post('/schedule', await saveInput()).expect(202)).body.status).toBe('accepted');
  });

  it('an adapter unreachable at dispatch, after the fence, is outcome-unknown and keeps the lock', async () => {
    down.add('/v1/control/power/dispatch');
    const first = stop(0);
    expect((await post('/power', first).expect(202)).body).toMatchObject({ status: 'outcome-unknown', code: 'power-outcome-unknown' });
    await post('/power', stop(1)).expect(409);
  });

  // ─── review R4/R5: verifying the control and schedule grants through the adapter with the switch on ───

  const unverify = async (grant: 'control' | 'schedule') => {
    await col().updateOne({ _id: id }, { $set: { [`aws.${grant}.status`]: 'prepared', [`aws.${grant}.verifiedAt`]: null } });
  };
  const verifyGrant = (grant: 'control' | 'schedule') =>
    post(grant === 'control' ? '/control/verify' : '/schedule-access/verify', { expectedGeneration: 1, resourceId, setupApplied: true });

  it.each(['control', 'schedule'] as const)('a %s grant is verified through the adapter with its own binding and promoted', async grant => {
    await unverify(grant);
    await verifyGrant(grant).expect(201);
    const sent = seen.find(s => s.path === `/v1/control/${grant === 'control' ? 'power' : 'schedule'}/verify`)!;
    expect(sent.body).toMatchObject({ nonce, resourceId, binding: { roleArn: `arn:aws:iam::${ACCOUNT}:role/spot-${grant}-${id}`, externalId: grant === 'control' ? 'c'.repeat(64) : 'e'.repeat(64) } });
    expect((await col().findOne({ _id: id }))!.aws![grant]).toMatchObject({ status: 'verified' });
    expect(dispatches()).toEqual([]); // verification never dispatches
  });

  it.each([
    ['control', 'an empty answer', 200, {}], ['control', 'verified false', 200, { verified: false }], ['control', 'a refusal', 403, { code: 'control-permission-unverified', message: 'x' }],
    ['schedule', 'an empty answer', 200, {}], ['schedule', 'verified false', 200, { verified: false }], ['schedule', 'a refusal', 403, { code: 'intent-permission-unverified', message: 'x' }],
  ] as const)('a %s grant answered with %s stays prepared (R4)', async (grant, _label, status, body) => {
    await unverify(grant);
    verifyAnswer[`/v1/control/${grant === 'control' ? 'power' : 'schedule'}/verify`] = () => [status, body];
    expect((await verifyGrant(grant)).status).toBe(503);
    expect((await col().findOne({ _id: id }))!.aws![grant]).toMatchObject({ status: 'prepared', verifiedAt: null });
  });

  it('A5: the switch turned off between the intent and power phases of one manual stop keeps the power phase on the adapter', async () => {
    await scheduled();
    onDispatch = path => { if (path === '/v1/control/schedule/dispatch') process.env.AWS_ADAPTER_CAPABILITIES = ''; };
    const command = stop(1);
    expect((await post('/power', command).expect(202)).body).toMatchObject({ status: 'accepted', observedState: 'stopping' });
    expect(process.env.AWS_ADAPTER_CAPABILITIES).toBe(''); // the switch really was off for the power phase
    expect(dispatches().filter(d => d.recordId === command.requestId).map(d => d.phase)).toEqual(['intent', 'power']);
    expect(state).toBe('stopped');
  });

  // A record created with the switch off stays on TypeScript: covered by cloud-power.service.spec.ts and
  // aws-control-sdk.adapter.spec.ts. Not here: the TypeScript path would reach the host's ambient AWS profile.
});
