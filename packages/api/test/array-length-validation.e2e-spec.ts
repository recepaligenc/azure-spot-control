/**
 * §5.5 negative-security tests for two DTO array fields whose LENGTH was previously unvalidated (U6-MEM-4).
 *
 * WHAT WAS WRONG. `SetAccessModeDto.appPorts` and `PutDefaultsDto.enabledWorkloads` validated their ELEMENTS
 * (`@IsInt`/`@IsIn` with `{ each: true }`) but not the array's length — and `enabledWorkloads` did not even assert
 * `@IsArray`. Elsewhere in this repo the same shape carries `@ArrayMaxSize` (`cidrs`, `days`), so this was a gap in an
 * established convention rather than a deliberate choice. §5.1 requires bounding length at a trust boundary.
 *
 * HOW IT WAS FOUND, because the method matters more than the bug. Neither a test nor a review caught it. It surfaced
 * while writing the *justification column* for these two fields in the in-memory accumulation inventory: the sentence
 * "and the array is size-validated" turned out to be false when checked against the decorators. Being forced to write
 * down WHY something is bounded is what exposed that it wasn't — which is the entire argument for that gate.
 *
 * Each case asserts the request is REJECTED and that NO side effect ran (§5.5) — a validation error that still wrote
 * would be worse than no validation, because it would look safe.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';

const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'arrlen-admin', password: PW };

describe('§5.5 — array LENGTH is bounded at the trust boundary (U6-MEM-4)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn);
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    await seedUser(app, ADMIN.username, await AuthService.hash(PW), 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(ADMIN).expect(200);
    await agent.post('/api/orgs').set('x-csrf-token', body.csrfToken).send({ name: 'ArrLen Org' }).expect(201);
    return { agent, csrf: body.csrfToken as string };
  }

  /**
   * `appPorts` lives on `SetAccessModeDto` → `PUT /api/v1/mt/vms/:id/access-mode`. Validation runs BEFORE the handler,
   * so the 400-vs-404 distinction is the sharpest available assertion: a 400 proves the request died at the DTO, and a
   * 404 proves it got past validation into the handler. That makes "no side effect ran" structural rather than
   * inferred — the handler was never entered — and needs no VM fixture.
   */
  it('access-mode: an OVER-LENGTH appPorts array dies at validation (400), never reaching the handler', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    // 5 000 individually VALID ports: every element passes `@IsInt`/`@Min`/`@Max`, so only a length bound stops it.
    // 4000..8999 — deliberately ABOVE both management ports (22, 3389). The first version of this test used
    // 1000..5999, which CONTAINS 3389, so the service rejected it as `invalid_app_ports` and the test returned 400
    // whether or not the length bound existed: green, and proving nothing. Mutation-testing the decorator away is
    // what exposed that, and it is the reason a negative test must be shown to FAIL.
    const flood = Array.from({ length: 5_000 }, (_, i) => 4_000 + i);
    await agent.put('/api/v1/mt/vms/no-such-vm/access-mode').set('x-csrf-token', csrf)
      .send({ mode: 'public', appPorts: flood }).expect(400);
  });

  it('access-mode: a within-bound appPorts array PASSES validation (404 from the handler) — the bound must not over-reject', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    // 404, not 400: validation accepted the payload and the handler then failed to find the VM. If this returned 400
    // the bound would be rejecting legitimate input, which is the failure mode a max-size test can easily hide.
    await agent.put('/api/v1/mt/vms/no-such-vm/access-mode').set('x-csrf-token', csrf)
      .send({ mode: 'public', appPorts: [80, 443, 8080] }).expect(404);
  });

  it('access-mode: exactly AT the bound passes, one over fails — the boundary itself is pinned', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    // Start at 1000 so the set avoids the MANAGEMENT ports (22 / 3389) that `validateAppPorts` rejects for a domain
    // reason — a naive 1..64 range fails at the service, not the DTO, and would have "passed" this test for the wrong
    // reason. (It failed instead, which is how the domain rule got read rather than assumed.)
    const atCap = Array.from({ length: 64 }, (_, i) => 1_000 + i);
    await agent.put('/api/v1/mt/vms/no-such-vm/access-mode').set('x-csrf-token', csrf)
      .send({ mode: 'public', appPorts: atCap }).expect(404); // through validation
    await agent.put('/api/v1/mt/vms/no-such-vm/access-mode').set('x-csrf-token', csrf)
      .send({ mode: 'public', appPorts: [...atCap, 2_000] }).expect(400); // 65 entries — one too many
  });

  /**
   * `enabledWorkloads` accepts `interactive | serving | k8s`. The first version of these tests repeated `'generic'`,
   * which is NOT a valid workload — so every request was rejected by `@IsIn` and returned 400 no matter what the
   * length rules said. Both tests were green and both proved nothing. Mutation-testing the decorator away is what
   * exposed it.
   */
  it('idle-defaults: an OVER-LENGTH enabledWorkloads array is rejected, and the defaults are NOT changed', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    const before = (await agent.get('/api/mt/idle/defaults').expect(200)).body;

    // 100 copies of a VALID workload: every element passes `@IsIn`, so only the length bound can reject this.
    const flood = Array.from({ length: 100 }, () => 'interactive');
    await agent.put('/api/mt/idle/defaults').set('x-csrf-token', csrf).send({ enabledWorkloads: flood }).expect(400);

    expect((await agent.get('/api/mt/idle/defaults').expect(200)).body).toEqual(before); // no side effect
  });

  it('idle-defaults: the full valid set is still accepted — the bound must not over-reject', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.put('/api/mt/idle/defaults').set('x-csrf-token', csrf)
      .send({ enabledWorkloads: ['interactive', 'serving', 'k8s'] }).expect(200);
  });

  it('idle-defaults: a NON-array enabledWorkloads is rejected', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    const before = (await agent.get('/api/mt/idle/defaults').expect(200)).body;
    await agent.put('/api/mt/idle/defaults').set('x-csrf-token', csrf).send({ enabledWorkloads: 'interactive' }).expect(400);
    expect((await agent.get('/api/mt/idle/defaults').expect(200)).body).toEqual(before);
    // HONEST NOTE: `@IsIn(..., { each: true })` already rejects a non-array on its own, so the `@IsArray` added in
    // U6-MEM-4 is defence-in-depth here, not a behaviour change — this case passes with or without it. Kept because
    // the assertion is worth having; labelled so nobody reads it as evidence for that decorator.
  });
});
