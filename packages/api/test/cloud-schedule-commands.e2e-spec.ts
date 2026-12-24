import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AwsControlSdk } from '../src/providers/aws/aws-control-sdk';
import { AwsLiveSdk } from '../src/providers/aws/aws-live-sdk';
import { AwsScheduleSdk, awsIntentPatch, type AwsIntentPatch } from '../src/providers/aws/aws-schedule-sdk';
import { awsScheduleIntent } from '../src/providers/aws/aws-schedule-intent';
import { CloudConnectionsRepo, type CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import { CloudPowerRepo } from '../src/org/mt-cloud-connections/cloud-power.repo';
import { CloudPowerService } from '../src/org/mt-cloud-connections/cloud-power.service';
import { CloudScheduleService } from '../src/org/mt-cloud-connections/cloud-schedule.service';
import { CloudScheduleWorker } from '../src/org/mt-cloud-connections/cloud-schedule.worker';
import { CloudScheduleAuthorityService } from '../src/org/mt-cloud-connections/cloud-schedule-authority.service';
import { OrgService } from '../src/org/org.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { CloudScheduleInputV1, CloudScheduleViewV1 } from '../../contracts/src/cloud-connections';
import { adminOfNewOrg, memberOf, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';

describe('AWS schedule/manual commands — actual HTTP/Mongo, provider I/O fake', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, actor: Actor, foreign: Actor, viewer: Actor;
  let id: string, base: string, doc: CloudConnectionDoc, tags: Record<string, string>, state: string, tagWrites: number, powerWrites: number, lost: boolean;
  const resourceId = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc', nonce = 'n' + 'a'.repeat(24);
  const observe = jest.fn(async (_doc: CloudConnectionDoc, _id: string, tz: string) => ({ intent: awsScheduleIntent(Object.entries(tags).map(([Key, Value]) => ({ Key, Value })), tz), state, observedAt: new Date().toISOString() }));
  const write = async (_doc: CloudConnectionDoc, _id: string, _revision: string, input: AwsIntentPatch, _tz: string, before: () => Promise<void>) => {
    await before(); tagWrites++; tags = { ...tags, ...awsIntentPatch(input) }; if (lost) throw new Error('lost after fake tag write'); return { status: 'accepted' as const, tags: awsIntentPatch(input) };
  };
  const executeIntent = jest.fn(write);
  const power = async (_doc: CloudConnectionDoc, _id: string, action: 'start' | 'stop', before: () => Promise<void>) => {
    await before(); powerWrites++; state = action === 'start' ? 'running' : 'stopped'; return { status: 'accepted' as const, state };
  };
  const executePower = jest.fn(power);
  const col = () => store.for(actor.orgId).collection<CloudConnectionDoc>('cloud_connections');
  const commands = () => store.for(actor.orgId).collection('cloud_power');
  const post = (path: string, data: object, who = actor) => who.agent.post(base + path).set('x-csrf-token', who.csrf).send(data);
  const view = async (who = actor): Promise<CloudScheduleViewV1> => (await who.agent.get(base + '/schedule').query({ resourceId }).expect(200)).body;
  const saveInput = async (): Promise<CloudScheduleInputV1> => {
    const current = await view(); return { requestId: randomBytes(16).toString('hex'), resourceId, expectedGeneration: 1,
      expectedCommandVersion: current.commandVersion, expectedRevision: current.revision!, acknowledgeComputeCharges: true,
      schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' } };
  };
  const saveObserved = async () => { const input = await saveInput(); await post('/schedule', input).expect(202); await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200); return input; };
  const newWorker = () => {
    // Distinct service busy sets simulate separate API replicas: only real Mongo arbitrates their writes.
    const powerService = new CloudPowerService(app.get(CloudConnectionsRepo), app.get(CloudPowerRepo), app.get(AwsControlSdk), app.get(AwsLiveSdk),
      app.get(OrgService), app.get(MongoAuditRepo), app.get(AwsScheduleSdk), app.get(CloudScheduleAuthorityService));
    return new CloudScheduleWorker(app.get(OrgService), app.get(CloudPowerRepo), app.get(CloudConnectionsRepo), powerService,
      app.get(CloudScheduleService), app.get(AwsScheduleSdk), app.get(AwsControlSdk), app.get(CloudScheduleAuthorityService));
  };
  const drive = async (...workers: CloudScheduleWorker[]) => { for (let i = 0; i < 12; i++) await Promise.all(workers.map(w => w.tick())); };
  const approveWorker = async () => {
    const input = await saveInput();
    // Always inside the window throughout this bounded run, including tests started at23:59UTC.
    input.schedule = { enabled: true, openUk: '00:00', closeUk: '23:59', days: [1, 2, 3, 4, 5, 6, 7], tz: new Date().getUTCHours() === 23 ? 'Pacific/Honolulu' : 'UTC' };
    await post('/schedule', input).expect(202); await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200); return input;
  };
  async function bounded<T>(value: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([value, new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Worker gate was not entered')), 10000); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  const previousHolidays = process.env.SCHEDULE_HOLIDAYS;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AwsScheduleSdk).useValue({ enabled: () => true, configured: () => true, path: () => 'node', observe, executeIntent })
      .overrideProvider(AwsControlSdk).useValue({ enabled: () => true, path: () => 'node', executePower })
      .overrideProvider(AwsLiveSdk).useValue({ vm: async () => ({ state }) }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected()); store = app.get(OrgStore);
    await seedUsers(app, ['intent-admin', 'intent-foreign', 'intent-viewer']); actor = await adminOfNewOrg(app, 'intent-admin', 'Intent commands'); foreign = await adminOfNewOrg(app, 'intent-foreign', 'Foreign');
    viewer = await memberOf(app, actor.orgId, 'intent-viewer', 'viewer');
  });
  afterAll(async () => { await app?.close(); if (previousHolidays === undefined) delete process.env.SCHEDULE_HOLIDAYS; else process.env.SCHEDULE_HOLIDAYS = previousHolidays; });
  beforeEach(async () => {
    await col().deleteMany({}); await commands().deleteMany({}); tagWrites = 0; powerWrites = 0; lost = false; state = 'running';
    process.env.SCHEDULE_HOLIDAYS = '';
    tags = { scheduleEnabled: 'false', openUk: '', closeUk: '', days: '', scheduleTz: 'Europe/London' };
    observe.mockClear(); executeIntent.mockReset().mockImplementation(write); executePower.mockReset().mockImplementation(power);
    id = 'cc' + randomBytes(12).toString('hex'); base = '/api/mt/cloud-connections/' + id;
    doc = { _id: id, orgId: actor.orgId, provider: 'aws', name: 'Intent test', scopeId: '123456789012', regions: ['eu-west-1'], generation: 1,
      status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
      aws: { roleArn: 'arn:aws:iam::123456789012:role/inventory', vendorPrincipal: 'arn:aws:iam::987654321098:role/vendor', externalId: 'fake-inventory', ownershipNonce: nonce,
        control: { status: 'verified', nonce, roleArn: `arn:aws:iam::123456789012:role/spot-control-${id}`, externalId: 'c'.repeat(64), preparedAt: new Date(), preparedBy: actor.ctx.userId, verifiedAt: new Date() },
        schedule: { status: 'verified', nonce, roleArn: `arn:aws:iam::123456789012:role/spot-schedule-${id}`, externalId: 'e'.repeat(64), preparedAt: new Date(), preparedBy: actor.ctx.userId, verifiedAt: new Date() } } };
    await col().insertOne(doc);
  });
  it('requires explicit ongoing-cost consent before any provider work', async () => {
    const input = await saveInput(), reads = observe.mock.calls.length;
    await post('/schedule', { ...input, acknowledgeComputeCharges: false }).expect(400); expect(observe).toHaveBeenCalledTimes(reads); expect(tagWrites).toBe(0);
  });
  it('persists one request, replays without provider I/O, and authorizes only after read-back', async () => {
    const input = await saveInput(), first = (await post('/schedule', input).expect(202)).body; expect(first.status).toBe('accepted'); expect(tagWrites).toBe(1); expect((await view()).authority).toBe('none');
    const reads = observe.mock.calls.length; expect((await post('/schedule', input).expect(202)).body).toEqual(first); expect(observe).toHaveBeenCalledTimes(reads); expect(tagWrites).toBe(1);
    await post('/schedule', { ...input, schedule: { ...input.schedule, closeUk: '17:00' } }).expect(409);
    const settled = (await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200)).body; expect(settled.status).toBe('observed'); expect((await view()).authority).toBe('approved');
    const head = await commands().findOne({ _id: /^head:/ } as never); expect(head!.automation).toMatchObject({ actorUserId: actor.ctx.userId, id: input.requestId, acknowledgeComputeCharges: true, generation: 1 });
  });
  it('shares the VM lock with manual power and stamps sticky manual stop before power', async () => {
    const input = await saveInput(); await post('/schedule', input).expect(202);
    const command = { resourceId, requestId: randomBytes(16).toString('hex'), action: 'stop', expectedGeneration: 1, expectedPowerVersion: 1, acknowledgeComputeCharges: false };
    await post('/power', command).expect(409); expect(powerWrites).toBe(0);
    await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200);
    await post('/power', command).expect(202); expect(tags.manualOverride).toBe('stop'); expect(tags.manualOverrideUntil).toBe(''); expect(tags.scheduleEnabled).toBe('true'); expect(powerWrites).toBe(1);
    const before = await commands().findOne({ _id: 'req:' + command.requestId } as never); expect(before).toMatchObject({ dispatchPhase: 'power', manualIntentRequired: true, status: 'accepted' });
    expect((await actor.agent.get(base + '/power/' + command.requestId).expect(200)).body.status).toBe('observed');
    const fresh = await view(); expect(fresh.manualOverride).toBe('stop'); expect(fresh.authority).toBe('approved'); expect(tagWrites).toBe(2);
  });
  it('refuses an overlapping schedule save between manual intent and power dispatch', async () => {
    await saveObserved(); let overlapStatus = 0;
    executePower.mockImplementationOnce(async (connection, rid, action, before) => {
      const concurrent = await saveInput(); overlapStatus = (await post('/schedule', concurrent)).status;
      return power(connection, rid, action, before);
    });
    await post('/power', { resourceId, requestId: randomBytes(16).toString('hex'), action: 'stop', expectedGeneration: 1, expectedPowerVersion: 1, acknowledgeComputeCharges: false }).expect(202);
    expect(overlapStatus).toBe(409); expect(tagWrites).toBe(2); expect(powerWrites).toBe(1); expect(tags.manualOverride).toBe('stop');
  });
  it('retains unknown-write locks even when a later read matches, without retrying', async () => {
    const input = await saveInput(); lost = true;
    expect((await post('/schedule', input).expect(202)).body.status).toBe('outcome-unknown'); expect(tagWrites).toBe(1);
    const reads = observe.mock.calls.length; await post('/schedule', input).expect(202); expect(observe).toHaveBeenCalledTimes(reads); expect(tagWrites).toBe(1);
    expect((await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200)).body.status).toBe('outcome-unknown');
    await post('/schedule', await saveInput()).expect(409); await post('/power', { resourceId, requestId: randomBytes(16).toString('hex'), action: 'stop', expectedGeneration: 1, expectedPowerVersion: 1, acknowledgeComputeCharges: false }).expect(409);
    expect(tagWrites).toBe(1); expect(powerWrites).toBe(0); expect((await view()).authority).toBe('none');
  });
  it('requires explicit delayed admin resolution and never resurrects unknown authority', async () => {
    const input = await saveInput(); lost = true; await post('/schedule', input).expect(202);
    const path = '/schedule/requests/' + input.requestId + '/resolve', body = { expectedGeneration: 1, providerSettled: true, reason: 'Independently confirmed the previous AWS request has completely settled.' };
    await post(path, body).expect(409); const elapsed = new Date(Date.now() - 180000);
    await commands().updateOne({ _id: 'req:' + input.requestId } as never, { $set: { lastDispatchAt: elapsed, fencedAt: elapsed } });
    expect((await post(path, body).expect(201)).body.status).toBe('operator-closed'); expect((await view()).authority).toBe('none');
    await post('/schedule', input).expect(202); expect(tagWrites).toBe(1);
  });
  it('rejects role and connection revocation immediately before the durable send fence', async () => {
    const input = await saveInput(), members = mongo.registryCollection('memberships');
    executeIntent.mockImplementationOnce(async (_d, _r, _rev, _v, _tz, before) => {
      await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'viewer' } }); await before(); throw new Error('unreachable');
    });
    try { expect((await post('/schedule', input).expect(202)).body.status).toBe('failed'); expect(tagWrites).toBe(0); }
    finally { await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'org-admin' } }); }
    executeIntent.mockImplementationOnce(async (_d, _r, _rev, _v, _tz, before) => {
      await app.get(CloudConnectionsRepo).revokeAwsSchedule(actor.ctx, (await col().findOne({ _id: id }))!); await before(); throw new Error('unreachable');
    });
    expect((await post('/schedule', await saveInput()).expect(202)).body.status).toBe('failed'); expect(tagWrites).toBe(0);
  });
  it('does not revive observed authority when the approving actor loses and regains their role', async () => {
    const input = await saveInput(); await post('/schedule', input).expect(202); const members = mongo.registryCollection('memberships');
    await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'viewer' } });
    try { expect((await viewer.agent.get(base + '/schedule/requests/' + input.requestId).expect(200)).body.status).toBe('observed'); expect((await view(viewer)).authority).toBe('none'); }
    finally { await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'org-admin' } }); }
    await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200); expect((await view()).authority).toBe('none');
  });
  it('does not activate disabled-window automation from an unacknowledged existing run override', async () => {
    tags.manualOverride = 'run'; const input = await saveInput(); input.schedule.enabled = false; input.acknowledgeComputeCharges = false;
    await post('/schedule', input).expect(202); await actor.agent.get(base + '/schedule/requests/' + input.requestId).expect(200); expect((await view()).authority).toBe('none');
  });
  it('enforces HTTP isolation, read/write roles and strict request contracts before provider work', async () => {
    const input = await saveInput(), reads = observe.mock.calls.length;
    await request(app.getHttpServer()).get(base + '/schedule').query({ resourceId }).expect(401);
    await foreign.agent.get(base + '/schedule').query({ resourceId }).expect(404); await post('/schedule', input, foreign).expect(404);
    await post('/schedule', input, viewer).expect(403); await post('/schedule', { ...input, automaticApprovalId: 'forged' }).expect(400);
    await post('/schedule', { ...input, schedule: { ...input.schedule, days: [1, 1] } }).expect(400); expect(observe).toHaveBeenCalledTimes(reads); expect(tagWrites).toBe(0);
    expect((await view(viewer)).revision).toBe(input.expectedRevision);
  });
  it('two independent worker replicas converge once through the durable journal and preserve consent', async () => {
    await approveWorker(); state = 'stopped'; const first = newWorker(), second = newWorker();
    try {
      await drive(first, second); await drive(first, second); expect(powerWrites).toBe(1); expect(state).toBe('running');
      expect(await commands().countDocuments({ automaticApprovalId: { $exists: true }, _id: /^req:/ } as never)).toBe(1);
      expect((await view()).authority).toBe('approved');
    } finally { first.onModuleDestroy(); second.onModuleDestroy(); }
  });
  it('persists a pause on role loss, so restoring membership cannot restart the old schedule', async () => {
    await approveWorker(); state = 'stopped'; const worker = newWorker(), members = mongo.registryCollection('memberships');
    await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'viewer' } });
    try { await drive(worker); expect(powerWrites).toBe(0); }
    finally { await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'org-admin' } }); }
    try { await drive(worker); expect(powerWrites).toBe(0); expect((await view()).authority).toBe('paused'); }
    finally { worker.onModuleDestroy(); }
  });
  it('pauses external intent drift before a power write and never silently adopts it', async () => {
    await approveWorker(); state = 'stopped'; const worker = newWorker(), old = { ...tags }; tags.manualOverride = 'stop';
    try { await drive(worker); expect(powerWrites).toBe(0); tags = old; await drive(worker); expect(powerWrites).toBe(0); expect((await view()).authority).toBe('paused'); }
    finally { worker.onModuleDestroy(); }
  });
  it('does not retry a scheduled power write after its response is lost', async () => {
    await approveWorker(); state = 'stopped'; const worker = newWorker();
    executePower.mockImplementationOnce(async (_d, _r, _a, before) => { await before(); powerWrites++; throw new Error('lost power response'); });
    try { await drive(worker); await drive(worker); expect(powerWrites).toBe(1); expect((await view()).authority).toBe('paused'); }
    finally { worker.onModuleDestroy(); }
  });
  it('shutdown during a fresh provider read prevents every subsequent dispatch', async () => {
    await approveWorker(); state = 'stopped'; const worker = newWorker();
    let enter!: () => void, release!: () => void; const entered = new Promise<void>(r => { enter = r; }), gate = new Promise<void>(r => { release = r; });
    const original = observe.getMockImplementation()!;
    observe.mockImplementationOnce(async (connection, rid, tz) => { enter(); await gate; return original(connection, rid, tz); });
    const running = drive(worker);
    try {
      await bounded(entered); let drained = false;
      const shutdown = worker.onModuleDestroy().then(() => { drained = true; });
      await Promise.resolve(); expect(drained).toBe(false);
      release(); await running; await shutdown; expect(drained).toBe(true); expect(powerWrites).toBe(0);
      await worker.tick(); expect(powerWrites).toBe(0);
    } finally { release(); await running; await worker.onModuleDestroy(); }
  });
});
