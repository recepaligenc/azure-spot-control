import { localTestMongoPort } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService, type OrgContext } from '../src/org/org.service';
import type { AccountDoc } from '../src/org/repos/accounts.repo';
import { ExpressAttemptRepo, type ExpressAttemptDoc } from '../src/org/mt-onboarding/express-attempt.repo';
import { ExpressGrantOperationRepo } from '../src/org/mt-onboarding/express-grant-operation.repo';
import {
  ExpressTargetLeaseRepo, ExpressTargetSuperseded, ExpressTargetTakenOver, expressTargetKey, type ExpressTargetLeaseDoc, type HeldTargetLease,
} from '../src/org/mt-onboarding/express-target-lease.repo';
import { ExpressRecoveryService } from '../src/org/mt-onboarding/express-recovery.service';
import { bindExpressAccount } from '../src/org/mt-onboarding/express-account-binding';
import type { ClientSession } from 'mongodb';
import { providerResultLine, type ExpressGrantEvidenceV1 } from '../../contracts/src/m7-express-connect';
import { providerUncertain } from '../../contracts/src/express-provider-readiness';

/**
 * GRANT-1 W2 against a REAL replica set (AC4): one lease per target, an epoch that a takeover changes, completion
 * that a SUPERSEDED owner cannot win in either order, and one express account per target. Mongo's own write
 * serialisation is what the design relies on, so it is exercised here rather than mocked.
 */
const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const TENANT = 'bbbbbbbb-2222-3333-4444-555555555555';
const PRINCIPAL = 'cccccccc-3333-4444-5555-666666666666';
const CLIENT = 'dddddddd-4444-5555-6666-777777777777';
const SCOPE = `/subscriptions/${SUB}/resourceGroups/rg-lease`;
const CREDENTIAL = { v: 1 as const, clientId: CLIENT, principalId: PRINCIPAL, credentialRef: 'express-app-test' };

function isIsolatedTestDatabase(env: NodeJS.ProcessEnv): boolean {
  try {
    const uri = new URL(env.MONGO_URI ?? '');
    if (env.NODE_ENV !== 'test' || uri.protocol !== 'mongodb:' || uri.username || uri.password ||
        !['localhost', '127.0.0.1'].includes(uri.hostname)) return false;
    return (uri.port === localTestMongoPort(env) && /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(env.MONGO_DB ?? '')) ||
      (env.CI === 'true' && uri.port === '27017' && /^idlezero_test_w\d+$/.test(env.MONGO_DB ?? ''));
  } catch { return false; }
}

describe('GRANT-1 W2 — target lease, epoch fence and one account per target (real Mongo)', () => {
  let mongo: MongoService; let store: OrgStore; let orgs: OrgService; let ctx: OrgContext;
  let attempts: ExpressAttemptRepo; let leases: ExpressTargetLeaseRepo; let operations: ExpressGrantOperationRepo;

  beforeAll(async () => {
    if (!isIsolatedTestDatabase(process.env)) {
      throw new Error('This suite drops its database: run it through scripts/e2e.sh (isolated Mongo) or the explicit CI worker database');
    }
    mongo = new MongoService();
    await mongo.onModuleInit();
    if (!mongo.isConnected()) throw new Error('A real Mongo replica set is required');
  }, 60_000);

  beforeEach(async () => {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
    store = new OrgStore(mongo); orgs = new OrgService(mongo);
    const org = await orgs.createOrg({ name: 'lease test' }, 'lease-admin');
    ctx = { orgId: org._id, userId: 'lease-admin', role: 'org-admin', subtreeIds: [org._id] };
    attempts = new ExpressAttemptRepo(store); leases = new ExpressTargetLeaseRepo(store);
    operations = new ExpressGrantOperationRepo(store, mongo, leases);
  });

  afterAll(async () => {
    if (mongo?.isConnected()) await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo?.onApplicationShutdown();
  });

  const key = expressTargetKey(TENANT, SUB, SCOPE);
  const leaseDocs = (orgId = ctx.orgId) => store.for(orgId).collection<ExpressTargetLeaseDoc>('express_target_leases');
  const accounts = () => store.for(ctx.orgId).collection<AccountDoc>('accounts');
  const expire = (k = key) => leaseDocs().updateOne({ _id: k } as never, { $set: { leaseUntil: new Date(Date.now() - 1_000) } });
  const evidence = (digest: string): ExpressGrantEvidenceV1 => ({ v: 1, roleDefinitionId: 'role', assignmentId: 'asg', scope: SCOPE,
    verifiedAt: new Date().toISOString(), manifest: { version: 2, digest } });

  /** A new-connection attempt claimed and running, exactly as `grant()` leaves it before its Azure writes. */
  async function claimedNewConnection(name: string): Promise<ExpressAttemptDoc> {
    const doc = await attempts.create(ctx, { nameGeneration: 1, pendingAccount: { name } });
    const digest = `digest-${name}`;
    await attempts.patchLive(ctx, doc._id, 'not-started', {
      state: 'granting', consentedTenantId: TENANT, scope: SCOPE, appPrincipalId: PRINCIPAL, selectedSubscriptionId: SUB,
      preview: { v: 2, tenantId: TENANT, clientId: CLIENT, scope: SCOPE, machineActions: [], costActions: [], costScope: `/subscriptions/${SUB}`, digest },
      azureToken: { accessEnc: 'enc', refreshEnc: 'enc', expiresAt: new Date(Date.now() + 60_000), scope: 'https://management.azure.com/user_impersonation' },
    });
    const claimed = await operations.claim(ctx, doc._id, digest);
    expect(claimed?.operation?.status).toBe('running');
    return claimed!;
  }
  const complete = (doc: ExpressAttemptDoc, lease: HeldTargetLease) =>
    operations.complete(ctx, doc, doc.operation!.owner, evidence(doc.preview!.digest), CREDENTIAL, lease);

  it('claims once, refuses a second live claim, and a takeover after expiry increments the epoch', async () => {
    const a = await leases.claim(ctx, key, 'att-a', 'owner-a', new Date(Date.now() + 60_000));
    expect(a).toEqual({ key, owner: 'owner-a', epoch: 1 });
    expect(await leases.claim(ctx, key, 'att-b', 'owner-b', new Date(Date.now() + 60_000))).toBeNull();
    await expire();
    const b = await leases.claim(ctx, key, 'att-b', 'owner-b', new Date(Date.now() + 60_000));
    expect(b).toEqual({ key, owner: 'owner-b', epoch: 2 });
    await expect(leases.assertHeld(ctx, a!)).rejects.toBeInstanceOf(ExpressTargetTakenOver);
    await expect(leases.assertHeld(ctx, b!)).resolves.toBeUndefined();
  });

  it('mixed-case spellings of one target share ONE lease; the same target in another org is independent', async () => {
    const shouted = expressTargetKey(TENANT.toUpperCase(), SUB.toUpperCase(), SCOPE.toUpperCase() + '/');
    expect(shouted).toBe(key);
    await leases.claim(ctx, key, 'att-a', 'owner-a', new Date(Date.now() + 60_000));
    expect(await leases.claim(ctx, shouted, 'att-b', 'owner-b', new Date(Date.now() + 60_000))).toBeNull();
    const other = await orgs.createOrg({ name: 'other org' }, 'other-admin');
    const otherCtx = { ...ctx, orgId: other._id, subtreeIds: [other._id] };
    expect(await leases.claim(otherCtx, key, 'att-x', 'owner-x', new Date(Date.now() + 60_000))).toEqual({ key, owner: 'owner-x', epoch: 1 });
    // neither org can see the other's lease document
    expect(await leaseDocs(other._id).countDocuments({ attemptId: 'att-a' } as never)).toBe(0);
    expect(await leaseDocs().countDocuments({ attemptId: 'att-x' } as never)).toBe(0);
  });

  it('the target lease does not refuse an EXPIRED but unsuperseded owner — nobody else wrote (recovery has not run)', async () => {
    const a = await claimedNewConnection('first');
    const lease = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await expire();
    await expect(complete(a, lease)).resolves.toMatchObject({ state: 'granted' });
    const saved = await accounts().findOne({ orgId: ctx.orgId } as never);
    expect(saved).toMatchObject({ connectRoute: 'express', expressManifest: { version: 2, digest: 'digest-first', credentialGeneration: 1 } });
  });

  it.each(['A released AFTER B completes', 'A released BEFORE B completes'] as const)('a TAKEN-OVER owner cannot complete — %s; exactly one account; the reason says whether a connection is saved', async (order) => {
    const a = await claimedNewConnection('alpha');
    const leaseA = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await expire(); // A paused past its lease after its last check
    const b = await claimedNewConnection('beta');
    const leaseB = (await leases.claim(ctx, key, b._id, b.operation!.owner, b.operation!.leaseUntil))!;
    expect(leaseB.epoch).toBe(2);
    if (order === 'A released AFTER B completes') {
      await expect(complete(b, leaseB)).resolves.toMatchObject({ state: 'granted' });
      // B's connection is SAVED and read in A's transaction: nothing is left for A to finish
      await expect(complete(a, leaseA)).rejects.toBeInstanceOf(ExpressTargetSuperseded);
    } else {
      // B has only taken over; nothing is saved yet and B may still fail, so A must stay resumable
      await expect(complete(a, leaseA)).rejects.toBeInstanceOf(ExpressTargetTakenOver);
      await expect(complete(b, leaseB)).resolves.toMatchObject({ state: 'granted' });
    }
    const rows = await accounts().find({ orgId: ctx.orgId } as never).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'beta', expressManifest: { digest: 'digest-beta' } });
    // A's attempt was not completed: its journal and state stay for recovery, never a second account
    expect((await attempts.get(ctx, a._id))!.state).not.toBe('granted');
  });

  it('one express account per target even WITHOUT overlap: a later setup that passed its preflight earlier is refused', async () => {
    const a = await claimedNewConnection('early');
    const b = await claimedNewConnection('late'); // both passed the (non-atomic) preflight before either completed
    const leaseA = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await complete(a, leaseA);
    const leaseB = (await leases.claim(ctx, key, b._id, b.operation!.owner, b.operation!.leaseUntil))!; // free again: released
    expect(leaseB.epoch).toBe(2);
    await expect(complete(b, leaseB)).rejects.toBeInstanceOf(ExpressTargetSuperseded);
    expect(await accounts().countDocuments({ orgId: ctx.orgId } as never)).toBe(1);
  });

  it('lock order 1: completion\'s lease write commits first, a takeover waiting on it then claims a RELEASED lease', async () => {
    const a = (await leases.claim(ctx, key, 'att-a', 'owner-a', new Date(Date.now() + 60_000)))!;
    await expire();
    const session = (mongo as unknown as { client: { startSession: () => import('mongodb').ClientSession } }).client.startSession();
    try {
      session.startTransaction();
      expect(await leases.releaseForCompletion(ctx, a, session)).toBe(true); // uncommitted, holds the document
      const takeover = leases.claim(ctx, key, 'att-b', 'owner-b', new Date(Date.now() + 60_000));
      await new Promise((r) => setTimeout(r, 300)); // the plain write is now waiting on the transaction
      await session.commitTransaction();
      expect(await takeover).toEqual({ key, owner: 'owner-b', epoch: 2 }); // it saw the commit: a released lease
    } finally { await session.endSession(); }
    const doc = await leaseDocs().findOne({ _id: key } as never);
    expect(doc).toMatchObject({ owner: 'owner-b', epoch: 2, released: false });
  });

  it('recovery BEFORE a late completion: the attempt is recovery-required, completion returns null, no account (pre-GRANT-1 behaviour, now stated)', async () => {
    const a = await claimedNewConnection('late');
    const lease = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await store.for(ctx.orgId).collection('express_attempts').updateOne({ _id: a._id } as never,
      { $set: { 'operation.leaseUntil': new Date(Date.now() - 1_000) } } as never);
    await expire();
    await new ExpressRecoveryService(orgs, store).runOnce();
    expect((await attempts.get(ctx, a._id))!.state).toBe('recovery-required');
    await expect(complete(a, lease)).resolves.toBeNull();
    expect(await accounts().countDocuments({ orgId: ctx.orgId } as never)).toBe(0);
  });

  it('a takeover that commits INSIDE the completion transaction forces a retry, and the retried callback refuses (asserted retry)', async () => {
    // A test double of the lease repo: on the FIRST completion call it reads the lease in the session (fixing the
    // transaction snapshot), then waits while a takeover commits, then attempts its conditional write. That write
    // meets a WriteConflict, the driver retries the whole callback, and the second call sees the new epoch.
    let calls = 0; let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let reachedGate!: () => void; const atGate = new Promise<void>((r) => { reachedGate = r; });
    class PausingLeases extends ExpressTargetLeaseRepo {
      override async releaseForCompletion(c: OrgContext, l: HeldTargetLease, session: ClientSession): Promise<boolean> {
        calls++;
        if (calls === 1) {
          await store.for(c.orgId).collection('express_target_leases').findOne({ _id: l.key } as never, { session });
          reachedGate(); await gate;
        }
        return super.releaseForCompletion(c, l, session);
      }
    }
    const pausing = new PausingLeases(store);
    const ops = new ExpressGrantOperationRepo(store, mongo, pausing);
    const a = await claimedNewConnection('raced');
    const leaseA = (await pausing.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await expire();
    const completion = ops.complete(ctx, a, a.operation!.owner, evidence('digest-raced'), CREDENTIAL, leaseA);
    await atGate;
    expect(await leases.claim(ctx, key, 'att-b', 'owner-b', new Date(Date.now() + 60_000))).toMatchObject({ epoch: 2 });
    release();
    await expect(completion).rejects.toBeInstanceOf(ExpressTargetTakenOver); // the taker has saved nothing
    expect(calls).toBeGreaterThanOrEqual(2); // the callback really was retried
    expect(await accounts().countDocuments({ orgId: ctx.orgId } as never)).toBe(0);
  });

  it('one account per target compares CANONICAL identifiers: a differently-cased stored account still blocks a second one', async () => {
    await accounts().insertOne({ _id: 'existing', orgId: ctx.orgId, name: 'Existing', source: 'express-app', connectRoute: 'express',
      azureTenantId: TENANT.toUpperCase(), subscriptionId: SUB.toUpperCase(), scopeRg: 'RG-LEASE', isDefault: false,
      credentialGeneration: 1, spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa', createdAt: new Date() } as AccountDoc);
    const a = await claimedNewConnection('second');
    const lease = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
    await expect(complete(a, lease)).rejects.toBeInstanceOf(ExpressTargetSuperseded);
    expect(await accounts().countDocuments({ orgId: ctx.orgId } as never)).toBe(1);
  });

  it('re-authorizing an existing account records the installed manifest at the NEW generation and merges provider results', async () => {
    const first = await claimedNewConnection('owned');
    await complete(first, (await leases.claim(ctx, key, first._id, first.operation!.owner, first.operation!.leaseUntil))!);
    const account = (await accounts().findOne({ orgId: ctx.orgId } as never))!;
    await accounts().updateOne({ _id: account._id } as never, { $set: { providerReadiness: { 'Microsoft.Network': {
      namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'unreadable', outcome: 'refused-forbidden', dispatch: 'sent',
      observedAt: '2026-10-08T09:00:00.000Z', observedBy: 'administrator', unresolvedRefusal: 'refused-forbidden' } } } } as never);
    const reauth = await attempts.create(ctx, { nameGeneration: 1, accountId: account._id, accountBinding: bindExpressAccount((await accounts().findOne({ _id: account._id } as never))!)! });
    await attempts.patchLive(ctx, reauth._id, 'not-started', {
      state: 'granting', consentedTenantId: TENANT, scope: SCOPE, appPrincipalId: PRINCIPAL, selectedSubscriptionId: SUB,
      preview: { v: 2, tenantId: TENANT, clientId: CLIENT, scope: SCOPE, machineActions: [], costActions: [], costScope: `/subscriptions/${SUB}`, digest: 'digest-reauth' },
      azureToken: { accessEnc: 'enc', refreshEnc: 'enc', expiresAt: new Date(Date.now() + 60_000), scope: 'https://management.azure.com/user_impersonation' },
    });
    const claimed = (await operations.claim(ctx, reauth._id, 'digest-reauth'))!;
    const lease = (await leases.claim(ctx, key, claimed._id, claimed.operation!.owner, claimed.operation!.leaseUntil))!;
    const providers = [
      { namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'Registered' as const, outcome: 'registered' as const, dispatch: 'none' as const, observedAt: '2026-10-08T10:00:00.000Z', observedBy: 'administrator' as const },
      { namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered' as const, outcome: 'throttled' as const, dispatch: 'sent' as const, observedAt: '2026-10-08T10:00:00.000Z', observedBy: 'administrator' as const, retryNotBefore: '2026-10-08T11:00:00.000Z' },
    ];
    await expect(operations.complete(ctx, claimed, claimed.operation!.owner, { ...evidence('digest-reauth'), providers }, CREDENTIAL, lease))
      .resolves.toMatchObject({ state: 'granted' });
    const updated = (await accounts().findOne({ _id: account._id } as never))!;
    expect(updated.credentialGeneration).toBe(2);
    expect(updated.expressManifest).toMatchObject({ version: 2, digest: 'digest-reauth', credentialGeneration: 2 });
    expect(updated.providerReadiness!['Microsoft.Compute']).toMatchObject({ outcome: 'registered', unresolvedRefusal: null });
    // a later transient answer did not erase the earlier 403
    expect(updated.providerReadiness!['Microsoft.Network']).toMatchObject({ outcome: 'throttled', unresolvedRefusal: 'refused-forbidden', retryNotBefore: '2026-10-08T11:00:00.000Z' });
  });

  it('a taken-over RE-AUTHORIZATION is "taken-over", never "superseded": the account exists whether or not the taker finished', async () => {
    const first = await claimedNewConnection('owned');
    await complete(first, (await leases.claim(ctx, key, first._id, first.operation!.owner, first.operation!.leaseUntil))!);
    const account = (await accounts().findOne({ orgId: ctx.orgId } as never))!;
    const reauth = await attempts.create(ctx, { nameGeneration: 1, accountId: account._id, accountBinding: bindExpressAccount(account)! });
    await attempts.patchLive(ctx, reauth._id, 'not-started', {
      state: 'granting', consentedTenantId: TENANT, scope: SCOPE, appPrincipalId: PRINCIPAL, selectedSubscriptionId: SUB,
      preview: { v: 2, tenantId: TENANT, clientId: CLIENT, scope: SCOPE, machineActions: [], costActions: [], costScope: `/subscriptions/${SUB}`, digest: 'digest-reauth' },
      azureToken: { accessEnc: 'enc', refreshEnc: 'enc', expiresAt: new Date(Date.now() + 60_000), scope: 'https://management.azure.com/user_impersonation' },
    });
    const claimed = (await operations.claim(ctx, reauth._id, 'digest-reauth'))!;
    const lease = (await leases.claim(ctx, key, claimed._id, claimed.operation!.owner, claimed.operation!.leaseUntil))!;
    await expire();
    expect(await leases.claim(ctx, key, 'att-taker', 'owner-taker', new Date(Date.now() + 60_000))).toMatchObject({ epoch: lease.epoch + 1 });
    await expect(operations.complete(ctx, claimed, claimed.operation!.owner, evidence('digest-reauth'), CREDENTIAL, lease))
      .rejects.toBeInstanceOf(ExpressTargetTakenOver);
    expect((await accounts().findOne({ _id: account._id } as never))!.credentialGeneration).toBe(1); // nothing written
  });

  describe('review round 7 (R7A-B1) — completion saves provider evidence that lived only on the interrupted attempt', () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    // explicit answer times: the carried reading is OLDER than this run's deferral (combining orders by time, not by call)
    const T_CARRIED = '2026-10-08T10:00:00.000Z'; const T_RUN = '2026-10-08T10:05:00.000Z';
    const deferred = { namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'unreadable' as const, outcome: 'deferred' as const,
      dispatch: 'none' as const, observedAt: T_RUN, asOf: T_RUN, observedBy: 'administrator' as const };

    it('a deadline carried from the resumed setup reaches the new account although this run only deferred', async () => {
      const a = await claimedNewConnection('carried');
      const lease = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
      const carried = [{ ...deferred, observedState: 'NotRegistered' as const, outcome: 'throttled' as const, dispatch: 'sent' as const, retryNotBefore: later,
        observedAt: T_CARRIED, asOf: T_CARRIED }];
      await expect(operations.complete(ctx, { ...a, priorProviders: carried }, a.operation!.owner,
        { ...evidence('digest-carried'), providers: [deferred] }, CREDENTIAL, lease)).resolves.toMatchObject({ state: 'granted' });
      const saved = (await accounts().findOne({ orgId: ctx.orgId } as never))!;
      expect(saved.providerReadiness!['Microsoft.Compute']).toMatchObject({ outcome: 'deferred', retryNotBefore: later });
    });

    it('a register request whose result was never recorded (a trailing before-dispatch step) is saved as "sent, outcome unknown"', async () => {
      const a = await claimedNewConnection('maybe-sent');
      const lease = (await leases.claim(ctx, key, a._id, a.operation!.owner, a.operation!.leaseUntil))!;
      const earlierRun = { kind: 'provider-registration' as const, namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered' as const,
        observedAt: new Date().toISOString(), observedBy: 'administrator' as const, dispatch: 'none' as const, outcome: 'not-registered' as const,
        at: new Date().toISOString(), stage: 'before-dispatch' as const };
      await operations.complete(ctx, { ...a, operation: { ...a.operation!, providerJournal: [earlierRun] } }, a.operation!.owner,
        { ...evidence('digest-maybe-sent'), providers: [deferred] }, CREDENTIAL, lease);
      const saved = (await accounts().findOne({ orgId: ctx.orgId } as never))!;
      // the step's own outcome is kept as recorded; "may have been sent" is its own part (review rounds 10-12)
      expect(providerUncertain(saved.providerReadiness!['Microsoft.Network'])).toBe(true);
      expect(providerResultLine(saved.providerReadiness!['Microsoft.Network'])).toMatch(/may have been sent/);
    });
  });

  it('lock order 2: a takeover commits first, the superseded completion\'s conditional write then matches nothing', async () => {
    const a = (await leases.claim(ctx, key, 'att-a', 'owner-a', new Date(Date.now() + 60_000)))!;
    await expire();
    expect(await leases.claim(ctx, key, 'att-b', 'owner-b', new Date(Date.now() + 60_000))).toMatchObject({ epoch: 2 });
    const session = (mongo as unknown as { client: { startSession: () => import('mongodb').ClientSession } }).client.startSession();
    try {
      session.startTransaction();
      expect(await leases.releaseForCompletion(ctx, a, session)).toBe(false);
      await session.abortTransaction();
    } finally { await session.endSession(); }
  });
});
