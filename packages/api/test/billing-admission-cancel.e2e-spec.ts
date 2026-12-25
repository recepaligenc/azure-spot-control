import { randomBytes } from 'node:crypto';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { OrgService } from '../src/org/org.service';
import { BillingService } from '../src/billing/billing.service';
import { BillingAdmissionRepo, type ManagedAdmission } from '../src/billing/billing-admission.repo';
import { BillingAdmissionService } from '../src/billing/billing-admission.service';
import { EntitlementService } from '../src/billing/entitlement.service';
import { assertMongoIfRequired } from './mongo-guard';

/** Real replica-set transactions, two Mongo clients/process-equivalent services. No cloud/payment transport. */
describe('BILL-01/02 durable admission versus unused cancellation (real Mongo)', () => {
  const originalDb = process.env.MONGO_DB;
  const uniqueDb = `${originalDb ?? 'idlezero_test'}_bill_${randomBytes(5).toString('hex')}`;
  let a: MongoService; let b: MongoService;
  let repoA: BillingAdmissionRepo; let repoB: BillingAdmissionRepo;
  let serviceA: BillingAdmissionService; let serviceB: BillingAdmissionService;
  let rootId: string;

  const make = (mongo: MongoService, repo: BillingAdmissionRepo) => new BillingAdmissionService(
    repo, new BillingService(mongo), new OrgService(mongo), new OrgStore(mongo),
  );
  beforeAll(async () => {
    if (!process.env.MONGO_URI || !originalDb) throw new Error('An explicit isolated MONGO_URI + MONGO_DB is required');
    process.env.MONGO_DB = uniqueDb;
    a = new MongoService(); b = new MongoService();
    await a.onModuleInit(); await b.onModuleInit();
    assertMongoIfRequired(a.isConnected() && b.isConnected());
    repoA = new BillingAdmissionRepo(a); repoB = new BillingAdmissionRepo(b);
    await repoA.activationAt();
    serviceA = make(a, repoA); serviceB = make(b, repoB);
  }, 60_000);
  beforeEach(async () => {
    const root = await new OrgService(a).createOrg({ name: 'billing race fixture' }, randomBytes(8).toString('hex'));
    rootId = root._id;
    await serviceA.prepare(rootId);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (a?.isConnected()) await a.tenantDbForOrgStore().dropDatabase();
    await b?.onApplicationShutdown(); await a?.onApplicationShutdown();
    if (originalDb) process.env.MONGO_DB = originalDb; else delete process.env.MONGO_DB;
  });

  function pauseCommit() {
    let entered!: () => void; let release!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const save = repoA.save.bind(repoA);
    const spy = jest.spyOn(repoA, 'save').mockImplementationOnce(async (root, session) => {
      await save(root, session); entered(); await gate;
    });
    return { ready, release, restore: () => spy.mockRestore() };
  }

  it.each(['create', 'clone', 'adopt'] as const)('%s wins the DB barrier: cancel cannot send a payment call', async (kind) => {
    const gate = pauseCommit(); const paymentCall = jest.fn();
    const first = serviceA.admit(rootId, kind, 'resource');
    await gate.ready;
    const loser = serviceB.claimUnusedCancellation(rootId, 'sub', 'cancel').then(paymentCall);
    const rejected = expect(loser).rejects.toMatchObject({ response: { reason: 'usage-pending' } });
    gate.release();
    try { await first; await rejected; } finally { gate.restore(); }
    expect(paymentCall).not.toHaveBeenCalled();
  });

  it.each(['create', 'clone', 'adopt', 'discovery'] as const)('cancel wins the DB barrier: %s cannot send a cloud call', async (kind: ManagedAdmission['kind']) => {
    const gate = pauseCommit(); const cloudCall = jest.fn();
    const first = serviceA.claimUnusedCancellation(rootId, 'sub', 'cancel');
    await gate.ready;
    const admission = kind === 'discovery' ? serviceB.discovered(rootId, '/vm') : serviceB.admit(rootId, kind, 'resource');
    const rejected = expect(admission.then(cloudCall)).rejects.toMatchObject({ response: { reason: 'cancellation-in-flight' } });
    gate.release();
    try { await first; await rejected; } finally { gate.restore(); }
    expect(cloudCall).not.toHaveBeenCalled();
  });

  it('crash/timeout keeps the business fence across a new process and owner expiry; same cancellation resumes', async () => {
    await serviceA.claimUnusedCancellation(rootId, 'sub', 'old-owner');
    await serviceA.cancellationOutcome(rootId, 'sub', 'indeterminate', 'old-owner');
    await repoA.roots().updateOne({ _id: rootId }, { $set: { 'cancel.at': new Date(0) } });
    serviceB = make(b, new BillingAdmissionRepo(b)); // another API process after the first died
    await expect(serviceB.admit(rootId, 'adopt', '/vm')).rejects.toThrow();
    await serviceB.claimUnusedCancellation(rootId, 'sub', 'new-owner');
    await serviceA.cancellationOutcome(rootId, 'sub', 'indeterminate', 'old-owner');
    expect((await repoB.roots().findOne({ _id: rootId }))?.cancel).toMatchObject({ operationId: 'new-owner', state: 'claimed' });
    await serviceB.cancellationOutcome(rootId, 'sub', 'canceled'); // caller only supplies this after canceled billing mirror
    await serviceB.admit(rootId, 'create', 'free-plan-resource');
    // Replaying a previously owed refund is independent of new Free-plan usage.
    await serviceA.claimUnusedCancellation(rootId, 'sub', 'owed-retry');
  });

  it('observe/re-activation remains unused; managed use survives deletion of tenant evidence', async () => {
    const store = new OrgStore(a).for(rootId);
    await store.collection('audit').insertMany([
      { action: 'observe.start', vmAzureId: '/external' }, { action: 'observe.reactivate', vmAzureId: '/external' },
    ]);
    expect(await serviceB.managedUsage(rootId)).toBe('unused');
    const ref = await serviceA.admit(rootId, 'adopt', '/managed');
    await serviceA.finish(ref, 'managed');
    await store.collection('audit').deleteMany({});
    await store.collection('vms').deleteMany({});
    expect(await serviceB.managedUsage(rootId)).toBe('used');
  });

  it('old unrecorded history holds, including old accounts whose only remaining rows are observations', async () => {
    await repoA.roots().deleteOne({ _id: rootId });
    await a.registryCollection('orgs').updateOne({ _id: rootId } as never, { $set: { createdAt: new Date(0) } });
    await new OrgStore(a).for(rootId).collection('audit').insertOne({ action: 'observe.start', vmAzureId: '/external' });
    expect(await serviceB.managedUsage(rootId)).toBe('unknown');
    await expect(serviceB.claimUnusedCancellation(rootId, 'sub', 'cancel')).rejects.toMatchObject({ response: { reason: 'usage-unknown' } });
  });

  it('slot/admission/account writes share the transaction: an absent account rolls everything back', async () => {
    const billing = new BillingService(a); const orgs = new OrgService(a); const stores = new OrgStore(a);
    const entitlement = new EntitlementService(billing, orgs, a, stores, serviceA);
    await expect(entitlement.reserveServerSlot(rootId, { _id: 'pending1', azureId: 'pending:pending1', accountId: 'missing' })).rejects.toThrow();
    expect((await repoA.roots().findOne({ _id: rootId }))?.pending).toHaveLength(0);
    expect(await stores.for(rootId).collection('vms').countDocuments({})).toBe(0);
    await serviceB.claimUnusedCancellation(rootId, 'sub', 'cancel');
  });
});
