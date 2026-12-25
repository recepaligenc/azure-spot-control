import { localTestMongoPort } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import type { AccountDoc } from '../src/org/repos/accounts.repo';
import { ExpressAttemptRepo, type ExpressAttemptDoc } from '../src/org/mt-onboarding/express-attempt.repo';
import { ExpressGrantOperationRepo } from '../src/org/mt-onboarding/express-grant-operation.repo';
import { ExpressRecoveryService } from '../src/org/mt-onboarding/express-recovery.service';
import { EntraExpressArmPort } from '../src/org/mt-onboarding/express-arm.adapter';
import { assignmentIdFor } from '../src/org/mt-onboarding/express-grant-writer';
import { expressCostRoleDefinition, expressRoleDefinition } from '../src/org/mt-onboarding/express-role-definition';
import { AllowedNames, type UsableNames } from '../src/azure/ownership-names';
import type { ExpressGrantJournalEntryV2 } from '../../contracts/src/m7-express-connect';

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const TENANT = 'bbbbbbbb-2222-3333-4444-555555555555';
const PRINCIPAL = 'cccccccc-3333-4444-5555-666666666666';
const CLIENT = 'dddddddd-4444-5555-6666-777777777777';
const SCOPE = `/subscriptions/${SUB}/resourceGroups/rg-recovery`;
const SUB_SCOPE = `/subscriptions/${SUB}`;
const DIGEST = 'approved-recovery-preview';
const CREDENTIAL = { v: 1 as const, clientId: CLIENT, principalId: PRINCIPAL, credentialRef: 'express-app-test' };
const realFetch = globalThis.fetch;

function isRecoveryTestDatabase(env: NodeJS.ProcessEnv): boolean {
  try {
    const uri = new URL(env.MONGO_URI ?? '');
    if (env.NODE_ENV !== 'test' || uri.protocol !== 'mongodb:' || uri.username || uri.password ||
        !['localhost', '127.0.0.1'].includes(uri.hostname)) return false;
    // scripts/e2e.sh owns random worker databases on 27018. GitHub CI instead owns idlezero_test on 27017.
    return (uri.port === localTestMongoPort(env) && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(env.MONGO_DB ?? '')) ||
      (env.CI === 'true' && uri.port === '27017' && /^idlezero_test_w\d+$/.test(env.MONGO_DB ?? ''));
  } catch { return false; }
}

describe('recovery test database boundary', () => {
  const local = { NODE_ENV: 'test', MONGO_URI: 'mongodb://localhost:27018/idlezero_test?directConnection=true', MONGO_DB: 'idlezero_e2e_0123456789abcdef_w1' };
  it.each([
    ['local wrapper worker', local, true],
    ['explicit CI worker', { ...local, CI: 'true', MONGO_URI: 'mongodb://localhost:27017/idlezero_test?directConnection=true', MONGO_DB: 'idlezero_test_w1' }, true],
    ['CI name without CI marker', { ...local, MONGO_URI: 'mongodb://localhost:27017/idlezero_test', MONGO_DB: 'idlezero_test_w1' }, false],
    ['CI name on the wrong endpoint', { ...local, CI: 'true', MONGO_DB: 'idlezero_test_w1' }, false],
    ['foreign database host', { ...local, MONGO_URI: 'mongodb://foreign:27018/idlezero_test' }, false],
    ['application database name', { ...local, MONGO_DB: 'idlezero' }, false],
    ['application database name from before the rename', { ...local, MONGO_DB: 'spotctl' }, false], // rename-keep
    ['production mode', { ...local, NODE_ENV: 'production' }, false],
    ['missing URI', { ...local, MONGO_URI: '' }, false],
  ] as const)('%s is accepted=%s', (_name, env, allowed) => {
    expect(isRecoveryTestDatabase(env)).toBe(allowed);
  });
});

// These are the real adapter's four deterministic resources, not a substitute grant implementation.
// OSS-P2-005: once per name generation. The setup's STORED generation decides, so generation 2 here is also the proof that
// a build whose setting is 1 finishes a generation-2 setup with the IdleZero names.
const targetsFor = (generation: 1 | 2) => [
  [SCOPE, expressRoleDefinition(SCOPE, generation)],
  [SUB_SCOPE, expressCostRoleDefinition(SUB, generation)],
] as const;
const pathsFor = (generation: 1 | 2) => targetsFor(generation).flatMap(([scope, spec]) => {
  const definition = `${scope}/providers/Microsoft.Authorization/roleDefinitions/${assignmentIdFor(scope, 'role-definition', spec.roleName)}`;
  return [definition, `${scope}/providers/Microsoft.Authorization/roleAssignments/${assignmentIdFor(scope, PRINCIPAL, definition)}`];
});
const POINTS = ['machine definition', 'machine assignment', 'cost definition', 'cost assignment'];

/** Only this in-memory transport models Azure. Adapter, Mongo claims/journal/recovery and transaction are real.
 * An interruption deliberately omits request-level fail/finally cleanup, modelling the durable state after
 * process loss. It does not send SIGKILL, call live Azure, or prove Azure propagation behaviour.
 */
class ArmModel {
  constructor(private readonly paths: readonly string[]) {}
  readonly resources = new Map<string, { properties: Record<string, unknown> }>();
  readonly writes: string[] = [];
  readonly requests: Array<{ method: string; path: string }> = [];
  loseAcknowledgementAt?: number;
  refuseAt?: number;
  beforeMissingRead?: (path: string) => Promise<void>;
  afterPersist?: (path: string) => Promise<void>;

  install() {
    (globalThis as { fetch: unknown }).fetch = jest.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = new URL(String(input));
      if (url.origin !== 'https://management.azure.com' || url.search !== '?api-version=2022-04-01' || !this.paths.includes(url.pathname)) {
        throw new Error('unexpected network destination in isolated ARM model');
      }
      const path = url.pathname, method = init?.method ?? 'GET';
      this.requests.push({ method, path });
      const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (method === 'PUT') {
        if (this.refuseAt === this.paths.indexOf(path) + 1) return respond(403, { error: { code: 'AuthorizationFailed' } });
        const body = JSON.parse(init!.body!) as { properties: Record<string, unknown> };
        this.resources.set(path, body);
        this.writes.push(path);
        await this.afterPersist?.(path);
        if (this.loseAcknowledgementAt === this.writes.length) throw new Error('simulated process loss after provider commit');
        return respond(201, body);
      }
      if (method !== 'GET') throw new Error('unexpected ARM mutation in recovery test');
      const body = this.resources.get(path);
      if (!body) { await this.beforeMissingRead?.(path); return respond(404, {}); }
      return respond(200, { properties: { ...body.properties, ...(path.includes('/roleAssignments/')
        ? { scope: path.split('/providers/')[0], roleDefinitionId: String(body.properties.roleDefinitionId)
          .replace(/\/resourceGroups\/[^/]+(?=\/providers\/Microsoft\.Authorization\/roleDefinitions\/)/i, '') } : {}) } });
    });
  }
}

describe.each([1, 2] as const)('Express four-write crash recovery with the real adapter and Mongo journal, name generation %s', (generation) => {
  const PATHS = pathsFor(generation);
  const names: UsableNames = generation === 1 ? 1 : new AllowedNames(2);
  let mongo: MongoService, store: OrgStore, orgs: OrgService;
  let attempts: ExpressAttemptRepo, operations: ExpressGrantOperationRepo;
  let ctx: OrgContext, model: ArmModel, previousGate: string | undefined;

  beforeAll(async () => {
    // This suite drops its worker's disposable database. Never silently select an application database.
    if (!isRecoveryTestDatabase(process.env)) {
      throw new Error('Recovery requires scripts/e2e.sh isolated Mongo or the explicit local CI worker database');
    }
    mongo = new MongoService();
    await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('A real Mongo replica set is required for grant recovery');
  }, 60_000);

  beforeEach(async () => {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); orgs = new OrgService(mongo);
    const org = await orgs.createOrg({ name: 'recovery test' }, 'recovery-admin');
    ctx = { orgId: org._id, userId: 'recovery-admin', role: 'org-admin', subtreeIds: [org._id] };
    attempts = new ExpressAttemptRepo(store); operations = new ExpressGrantOperationRepo(store, mongo);
    model = new ArmModel(PATHS); model.install();
    previousGate = process.env.ALLOW_LIVE_ROLE_GRANT;
    // Enabled only after installing an exhaustive local transport. No real credential is ever available.
    process.env.ALLOW_LIVE_ROLE_GRANT = 'true';
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (previousGate === undefined) delete process.env.ALLOW_LIVE_ROLE_GRANT;
    else process.env.ALLOW_LIVE_ROLE_GRANT = previousGate;
  });

  afterAll(async () => {
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const rawAttempts = () => store.for(ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
  const accounts = () => store.for(ctx.orgId).collection<AccountDoc>('accounts');
  const adapter = () => new EntraExpressArmPort(async () => 'isolated-installer-token', async () => PRINCIPAL);
  const expireLease = (id: string) => rawAttempts().updateOne({ _id: id } as never,
    { $set: { 'operation.leaseUntil': new Date(Date.now() - 1_000) } } as never);
  const recover = () => new ExpressRecoveryService(orgs, store).runOnce();
  const progress = (doc: ExpressAttemptDoc) => (entry: ExpressGrantJournalEntryV2, before: boolean) =>
    operations.checkpoint(ctx, doc._id, doc.operation!.owner, entry, before);

  async function seed(): Promise<ExpressAttemptDoc> {
    const doc = await attempts.create(ctx, { nameGeneration: names, pendingAccount: { name: 'Recovered Azure account' } });
    await attempts.patchLive(ctx, doc._id, 'not-started', {
      state: 'granting', consentedTenantId: TENANT, scope: SCOPE, appPrincipalId: PRINCIPAL,
      selectedSubscriptionId: SUB,
      preview: { v: 2, tenantId: TENANT, clientId: CLIENT, scope: SCOPE,
        machineActions: expressRoleDefinition(SCOPE, generation).actions, costActions: expressCostRoleDefinition(SUB, generation).actions,
        costScope: SUB_SCOPE, digest: DIGEST },
      azureToken: { accessEnc: 'encrypted-test-access', refreshEnc: 'encrypted-test-refresh',
        expiresAt: new Date(Date.now() + 60_000), scope: 'https://management.azure.com/user_impersonation' },
    });
    const claim = await operations.claim(ctx, doc._id, DIGEST);
    expect(claim?.operation?.status).toBe('running');
    return claim!;
  }

  async function retryAndComplete(id: string) {
    // New local instances share only durable Mongo state and the provider model's persisted resources.
    attempts = new ExpressAttemptRepo(new OrgStore(mongo));
    operations = new ExpressGrantOperationRepo(new OrgStore(mongo), mongo);
    const claim = await operations.claim(ctx, id, DIGEST);
    expect(claim).not.toBeNull();
    const evidence = await adapter().grant(ctx.orgId, id, SCOPE, progress(claim!), undefined, generation);
    const saved = await operations.complete(ctx, claim!, claim!.operation!.owner, evidence, CREDENTIAL, undefined, names);
    expect(saved).toMatchObject({ state: 'granted', azureToken: null, operation: { status: 'complete' } });
    expect(evidence).toMatchObject({ scope: SCOPE, cost: { scope: SUB_SCOPE } });
    expect(evidence.roleDefinitionId).toBe(PATHS[0]);
    expect(evidence.assignmentId).toBe(PATHS[1].split('/').pop());
    expect(evidence.cost?.roleDefinitionId).toBe(PATHS[2]);
    expect(evidence.cost?.assignmentId).toBe(PATHS[3].split('/').pop());
    expect(await accounts().countDocuments({})).toBe(1);
    expect(await accounts().findOne({ _id: saved!.accountId! } as never)).toMatchObject({
      source: 'express-app', scopeRg: 'rg-recovery', subscriptionId: SUB, azureTenantId: TENANT,
      expressCredential: CREDENTIAL,
    });
    // The account's code carries the same generation as its roles, whatever interrupted the setup.
    const account = await accounts().findOne({ _id: saved!.accountId! } as never);
    expect(account!.spOrgNonce).toMatch(generation === 1 ? /^n[0-9a-f]{24}$/ : /^i[0-9a-f]{24}$/);
    expect(saved!.nameGeneration ?? 1).toBe(generation);
    for (const path of [PATHS[0], PATHS[2]]) expect(String(model.resources.get(path)!.properties.roleName).startsWith('IdleZero')).toBe(generation === 2);
    expect(await operations.complete(ctx, claim!, claim!.operation!.owner, evidence, CREDENTIAL, undefined, names)).toBeNull();
    expect(await accounts().countDocuments({})).toBe(1);
    expect(model.writes).toEqual(PATHS);
    expect(model.requests.every(r => r.method === 'GET' || r.method === 'PUT')).toBe(true);
    return saved!;
  }

  for (const window of ['provider commit before acknowledgement', 'durable journal checkpoint'] as const) {
    it.each(POINTS.map((name, i) => [name, i + 1] as const))('recovers %s after ' + window, async (_name, point) => {
      const claim = await seed();
      if (window === 'provider commit before acknowledgement') model.loseAcknowledgementAt = point;
      let effectsJournaled = 0;
      await expect(adapter().grant(ctx.orgId, claim._id, SCOPE, async (entry, before) => {
        await progress(claim)(entry, before);
        if (entry.stage === 'definition-written' || entry.stage === 'assignment-written') {
          if (++effectsJournaled === point && window === 'durable journal checkpoint') throw new Error('simulated process loss after journal commit');
        }
      }, undefined, generation)).rejects.toThrow();
      const interrupted = await attempts.get(ctx, claim._id);
      expect(model.writes).toEqual(PATHS.slice(0, point));
      expect(model.resources.size).toBe(point);
      expect(interrupted).toMatchObject({ state: 'granting', accountId: null, evidence: null, operation: { status: 'running' } });
      expect(await accounts().countDocuments({})).toBe(0);
      const journal = interrupted!.operation!.journal;
      expect(journal.filter(e => e.stage === 'definition-written' || e.stage === 'assignment-written')).toHaveLength(
        window === 'durable journal checkpoint' ? point : point - 1);
      expect(await operations.claim(ctx, claim._id, DIGEST)).toBeNull();
      await recover(); // A live claim is never stolen just because a request disappeared.
      expect((await attempts.get(ctx, claim._id))?.operation?.status).toBe('running');
      await expireLease(claim._id); await recover();
      expect(await attempts.get(ctx, claim._id)).toMatchObject({ state: 'recovery-required', operation: { status: 'recovery-required', journal } });
      model.loseAcknowledgementAt = undefined;
      const saved = await retryAndComplete(claim._id);
      expect(saved.operation!.owner).not.toBe(claim.operation!.owner);
      if (window === 'provider commit before acknowledgement' && point % 2 === 0) {
        const recoveredKey = PATHS[point - 1].split('/').pop();
        expect(saved.operation!.journal.filter(e => e.key === recoveredKey && e.stage === 'verified').at(-1)?.ownership).toBe('preexisting');
      }
    });
  }

  it('reconciles all four verified resources after loss before the account transaction', async () => {
    const claim = await seed();
    const evidence = await adapter().grant(ctx.orgId, claim._id, SCOPE, progress(claim), undefined, generation);
    expect((await attempts.get(ctx, claim._id))?.operation?.journal.filter(e => e.stage === 'verified')).toHaveLength(2);
    expect(await accounts().countDocuments({})).toBe(0);
    await expireLease(claim._id); await recover();
    await retryAndComplete(claim._id); // Exactly four PUTs total: the retry is read-only at Azure.
    expect(await operations.complete(ctx, claim, claim.operation!.owner, evidence, CREDENTIAL, undefined, names)).toBeNull();
    await expect(operations.checkpoint(ctx, claim._id, claim.operation!.owner,
      (await attempts.get(ctx, claim._id))!.operation!.journal[0], false)).rejects.toThrow(/claim lost/);
  });

  it('keeps a refused final assignment partial and retries only that missing resource', async () => {
    const claim = await seed(); model.refuseAt = 4;
    await expect(adapter().grant(ctx.orgId, claim._id, SCOPE, progress(claim), undefined, generation)).rejects.toMatchObject({ kind: 'refused', stage: 'role-assignment' });
    await operations.fail(ctx, claim._id, claim.operation!.owner, false, 'assignment-refused');
    expect(await attempts.get(ctx, claim._id)).toMatchObject({ state: 'partial', failureReason: 'assignment-refused', operation: { status: 'partial' } });
    expect(model.writes).toEqual(PATHS.slice(0, 3));
    expect(await accounts().countDocuments({})).toBe(0);
    model.refuseAt = undefined;
    await retryAndComplete(claim._id);
    expect((await attempts.get(ctx, claim._id))?.failureReason).toBeNull();
  });

  it('reuses a preexisting canonical Azure assignment after an empty-journal refusal without another PUT', async () => {
    const first = await seed();
    // Prior provider writes exist independently of this attempt's journal (the live incident shape).
    const evidence = await adapter().grant(ctx.orgId, first._id, SCOPE, undefined, undefined, generation);
    expect((await attempts.get(ctx, first._id))?.operation?.journal).toEqual([]);
    expect(model.writes).toEqual(PATHS);
    await operations.fail(ctx, first._id, first.operation!.owner, false, 'grant-identity-mismatch');
    const retry = await operations.claim(ctx, first._id, DIGEST);
    expect(retry?.failureReason).toBeNull();
    expect(retry?.operation?.owner).not.toBe(first.operation!.owner);
    // A delayed failure from the old worker cannot overwrite the new claim or its error state.
    await operations.fail(ctx, first._id, first.operation!.owner, false, 'assignment-refused');
    expect((await attempts.get(ctx, first._id))?.failureReason).toBeNull();
    const recovered = await adapter().grant(ctx.orgId, first._id, SCOPE, progress(retry!), undefined, generation);
    expect(recovered.assignmentId).toBe(evidence.assignmentId);
    expect(recovered.roleDefinitionId).toBe(evidence.roleDefinitionId);
    expect(model.writes).toEqual(PATHS);
    expect(await operations.complete(ctx, retry!, retry!.operation!.owner, recovered, CREDENTIAL, undefined, names)).toMatchObject({ state: 'granted', failureReason: null });
    expect(await accounts().countDocuments({})).toBe(1);
    expect((await attempts.get(ctx, first._id))?.operation?.journal.filter(e => e.stage === 'verified')).toHaveLength(2);
  });

  it.each(POINTS.map((name, i) => [name, i + 1] as const))('holds cancellation during an in-flight %s write without claiming rollback', async (_name, point) => {
    const claim = await seed();
    model.afterPersist = async path => { if (path === PATHS[point - 1]) await operations.cancel(ctx, claim._id); };
    const result = await adapter().grant(ctx.orgId, claim._id, SCOPE, progress(claim), undefined, generation)
      .then(evidence => ({ evidence, error: null }), (error: Error) => ({ evidence: null, error }));
    if (point < 4) expect(result.error?.message).toMatch(/claim lost or cancellation requested/);
    else {
      // Azure can finish the last in-flight write. The local completion transaction still refuses cancellation.
      expect(result.evidence).not.toBeNull();
      expect(await operations.complete(ctx, claim, claim.operation!.owner, result.evidence!, CREDENTIAL, undefined, names)).toBeNull();
    }
    await operations.fail(ctx, claim._id, claim.operation!.owner, true);
    const held = await attempts.get(ctx, claim._id);
    expect(held).toMatchObject({ state: 'recovery-required', azureToken: null, operation: { cancellationRequested: true } });
    expect(held!.operation!.journal.filter(e => e.stage === 'definition-written' || e.stage === 'assignment-written')).toHaveLength(point);
    expect(model.writes).toEqual(PATHS.slice(0, point));
    expect(model.resources.size).toBe(point);
    expect(model.requests.some(r => r.method === 'DELETE')).toBe(false);
    expect(await accounts().countDocuments({})).toBe(0);
    expect(await operations.claim(ctx, claim._id, DIGEST)).toBeNull();
  });

  for (const mode of ['cancel', 'expire lease', 'replace owner'] as const) {
    it.each([['machine', 0], ['cost', 2]] as const)('fences %s definition PUT when lookup overlaps ' + mode, async (_role, target) => {
      const claim = await seed();
      model.beforeMissingRead = async path => {
        if (path !== PATHS[target]) return;
        if (mode === 'cancel') await operations.cancel(ctx, claim._id);
        else {
          await expireLease(claim._id);
          if (mode === 'replace owner') expect((await operations.claim(ctx, claim._id, DIGEST))?.operation?.owner).not.toBe(claim.operation!.owner);
        }
      };
      await expect(adapter().grant(ctx.orgId, claim._id, SCOPE, progress(claim), undefined, generation)).rejects.toThrow(/claim lost or cancellation requested/);
      expect(model.writes).toEqual(PATHS.slice(0, target));
      expect(await accounts().countDocuments({})).toBe(0);
      if (mode === 'cancel') {
        await operations.fail(ctx, claim._id, claim.operation!.owner, true);
        expect(await attempts.get(ctx, claim._id)).toMatchObject({ state: 'recovery-required', azureToken: null, operation: { cancellationRequested: true } });
        expect(await operations.claim(ctx, claim._id, DIGEST)).toBeNull();
      } else if (mode === 'expire lease') {
        await recover();
        expect((await attempts.get(ctx, claim._id))?.state).toBe('recovery-required');
      }
    });
  }
});
