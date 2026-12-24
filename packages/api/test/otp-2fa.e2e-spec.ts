process.env.REQUIRE_2FA = 'true'; // before the app boots — gates the OTP flow on
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';
import { EmailService } from '../src/auth/email.service';

const PW = 'Sup3r-Secret-Pw!';
const USER = { username: 'otp-user', password: PW };

describe('Email-OTP 2FA login (e2e)', () => {
  let app: INestApplication;
  let email: EmailService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    email = app.get(EmailService);
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, USER.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    delete process.env.REQUIRE_2FA;
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function startLogin() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('password alone does NOT authenticate — it returns twoFactorRequired and /me is still 401', async () => {
    const { agent, csrf } = await startLogin();
    const res = await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(USER).expect(200);
    expect(res.body).toEqual({ twoFactorRequired: true });
    await agent.get('/api/auth/me').expect(401); // not authenticated until the 2nd factor
  });

  it('the emailed code completes the login; /me then returns the user', async () => {
    const { agent, csrf } = await startLogin();
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(USER).expect(200);
    const code = email.lastOtp!.code;
    expect(code).toMatch(/^\d{6}$/);
    const res = await agent.post('/api/auth/login/2fa').set('x-csrf-token', csrf).send({ code }).expect(200);
    expect(res.body).toMatchObject({ username: USER.username });
    expect((await agent.get('/api/auth/me').expect(200)).body).toMatchObject({ username: USER.username });
  });

  it('a wrong code → 401, and the session stays unauthenticated', async () => {
    const { agent, csrf } = await startLogin();
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(USER).expect(200);
    await agent.post('/api/auth/login/2fa').set('x-csrf-token', csrf).send({ code: '000000' }).expect(401);
    await agent.get('/api/auth/me').expect(401);
  });

  it('/login/2fa with NO pending challenge → 401', async () => {
    const { agent, csrf } = await startLogin();
    await agent.post('/api/auth/login/2fa').set('x-csrf-token', csrf).send({ code: '123456' }).expect(401);
  });

  it('repeated wrong 2FA codes from one IP eventually hit the rate limit (429), not infinite guesses', async () => {
    const IP = '9.9.9.9'; // isolate this IP so exhausting the limiter doesn't affect the other tests
    const { agent, csrf } = await startLogin();
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).set('x-forwarded-for', IP).send(USER).expect(200);
    let saw429 = false;
    for (let i = 0; i < 40 && !saw429; i++) {
      const r = await agent.post('/api/auth/login/2fa').set('x-csrf-token', csrf).set('x-forwarded-for', IP).send({ code: '111111' });
      if (r.status === 429) saw429 = true;
      else expect(r.status).toBe(401);
    }
    expect(saw429).toBe(true);
  });
});
