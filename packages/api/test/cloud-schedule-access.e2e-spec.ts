import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AwsScheduleSdk } from '../src/providers/aws/aws-schedule-sdk';
import { CloudConnectionsRepo, type CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import { adminOfNewOrg, memberOf, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';

describe('separate AWS schedule access — actual HTTP/Mongo, provider I/O fake', () => {
  let app: INestApplication, mongo: MongoService, store: OrgStore, actor: Actor, foreign: Actor, viewer: Actor;
  let id: string, base: string, row: CloudConnectionDoc;
  const nonce = 'n' + 'a'.repeat(24), resourceId = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc';
  const verify = jest.fn<Promise<void>, [CloudConnectionDoc, string]>(async () => {});
  const col = () => store.for(actor.orgId).collection<CloudConnectionDoc>('cloud_connections');
  const post = (suffix: string, body: object, who = actor) => who.agent.post(base + suffix).set('x-csrf-token', who.csrf).send(body);
  const current = async () => (await col().findOne({ _id: id }))!;
  const prepare = async () => (await post('/prepare', { expectedGeneration: (await current()).generation }).expect(201)).body;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AwsScheduleSdk).useValue({ enabled: () => false, verifySchedule: verify }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected()); store = app.get(OrgStore);
    await seedUsers(app, ['schedule-admin', 'schedule-foreign', 'schedule-viewer']);
    actor = await adminOfNewOrg(app, 'schedule-admin', 'Schedule access'); foreign = await adminOfNewOrg(app, 'schedule-foreign', 'Foreign');
    viewer = await memberOf(app, actor.orgId, 'schedule-viewer', 'viewer');
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    await col().deleteMany({}); verify.mockReset().mockResolvedValue(undefined); id = 'cc' + randomBytes(12).toString('hex'); base = '/api/mt/cloud-connections/' + id + '/schedule-access';
    row = { _id: id, orgId: actor.orgId, name: 'Schedule connection', provider: 'aws', scopeId: '123456789012', regions: ['eu-west-1'], generation: 1,
      status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
      aws: { roleArn: 'arn:aws:iam::123456789012:role/inventory', externalId: 'inventory-secret', vendorPrincipal: 'arn:aws:iam::987654321098:role/vendor', ownershipNonce: nonce,
        control: { status: 'verified', nonce, roleArn: `arn:aws:iam::123456789012:role/spot-control-${id}`, externalId: 'c'.repeat(64), preparedAt: new Date(), preparedBy: actor.ctx.userId, verifiedAt: new Date() } } };
    await col().insertOne(row);
  });
  it('prepares a separate tag-only artifact and preserves the shared ownership/control identity', async () => {
    const response = await prepare(), doc = await current(); expect(doc.generation).toBe(2); expect(doc.aws!.schedule).toMatchObject({ status: 'prepared', nonce, preparedBy: actor.ctx.userId, verifiedAt: null });
    expect(doc.aws!.control).toEqual(row.aws!.control); expect(doc.aws!.ownershipNonce).toBe(nonce);
    const artifact = JSON.parse(response.artifact.content), role = artifact.Resources.ScheduleRole.Properties;
    expect(artifact.Resources.ControlRole).toBeUndefined(); expect(role.RoleName).toBeDefined();
    const policy = JSON.stringify(role.Policies); expect(policy).toMatch(/CreateTags/); expect(policy).not.toMatch(/StartInstances|StopInstances|Terminate|DeleteTags/);
    expect(role.Policies[0].PolicyDocument.Statement[1].Condition.Null).toEqual({ 'aws:TagKeys': 'false' });
    const metadata = (await actor.agent.get('/api/mt/cloud-connections').expect(200)).body.find((d: { id: string }) => d.id === id);
    expect(metadata.awsSchedule).toMatchObject({ status: 'prepared', ownershipTag: { value: nonce }, verifiedAt: null });
    expect(metadata.capabilities.automation).toBe(false); expect(JSON.stringify(metadata)).not.toMatch(/externalId|inventory-secret|roleArn/); expect(verify).not.toHaveBeenCalled();
  });
  it('repeated preparation preserves trust secrets and requires the current generation', async () => {
    const first = await prepare(), before = await current(); await post('/prepare', { expectedGeneration: 1 }).expect(409);
    const second = await post('/prepare', { expectedGeneration: first.generation }).expect(201); expect(second.body.artifact.sha256).toBe(first.artifact.sha256);
    expect((await current()).aws!.schedule).toEqual(before.aws!.schedule);
  });
  it('requires auth, admin, CSRF and strict DTOs; cross-org setup discloses nothing', async () => {
    await request(app.getHttpServer()).get(base + '/setup').expect(401);
    await viewer.agent.get(base + '/setup').expect(403); await post('/prepare', { expectedGeneration: 1 }, viewer).expect(403);
    await foreign.agent.get(base + '/setup').expect(404); await post('/prepare', { expectedGeneration: 1 }, foreign).expect(404);
    await actor.agent.post(base + '/prepare').send({ expectedGeneration: 1 }).expect(403);
    await post('/prepare', { expectedGeneration: 1, roleArn: 'attacker-selected' }).expect(400);
    await post('/prepare', { expectedGeneration: '1' }).expect(400); expect((await current()).aws!.schedule).toBeUndefined();
  });
  it('does not enable intent rights from an existing verified power binding alone', async () => {
    await post('/verify', { expectedGeneration: 1, resourceId, setupApplied: true }).expect(409); expect(verify).not.toHaveBeenCalled();
    await col().updateOne({ _id: id }, { $set: { 'aws.control.status': 'revoked' } }); await post('/prepare', { expectedGeneration: 1 }).expect(409);
  });
  it('refuses inconsistent ownership instead of minting another scope', async () => {
    await col().updateOne({ _id: id }, { $set: { 'aws.ownershipNonce': 'n' + 'b'.repeat(24) } });
    await post('/prepare', { expectedGeneration: 1 }).expect(409); expect((await current()).aws!.schedule).toBeUndefined();
  });
  it('rejects unacknowledged setup and foreign target before provider verification', async () => {
    await prepare(); await post('/verify', { expectedGeneration: 2, resourceId, setupApplied: false }).expect(400);
    await post('/verify', { expectedGeneration: 2, resourceId: resourceId.replace('123456789012', '999999999999'), setupApplied: true }).expect(400);
    expect(verify).not.toHaveBeenCalled(); expect((await current()).aws!.schedule!.status).toBe('prepared');
  });
  it('marks only the separate schedule grant verified after the fake dry-run returns', async () => {
    await prepare(); const result = await post('/verify', { expectedGeneration: 2, resourceId, setupApplied: true }).expect(201);
    expect(result.body).toMatchObject({ verified: true, generation: 3 }); expect(verify).toHaveBeenCalledTimes(1);
    expect((await current()).aws!.schedule!.status).toBe('verified'); expect((await current()).aws!.control).toEqual(row.aws!.control);
    await post('/prepare', { expectedGeneration: 3 }).expect(409);
  });
  it('keeps failed provider verification prepared and sanitizes its private reason', async () => {
    await prepare(); verify.mockRejectedValueOnce(new Error('private-provider-secret'));
    const response = await post('/verify', { expectedGeneration: 2, resourceId, setupApplied: true }).expect(503);
    expect(JSON.stringify(response.body)).not.toContain('private-provider-secret'); expect((await current()).aws!.schedule!.status).toBe('prepared');
  });
  it('refuses promotion if revocation wins while the provider check is in flight', async () => {
    await prepare(); verify.mockImplementationOnce(async () => {
      const repo = app.get(CloudConnectionsRepo), doc = await current(); expect(await repo.revokeAwsSchedule(actor.ctx, doc)).not.toBeNull();
    });
    await post('/verify', { expectedGeneration: 2, resourceId, setupApplied: true }).expect(409);
    expect((await current()).aws!.schedule).toMatchObject({ status: 'revoked', verifiedAt: null });
  });
  it('rechecks the actual admin membership after provider verification', async () => {
    await prepare(); const members = mongo.registryCollection('memberships');
    verify.mockImplementationOnce(async () => { await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'viewer' } }); });
    try { await post('/verify', { expectedGeneration: 2, resourceId, setupApplied: true }).expect(403); expect((await current()).aws!.schedule!.status).toBe('prepared'); }
    finally { await members.updateOne({ userId: actor.ctx.userId, orgId: actor.orgId }, { $set: { role: 'org-admin' } }); }
  });
  it('allows schedule revocation even after power access was revoked', async () => {
    await prepare(); await col().updateOne({ _id: id }, { $set: { 'aws.control.status': 'revoked' }, $inc: { generation: 1 } });
    await post('/revoke', { expectedGeneration: 3 }).expect(201); expect((await current()).aws!.schedule).toMatchObject({ status: 'revoked', verifiedAt: null });
    expect(verify).not.toHaveBeenCalled();
  });
});
