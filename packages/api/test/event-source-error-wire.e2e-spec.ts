import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { EventSourcesService, InconsistentAccountStateError } from '../src/mt-events/event-sources.service';

/**
 * The WIRE, not the thrown exception.
 *
 * A unit test can assert what `getResponse()` holds; only a real request proves what a client receives once the
 * exception filter, the serializer and the HTTP adapter have each had their turn. I first left this out on the
 * grounds that "nothing can create a contradictory account", and the reviewer was right that this does not
 * withstand scrutiny: a test does not need production to create that state — overriding the service still
 * exercises the whole real boundary (2026-08-31). It was the third reason of that shape I had reached for.
 *
 * The service is overridden; EVERYTHING else is real — guards, CSRF, the controller's catch, the filter, the
 * serializer. That is exactly the span the unit test could not reach.
 *
 * WHAT IT PROVES, stated precisely so the claim is not read wider than the setup earns: that an error emitted
 * through the `EventSourcesService` token is sanitised correctly by the real HTTP boundary. It proves nothing
 * about the production service's own implementation or how that provider is constructed — those are the unit
 * spec's job, and a test that quietly implied otherwise would be the overclaiming this review kept finding
 * (review, 2026-08-31).
 */
const PW = 'Sup3r-Secret-Pw!';
const USER = { username: 'wire-admin', password: PW };

describe('an inconsistent account surfaces over HTTP as a 500 that discloses nothing', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EventSourcesService)
      .useValue({
        create: () => { throw new InconsistentAccountStateError('records neither a provider nor a well-formed Azure tenant'); },
        list: async () => [], prerequisites: async () => ({}), rotateKey: async () => ({}), disable: async () => ({}),
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected fails LOUDLY rather than silently proving nothing
    /**
     * NO `dropDatabase()` here, deliberately — and my first version had one because I copied a `beforeAll` from
     * an isolation suite without asking what each line was for.
     *
     * Jest runs suites in PARALLEL against one database. The isolation specs drop it because wiping is their
     * subject; this suite only needs a user and an org, so dropping would delete another suite's users out from
     * under it — which is exactly what happened: 22 failures in `mt-accounts-isolation`, all of them a login
     * returning 500 because its seeded users had vanished mid-run. The repo's own CLAUDE.md warns about this
     * and I walked into it anyway (2026-08-31). A unique username is all the isolation this test needs.
     */
    await seedUser(app, USER.username, await AuthService.hash(PW), 'operator');
  });
  /**
   * WHAT THIS LEAVES BEHIND, checked rather than hoped: a user `wire-admin` and an org 'Wire Test Org', both
   * uniquely named, and an org id the server generates. Nothing is deleted, so the question is whether another
   * suite can see them and care.
   *
   * It cannot: `platform-billing` reads the platform org list with `.find(o => o.id === 'oPlatRoot')` rather
   * than a count, and `registration`'s `toHaveLength(1)` is `GET /api/orgs`, which is scoped to the calling
   * user. No suite asserts a GLOBAL org count. That is the check the reviewer asked for after my `dropDatabase()`
   * mistake — "it passed once" is not isolation evidence, and a unique username alone would not have been either.
   */
  afterAll(async () => { await app?.close(); });

  it('returns 500, and the body names nothing about the account', async () => {
    if (!mongoOn) return;
    const agent = request.agent(app.getHttpServer());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(USER).expect(200);
    // The route is `@OrgRoles('org-admin')`, which is an ORG role, not the platform one — creating an org is how
    // this user becomes its admin. My first version seeded a platform 'admin' and got a 403, which the test
    // reported LOUDLY because it asserts 500 rather than tolerating whatever came back.
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Wire Test Org' }).expect(201);

    // 500 is asserted, not tolerated: a 401/403 here would mean the request never reached the handler, and the
    // test would prove nothing while looking green — the vacuous shape this whole review kept catching.
    const res = await agent.post('/api/mt/event-sources').set('x-csrf-token', csrf)
      .send({ accountId: 'a1', authMode: 'eventgrid-secret' }).expect(500);

    /**
     * THE EXACT SHAPE, not a denylist — and this test taught the lesson the hard way. It used to assert the body
     * matched no `/Azure|tenant|provider|a1/i`, and it FAILED on a correct response: the random `requestId`
     * happened to contain "a1" (`…85ea18`). A denylist cannot establish "nothing internal", and here it invented
     * a failure instead of missing one. Either way it is the wrong instrument (review, 2026-08-31).
     */
    expect(Object.keys(res.body).sort()).toEqual(['error', 'message', 'requestId', 'statusCode']);
    expect(res.body.message).toBe('this account cannot own an event source; please contact support');
    expect(res.body.error).toBe('Internal Server Error');
    expect(res.body.statusCode).toBe(500);
    // The correlation id is opaque and is the operator's join key — asserted as a SHAPE, never as content.
    // `/^[0-9a-f-]{36}$/` was not that shape: it accepts 36 hyphens and any hyphen placement (review, 2026-08-31).
    expect(res.body.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });
});
