import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';

const CREDS = { username: 'admin', password: 'Sup3r-Secret-Pw!' };

describe('Auth (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    const passwordHash = await AuthService.hash(CREDS.password);
    await seedUser(app, CREDS.username, passwordHash, 'admin');
  });

  afterAll(async () => {
    await app?.close();
  });

  const server = () => app.getHttpServer();

  /** Fresh agent (own cookie jar) primed with a CSRF token. */
  async function freshAgent() {
    const agent = request.agent(server());
    const res = await agent.get('/api/auth/csrf').expect(200);
    return { agent, csrf: res.body.csrfToken as string };
  }

  it('GET /api/health is public and reports db up', async () => {
    const res = await request(server()).get('/api/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.db).toBe('up');
  });

  it('GET /api/auth/me without a session → 401', async () => {
    await request(server()).get('/api/auth/me').expect(401);
  });

  it('POST /api/auth/login without CSRF token → 403, no session', async () => {
    const agent = request.agent(server());
    await agent.post('/api/auth/login').send(CREDS).expect(403);
    await agent.get('/api/auth/me').expect(401); // no side effect
  });

  it('POST /api/auth/login with bad input → 400, no session', async () => {
    const { agent, csrf } = await freshAgent();
    await agent
      .post('/api/auth/login')
      .set('x-csrf-token', csrf)
      .send({ username: 'admin' }) // missing password
      .expect(400);
    await agent.get('/api/auth/me').expect(401); // no side effect
  });

  it('POST /api/auth/login with wrong password → 401, no session', async () => {
    const { agent, csrf } = await freshAgent();
    await agent
      .post('/api/auth/login')
      .set('x-csrf-token', csrf)
      .send({ username: CREDS.username, password: 'wrong-password' })
      .expect(401);
    await agent.get('/api/auth/me').expect(401); // no side effect
  });

  it('full happy path: login → me → logout → me 401', async () => {
    const { agent, csrf } = await freshAgent();

    const login = await agent
      .post('/api/auth/login')
      .set('x-csrf-token', csrf)
      .send(CREDS)
      .expect(200);
    expect(login.body).toEqual({ username: CREDS.username, role: 'admin' });

    const me = await agent.get('/api/auth/me').expect(200);
    expect(me.body.username).toBe(CREDS.username);

    await agent.post('/api/auth/logout').set('x-csrf-token', csrf).expect(204);
    await agent.get('/api/auth/me').expect(401);
  });

  it('GET /api/auth/csrf with a STALE/garbage csrf cookie re-issues a fresh token (secret-rotation self-heal)', async () => {
    // Regression: the token-ISSUING endpoint must OVERWRITE, never throw invalidCsrfTokenError on a stale
    // cookie. With csrf-csrf's default overwrite=false, a cookie that no longer validates (e.g. after the
    // CSRF/SESSION secret rotates) made GET /auth/csrf 403 WITHOUT re-issuing a cookie → the SPA could never
    // self-heal → every login 403'd "invalid csrf token" until the user manually cleared cookies. In test env
    // (NODE_ENV=test) the cookie is the non-prod name `idlezero.csrf`.
    const agent = request.agent(server());
    const res = await agent
      .get('/api/auth/csrf')
      .set('Cookie', 'idlezero.csrf=staletoken|hashthatwillnevervalidate')
      .expect(200); // must NOT 403 — it must mint a fresh pair
    const csrf = res.body.csrfToken as string;
    expect(csrf).toBeTruthy();
    // the re-issued cookie (now in the agent jar) + its matching token must authorise a real mutation
    const login = await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(CREDS).expect(200);
    expect(login.body).toEqual({ username: CREDS.username, role: 'admin' });
  });

  // Kept last: locks out this client IP for the rest of the suite.
  it('rate-limits brute force: 5 wrong attempts → 429, even a correct password is blocked', async () => {
    const { agent, csrf } = await freshAgent();
    for (let i = 0; i < 5; i++) {
      await agent
        .post('/api/auth/login')
        .set('x-csrf-token', csrf)
        .send({ username: CREDS.username, password: 'wrong' })
        .expect(401);
    }
    // 6th attempt is throttled regardless of correctness (limiter gates before validate).
    const res = await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(CREDS).expect(429);
    expect(res.body.retryAfterSec).toBeGreaterThan(0);
  });
});
