process.env.COST_SNAPSHOT_DISABLED = '1';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { MongoService } from '../src/mongo/mongo.service';
import { UserStore } from '../src/users/user-store.service';
import { seedUser } from './seed-user';

const PW = 'Sup3r-Secret-Pw!';

describe('Users — RBAC management (e2e, Mongo-backed)', () => {
  let app: INestApplication;
  let users: UserStore;
  let mongo: MongoService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    users = app.get(UserStore);
    mongo = app.get(MongoService);
  });
  afterAll(async () => app?.close());

  // Re-seed a known user set before each test (last-admin tests mutate it).
  beforeEach(async () => {
    await mongo.registryCollection('users').deleteMany({});
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, 'boss', passwordHash, 'admin');
    await seedUser(app, 'boss2', passwordHash, 'admin');
    await seedUser(app, 'op', passwordHash, 'operator');
  });

  const server = () => app.getHttpServer();
  async function login(username: string) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username, password: PW }).expect(200);
    return { agent, csrf };
  }
  const idOf = async (username: string) => (await users.findByUsername(username))!._id;
  const roleOf = async (id: string) => (await users.findById(id))?.role;

  it('GET /api/users requires auth → 401', async () => {
    await request(server()).get('/api/users').expect(401);
  });

  it('a non-admin (operator) cannot list users → 403', async () => {
    const { agent } = await login('op');
    await agent.get('/api/users').expect(403);
  });

  it('admin lists users without password hashes', async () => {
    const { agent } = await login('boss');
    const res = await agent.get('/api/users').expect(200);
    expect(res.body).toHaveLength(3);
    expect(res.body[0]).not.toHaveProperty('passwordHash');
    expect(res.body.map((u: { role: string }) => u.role)).toContain('operator');
  });

  it('admin assigns a role → 200, audited', async () => {
    const { agent, csrf } = await login('boss');
    const opId = await idOf('op');
    const res = await agent.put(`/api/users/${opId}/role`).set('x-csrf-token', csrf).send({ role: 'finops' }).expect(200);
    expect(res.body.role).toBe('finops');
    const audit = await mongo.registryCollection('platform_audit').findOne({ action: 'user-role' } as never, { sort: { at: -1 } } as never);
    expect((audit as { detail?: string } | null)?.detail).toBe('op → finops');
  });

  it('rejects an unknown role → 400, no change', async () => {
    const { agent, csrf } = await login('boss');
    const opId = await idOf('op');
    await agent.put(`/api/users/${opId}/role`).set('x-csrf-token', csrf).send({ role: 'superuser' }).expect(400);
    expect(await roleOf(opId)).toBe('operator');
  });

  it('a non-admin cannot assign roles → 403', async () => {
    const { agent, csrf } = await login('op');
    const opId = await idOf('op');
    await agent.put(`/api/users/${opId}/role`).set('x-csrf-token', csrf).send({ role: 'admin' }).expect(403);
  });

  it('refuses to demote the LAST admin → 409', async () => {
    const { agent, csrf } = await login('boss');
    await agent.put(`/api/users/${await idOf('boss2')}/role`).set('x-csrf-token', csrf).send({ role: 'operator' }).expect(200); // now 1 admin
    const boss = await idOf('boss');
    await agent.put(`/api/users/${boss}/role`).set('x-csrf-token', csrf).send({ role: 'operator' }).expect(409);
    expect(await roleOf(boss)).toBe('admin'); // unchanged
  });

  it('refuses to remove the LAST admin → 409', async () => {
    const { agent, csrf } = await login('boss');
    await agent.delete(`/api/users/${await idOf('boss2')}`).set('x-csrf-token', csrf).expect(204); // 1 admin left
    const boss = await idOf('boss');
    await agent.delete(`/api/users/${boss}`).set('x-csrf-token', csrf).expect(409);
    expect(await users.findById(boss)).not.toBeNull();
  });

  it('admin removes a non-last user → 204', async () => {
    const { agent, csrf } = await login('boss');
    const opId = await idOf('op');
    await agent.delete(`/api/users/${opId}`).set('x-csrf-token', csrf).expect(204);
    expect(await users.findById(opId)).toBeNull();
  });

  it('a demoted admin loses admin powers on their existing session (no re-login)', async () => {
    const boss = await login('boss');
    const victim = await login('boss2');
    await victim.agent.get('/api/users').expect(200);
    await boss.agent.put(`/api/users/${await idOf('boss2')}/role`).set('x-csrf-token', boss.csrf).send({ role: 'operator' }).expect(200);
    await victim.agent.get('/api/users').expect(403); // session re-checked against the live store
  });

  it("a deleted user's existing session is rejected → 401", async () => {
    const boss = await login('boss');
    const victim = await login('boss2');
    await boss.agent.delete(`/api/users/${await idOf('boss2')}`).set('x-csrf-token', boss.csrf).expect(204);
    await victim.agent.get('/api/users').expect(401); // user gone → session dead immediately
  });
});
