process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AuthService } from '../src/auth/auth.service';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { NotificationStreamService } from '../src/org/mt-saas-feed/notification-stream.service';
import { NotificationStreamStore } from '../src/org/mt-saas-feed/notification-stream.store';
import type { AuditDoc } from '../src/org/repos/audit.repo';

const PW = 'Fixture-Only-Passphrase!';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
describe('Notification SSE — actual Mongo capture, journal and authenticated HTTP', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, stream: NotificationStreamService, journal: NotificationStreamStore;
  let origin: string, orgA: string, orgB: string, cookieA: string, cookieB: string;
  let later: NotificationStreamService | undefined;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init();
    mongo = app.get(MongoService); assertMongoIfRequired(mongo.isConnected());
    if (!mongo.isConnected()) throw Error('Real Mongo required for notification capture');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); stream = app.get(NotificationStreamService); journal = app.get(NotificationStreamStore);
    const hash = await AuthService.hash(PW);
    for (const username of ['stream-owner-a', 'stream-owner-b']) await seedUser(app, username, hash, 'operator');
    await app.listen(0, '127.0.0.1'); origin = await app.getUrl();
    const login = async (username: string) => {
      const agent = request.agent(app.getHttpServer());
      const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
      const logged = await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username, password: PW }).expect(200);
      const created = await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: username }).expect(201);
      // Login owns the regenerated session; org selection is stored server-side under that same cookie.
      const cookies = logged.headers['set-cookie'] as unknown as string[];
      const cookie = cookies.map(c => c.split(';')[0]).join('; ');
      return { org: created.body.orgId as string, cookie };
    };
    ({ org: orgA, cookie: cookieA } = await login('stream-owner-a'));
    ({ org: orgB, cookie: cookieB } = await login('stream-owner-b'));
  }, 60_000);
  afterAll(async () => {
    await later?.onModuleDestroy();
    await app?.close();
  });
  async function audit(orgId: string, id: string) {
    await orgs.for(orgId).collection<AuditDoc>('audit').insertOne(orgs.for(orgId).stamp({ _id: id, action: 'capacity-blocked', actorUserId: 'fixture', createdAt: new Date() }));
  }
  async function changed(service: NotificationStreamService, orgId: string, cursor: string) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const result = await service.read(orgId, cursor);
      if (result.changed || result.reset) return result;
      await sleep(30);
    }
    throw Error('Durable invalidation did not arrive');
  }
  async function frame(cookie: string, cursor?: string) {
    const abort = new AbortController();
    try {
      const response = await fetch(origin + '/api/mt/notifications/stream', {
        headers: { Cookie: cookie, ...(cursor ? { 'Last-Event-ID': cursor } : {}) }, signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body!.getReader(); let text = '';
      while (!text.includes('event:')) {
        const read = await reader.read(); if (read.done) throw Error('Stream ended before a frame');
        text += new TextDecoder().decode(read.value);
      }
      return text;
    } finally { abort.abort(); }
  }
  it('requires a real authenticated organization before creating a source cursor', async () => {
    await request(app.getHttpServer()).get('/api/mt/notifications/stream').expect(401);
    expect(await orgs.for(orgA).collection('notification_stream_state').countDocuments({})).toBe(0);
  });
  it('captures actual audit changes, coalesces positions and never reads a foreign organization', async () => {
    const releaseA = await stream.connect(orgA), releaseB = await stream.connect(orgB);
    try {
      const a = await stream.read(orgA), b = await stream.read(orgB);
      await orgs.for(orgA).collection<AuditDoc>('audit').insertOne(orgs.for(orgA).stamp({
        _id: 'audit-only-private-action', action: 'private-settings-change', actorUserId: 'fixture', createdAt: new Date(),
      }));
      await sleep(700);
      expect((await stream.read(orgA, a.cursor)).changed).toBe(false); // no timing/volume leak of oversight-only activity
      await audit(orgA, 'notification-a-one');
      const next = await changed(stream, orgA, a.cursor); expect(next.changed).toBe(true);
      expect((await stream.read(orgB, b.cursor)).changed).toBe(false);
      const foreign = await stream.read(orgB, next.cursor);
      expect(foreign.reset).toBe('invalid-cursor'); expect(foreign.cursor.startsWith(orgB + '.')).toBe(true);
      expect(foreign).not.toHaveProperty('payload');
    } finally { releaseA(); releaseB(); }
  });
  it('expired rows and ahead/overlarge cursors require a full snapshot, even before Mongo TTL deletion', async () => {
    const release = await stream.connect(orgA);
    try {
      const before = await stream.read(orgA); await audit(orgA, 'notification-a-expiry');
      const after = await changed(stream, orgA, before.cursor);
      await orgs.for(orgA).collection('notification_stream_events').updateMany({}, { $set: { expiresAt: new Date(0) } });
      expect((await stream.read(orgA, before.cursor)).reset).toBe('replay-gap');
      const parts = after.cursor.split('.'); parts[2] = '999999';
      expect((await stream.read(orgA, parts.join('.'))).reset).toBe('invalid-cursor');
    } finally { release(); }
  });
  it('streams reset/ready frames through real HTTP and refuses a foreign cursor without leaking source data', async () => {
    const a = await frame(cookieA); expect(a).toContain('event: reset');
    const cursor = /id: ([^\n]+)/.exec(a)![1];
    const repeated = await frame(cookieA, cursor); expect(repeated).toContain('event: ready');
    const foreign = await frame(cookieB, cursor);
    expect(foreign).toContain('event: reset'); expect(foreign).toContain('invalid-cursor');
    expect(foreign).not.toContain(orgA); expect(foreign).not.toContain('notification-a');
  });
  it('a fenced capture transaction dedupes replay and a stale owner cannot advance the checkpoint', async () => {
    const org = 'streamisolatedfixture'; await orgs.ensureProvisioned(org);
    const owner = await journal.acquire(org, 'test-owner'); expect(owner).not.toBeNull();
    const token = { _data: 'test-position' };
    await journal.capture(owner!.lease, token, true); await journal.capture(owner!.lease, token, true);
    expect((await journal.read(org)).cursor.endsWith('.1')).toBe(true);
    expect(await orgs.for(org).collection('notification_stream_events').countDocuments({})).toBe(1);
    await journal.release(owner!.lease);
    const newer = await journal.acquire(org, 'new-owner'); expect(newer!.lease.fence).toBeGreaterThan(owner!.lease.fence);
    await expect(journal.capture(owner!.lease, { _data: 'stale' }, true)).rejects.toThrow();
    expect(await orgs.for(org).collection('notification_stream_events').countDocuments({})).toBe(1);
    await journal.release(newer!.lease);
  });
  it('membership revocation closes an already-open response before any subsequent invalidation', async () => {
    const abort = new AbortController();
    try {
      const response = await fetch(origin + '/api/mt/notifications/stream', { headers: { Cookie: cookieA }, signal: abort.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader(); let text = '';
      while (!text.includes('event: reset')) text += new TextDecoder().decode((await reader.read()).value);
      await mongo.registryCollection('memberships').deleteMany({ orgId: orgA });
      await audit(orgA, 'after-membership-revocation');
      let laterText = ''; let ended = false;
      const timeout = setTimeout(() => abort.abort(), 4000);
      try {
        while (!ended) {
          const value = await reader.read(); ended = value.done;
          if (value.value) laterText += new TextDecoder().decode(value.value);
        }
      } finally { clearTimeout(timeout); }
      expect(ended).toBe(true); expect(laterText).not.toContain('event: invalidate');
    } finally { abort.abort(); }
  });
  it('source-history loss changes epoch and replay overflow never silently advances a stale cursor', async () => {
    const org = 'streamresetfixture'; const owner = await journal.acquire(org, 'reset-owner');
    await journal.capture(owner!.lease, { _data: 'before-reset' }, true);
    const old = await journal.read(org);
    await journal.reset(owner!.lease);
    await expect(journal.read(org, old.cursor)).rejects.toThrow();
    await journal.capture(owner!.lease, { _data: 'after-reset' }, true);
    expect((await journal.read(org, old.cursor)).reset).toBe('invalid-cursor');
    const current = await journal.read(org); const parts = current.cursor.split('.');
    await orgs.for(org).collection('notification_stream_state').updateOne({ _id: 'stream' } as never, { $set: { seq: 200 } });
    parts[2] = '0'; expect((await journal.read(org, parts.join('.'))).reset).toBe('replay-gap');
    await journal.release(owner!.lease);
  });
  it('journal insertion failure rolls back sequence and source checkpoint together', async () => {
    const org = 'streamrollbackfixture'; const owner = await journal.acquire(org, 'rollback-owner');
    // An existing incompatible row forces the transaction insert to fail after its tentative state update.
    const { BSON } = await import('mongodb'); const { createHash } = await import('node:crypto');
    const token = { _data: 'must-not-be-acknowledged' };
    const id = owner!.state.epoch + ':' + createHash('sha256').update(BSON.EJSON.stringify(token)).digest('hex');
    await orgs.for(org).collection<{ _id: string }>('notification_stream_events').insertOne({ _id: id });
    await expect(journal.capture(owner!.lease, token, true)).rejects.toThrow();
    const state = await orgs.for(org).collection('notification_stream_state').findOne({ _id: 'stream' } as never);
    expect(state?.seq).toBe(0); expect(state?.token).toBeUndefined(); expect(state?.checkedAt).toBeUndefined();
    await journal.release(owner!.lease);
  });
  it('a new process resumes the persisted source token and captures changes written while disconnected', async () => {
    const release = await stream.connect(orgB), before = await stream.read(orgB); release();
    await stream.onModuleDestroy();
    await audit(orgB, 'notification-during-restart');
    later = new NotificationStreamService(orgs, journal);
    const releaseLater = await later.connect(orgB);
    try { expect((await changed(later, orgB, before.cursor)).changed).toBe(true); }
    finally { releaseLater(); }
  });
});
