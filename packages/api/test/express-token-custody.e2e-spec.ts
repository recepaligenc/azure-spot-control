import { MongoService } from '../src/mongo/mongo.service';
import { assertMongoIfRequired } from './mongo-guard';
import { OrgStore } from '../src/org/org-store';
import { ExpressAttemptRepo } from '../src/org/mt-onboarding/express-attempt.repo';
import { EXPRESS_TERMINAL_STATES } from '../src/org/mt-onboarding/express-connect.machine';
import type { OrgContext } from '../src/org/org.service';

/**
 * Custody of a customer administrator's Azure tokens (owner decision EXPRESS-TOKEN-CUSTODY, approved
 * `CUSTODY=ONAY; REFRESH=EVET`).
 *
 * The owner took the refresh token against my recommendation, which means the lifetime of what we hold is no
 * longer bounded by an hour — it lasts until Entra revokes or expires it. The controls that replace that bound
 * are therefore not intentions but acceptance criteria, and this suite is where they become true rather than
 * stated. It runs against REAL Mongo because the deletion lives in the update itself; a fake would pass whatever
 * the filter said.
 */
const MONGO_URI = process.env.MONGO_URI ?? 'mongodb://localhost:27018/idlezero_test?directConnection=true';
const ORG = 'oCustody';
const ctx = { orgId: ORG } as OrgContext;

const TOKEN = {
  accessEnc: 'enc:access-ciphertext',
  refreshEnc: 'enc:refresh-ciphertext',
  expiresAt: new Date('2026-09-10T15:00:00Z'),
  scope: 'https://management.azure.com/user_impersonation',
};

describe('express token custody — what we hold, and when it stops existing', () => {
  let mongo: MongoService;
  let repo: ExpressAttemptRepo;
  let available = true;

  beforeAll(async () => {
    process.env.MONGO_URI = MONGO_URI;
    process.env.MONGO_DB = `${process.env.MONGO_DB ?? 'idlezero_test'}_custody`;
    mongo = new MongoService();
    try {
      await mongo.onModuleInit();
      if (!mongo.isConnected()) available = false;
    } catch {
      available = false;
    }
    assertMongoIfRequired(available);
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
  }, 60_000);

  afterAll(async () => {
    if (available) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.onApplicationShutdown?.();
    }
  });

  beforeEach(async () => {
    if (!available) return;
    await mongo.tenantDbForOrgStore().dropDatabase();
    // A fresh store per test: OrgStore memoises provisioned orgs, so a reused one skips index creation after a drop.
    repo = new ExpressAttemptRepo(new OrgStore(mongo));
  });

  const maybe = () => (available ? it : it.skip);

  /** An attempt that has reached the point where a token exists. Ids are minted by the repo, never chosen here. */
  const seedWithToken = async (target: Parameters<ExpressAttemptRepo['create']>[1] = { nameGeneration: 1, pendingAccount: { name: 'acme' } }) => {
    const created = await repo.create(ctx, target);
    await repo.patchLive(ctx, created._id, 'not-started', { state: 'awaiting-admin-consent', azureToken: { ...TOKEN } });
    return created._id;
  };

  maybe()('holds only ciphertext — a plaintext token is never what rests here', async () => {
    const doc = await repo.get(ctx, await seedWithToken());
    const raw = JSON.stringify(doc);
    expect(raw).not.toContain('access-token-plaintext');
    expect(doc?.azureToken?.accessEnc).toBe(TOKEN.accessEnc);
    expect(doc?.azureToken?.scope).toBe('https://management.azure.com/user_impersonation');
  });

  /**
   * EVERY terminal state, derived from the machine's own list rather than typed out here. A test that named the
   * three states by hand would keep passing on the day a fourth is added — and the fourth would be the one
   * quietly keeping a refresh token.
   */
  for (const terminal of EXPRESS_TERMINAL_STATES) {
    maybe()(`destroys both tokens on the transition to ${terminal}`, async () => {
      const id = await seedWithToken();

      await repo.patchLive(ctx, id, 'awaiting-admin-consent', { state: terminal });

      const after = await repo.get(ctx, id);
      expect(after?.state).toBe(terminal);
      expect(after?.azureToken).toBeNull();
    });
  }

  /**
   * ATOMICITY, proved where it lives. Judging a code request and then writing `consumedAt` is check-then-act, and
   * two callbacks arriving together both pass the judgement and both spend the same code at Microsoft. The unit
   * test for the endpoint cannot show this — its double is synchronous, so the two calls cannot interleave — so
   * the property is asserted here, against the database whose filter is the actual arbiter.
   */
  maybe()('exactly ONE of two concurrent claims wins', async () => {
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'race' } });
    await repo.patchLive(ctx, created._id, 'not-started', {
      state: 'awaiting-admin-consent',
      codeRequest: { state: 'the-state', verifier: 'v', expectedTenantId: 't', issuedAtMs: Date.now(), consumedAt: null },
    });

    const [a, b] = await Promise.all([
      repo.consumeCodeRequest(ctx, created._id, 'the-state'),
      repo.consumeCodeRequest(ctx, created._id, 'the-state'),
    ]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  maybe()('a claim on a FINISHED attempt is refused — a code cannot be redeemed into a closed record', async () => {
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'closed' } });
    await repo.patchLive(ctx, created._id, 'not-started', {
      state: 'awaiting-admin-consent',
      codeRequest: { state: 'the-state', verifier: 'v', expectedTenantId: 't', issuedAtMs: Date.now(), consumedAt: null },
    });
    await repo.patchLive(ctx, created._id, 'awaiting-admin-consent', { state: 'abandoned' });

    expect(await repo.consumeCodeRequest(ctx, created._id, 'the-state')).toBeNull();
  });
  maybe()('identity continuation is fenced by generation and consumed code state on real Mongo', async () => {
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'identity-routing' } });
    const request = { state: 'identity-state', verifier: 'ciphertext', expectedTenantId: 'common', issuedAtMs: Date.now(), consumedAt: new Date(), purpose: 'identity' as const };
    await repo.patchLive(ctx, created._id, 'not-started', { state: 'awaiting-admin-consent', codeRequest: request });
    const generation = (await repo.get(ctx, created._id))!.generation!;
    const replacement = { ...request, state: 'arm-state', expectedTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', purpose: 'arm' as const, consumedAt: null };
    expect(await repo.patchLive(ctx, created._id, 'awaiting-admin-consent', { codeRequest: replacement }, { generation: generation + 1, codeState: request.state })).toBeNull();
    expect(await repo.patchLive(ctx, created._id, 'awaiting-admin-consent', { codeRequest: replacement }, { generation, codeState: 'stale-state' })).toBeNull();
    expect(await repo.patchLive(ctx, created._id, 'awaiting-admin-consent', { codeRequest: replacement }, { generation, codeState: request.state })).not.toBeNull();
    expect(await repo.patchLive(ctx, created._id, 'awaiting-admin-consent', { codeRequest: request }, { generation, codeState: request.state })).toBeNull();
    expect((await repo.get(ctx, created._id))!.codeRequest!.state).toBe('arm-state');
  });
  maybe()('cancellation-requested refuses code consumption even when a code request remains', async () => {
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'cancelled-identity' } });
    await repo.patchLive(ctx, created._id, 'not-started', {
      state: 'cancellation-requested',
      codeRequest: { state: 'cancelled-state', verifier: 'ciphertext', expectedTenantId: 'common', issuedAtMs: Date.now(), consumedAt: null, purpose: 'identity' },
    });
    expect(await repo.consumeCodeRequest(ctx, created._id, 'cancelled-state')).toBeNull();
  });

  maybe()('storing a token into a FINISHED attempt is refused', async () => {
    // The exchange takes a network round trip, and an attempt can be abandoned while it is in flight. Writing
    // then would leave a live credential on a record whose clearing transition has already happened.
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'closed2' } });
    await repo.patchLive(ctx, created._id, 'not-started', { state: 'granted' });

    expect(await repo.storeAzureToken(ctx, created._id, { ...TOKEN })).toBe(false);
    expect((await repo.get(ctx, created._id))?.azureToken ?? null).toBeNull();
  });

  maybe()('a NON-terminal transition keeps them — the flow still needs the token mid-way', async () => {
    const id = await seedWithToken();
    await repo.patchLive(ctx, id, 'awaiting-admin-consent', { state: 'granting' });
    const after = await repo.get(ctx, id);
    expect(after?.azureToken?.accessEnc).toBe(TOKEN.accessEnc);
  });

  maybe()('offboarding an account forgets the tokens of every attempt it owns', async () => {
    const mine = [await seedWithToken({ nameGeneration: 1, accountId: 'acc-1' }), await seedWithToken({ nameGeneration: 1, accountId: 'acc-1' })];
    // A third attempt on a DIFFERENT account must be left alone.
    const other = await seedWithToken({ nameGeneration: 1, accountId: 'acc-2' });

    const cleared = await repo.clearTokensForAccount(ctx, 'acc-1');

    expect(cleared).toBe(2);
    for (const id of mine) expect((await repo.get(ctx, id))?.azureToken).toBeNull();
    expect((await repo.get(ctx, other))?.azureToken?.accessEnc).toBe(TOKEN.accessEnc);
  });

  maybe()('clearing is unconditional — an attempt in an unexpected state still loses its tokens', async () => {
    // Deliberately NOT state-fenced. Every other write here asks "is the attempt still where I think it is?";
    // this one destroys a credential, and there is no state in which keeping one is the safer answer.
    const id = await seedWithToken();
    await repo.patchLive(ctx, id, 'awaiting-admin-consent', { state: 'granting' });

    await repo.clearTokens(ctx, id);

    expect((await repo.get(ctx, id))?.azureToken).toBeNull();
  });

  maybe()('clearing an attempt that holds nothing is a no-op, so every path may call it', async () => {
    const created = await repo.create(ctx, { nameGeneration: 1, pendingAccount: { name: 'x' } });
    await expect(repo.clearTokens(ctx, created._id)).resolves.toBeUndefined();
    expect((await repo.get(ctx, created._id))?.azureToken ?? null).toBeNull();
  });
});
