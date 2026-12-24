import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { AuthService } from '../src/auth/auth.service';

// codex round-2 blocker: a single-factor session created WHILE 2FA was off must NOT survive enabling 2FA.
// (This file starts with REQUIRE_2FA unset — jest runs test files in separate workers, so it doesn't collide
// with otp-2fa.e2e which forces it on.)
const PW = 'Sup3r-Secret-Pw!';
const USER = { username: '2fa-rollout-user', password: PW };

describe('2FA rollout — enabling 2FA invalidates pre-2FA single-factor sessions (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    delete process.env.REQUIRE_2FA; // start single-factor
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, USER.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    delete process.env.REQUIRE_2FA;
    await app?.close();
  });

  const server = () => app.getHttpServer();

  it('single-factor session works while 2FA is OFF, but is rejected the moment 2FA is turned ON', async () => {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    // single-factor login (2FA off) → fully logged in, NO twoFactorVerifiedAt on the session
    expect((await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(USER).expect(200)).body).toMatchObject({ username: USER.username });
    await agent.get('/api/auth/me').expect(200);

    // operator flips 2FA on — the existing single-factor session must NOT bypass it
    process.env.REQUIRE_2FA = 'true';
    await agent.get('/api/auth/me').expect(401);
  });
});
