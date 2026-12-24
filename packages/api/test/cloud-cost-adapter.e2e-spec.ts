import { Test } from '@nestjs/testing';
import { Logger, type INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { CloudConnectionDoc } from '../src/org/mt-cloud-connections/cloud-connections.repo';
import type { CloudCostBudget, CloudCostQueryReservation } from '../src/org/mt-cloud-connections/cloud-cost-budget.repo';
import { adminOfNewOrg, seedUsers, type Actor } from './box-templates-harness';
import { assertMongoIfRequired } from './mongo-guard';
import { STSClient } from '@aws-sdk/client-sts';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';

/**
 * PLAT-P2-017 (slice 3 of design/AWS-CSHARP-ADAPTER-PLAN.md): with AWS_ADAPTER_CAPABILITIES=cost the REAL AwsCostSdk,
 * CloudBillingService and CloudCostService — none overridden — send the billing trust check and the paid Cost Explorer
 * query to the adapter. A local fake speaks the adapter contract. Proves through HTTP and real Mongo: the reservation is
 * pinned `csharp` (§4), the fence is durable BEFORE the dispatch reaches the adapter (§3.1), the adapter's reduced
 * response is judged by the unchanged snapshot rule, and each §3.3 outcome lands on the documented reservation row —
 * with the allowance never refunded.
 */
describe('AWS cost through the C# adapter (real services, contract-speaking fake adapter, real Mongo)', () => {
  const CREDENTIAL = 'e2e-adapter-credential-0123456789abcdef0123';
  const VENDOR = 'arn:aws:iam::987654321098:role/vendor-runtime';
  const ACCOUNT = '123456789012', nonce = 'n' + 'a'.repeat(24);
  const ENV_KEYS = ['AWS_ADAPTER_CAPABILITIES', 'AWS_ADAPTER_URL', 'AWS_ADAPTER_SERVICE_CREDENTIAL', 'AWS_VENDOR_ROLE_ARN', 'AWS_COST_ENABLED'];
  const saved: Record<string, string | undefined> = {};
  let fake: Server, app: INestApplication, store: OrgStore, actor: Actor, id: string, base: string;

  let seen: Array<{ path: string; body: Record<string, unknown> }>;
  let dispatched: Set<string>;
  let forced: { outcome: string; reason: string | null } | undefined; // the next dispatch answer, instead of accepted
  let refusePrepare: [number, unknown] | undefined;
  let down: Set<string>;
  let stateAtDispatch: string | undefined; // the reservation's durable state when the dispatch reached the adapter
  // Tripwire: the TypeScript path builds AWS clients; a csharp reservation must never reach it.
  let sts: jest.SpyInstance, ce: jest.SpyInstance;
  const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') throw new Error('Run through scripts/e2e.sh');
    sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => { throw new Error('ambient STS must not be called'); }) as never);
    ce = jest.spyOn(CostExplorerClient.prototype, 'send').mockImplementation((async () => { throw new Error('Cost Explorer must not be called from the API'); }) as never);
    fake = createServer(async (req, res) => {
      const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
      const path = req.url ?? '';
      seen.push({ path, body });
      if (down.has(path)) { req.socket.destroy(); return; }
      res.setHeader('content-type', 'application/json');
      const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
      if (req.headers['x-adapter-credential'] !== CREDENTIAL) return send(401, { code: 'unauthenticated', message: 'Missing or invalid service credential' });
      switch (path) {
        case '/v1/cost/trust/verify': return send(200, { verified: true });
        case '/v1/cost/query/prepare':
          if (refusePrepare) { const [status, value] = refusePrepare; refusePrepare = undefined; return send(status, value); }
          return send(200, { token: 'dG9rZW4.' + randomBytes(6).toString('hex') + '.bWFj', preparedAt: new Date().toISOString() });
        case '/v1/cost/query/dispatch': {
          const d = body.dispatch as { orgId: string; recordId: string; phase: string };
          stateAtDispatch = (await store.for(d.orgId).collection<CloudCostQueryReservation>('cloud_cost').findOne({ _id: 'request:' + d.recordId }))?.state;
          const key = `${d.orgId}|${d.recordId}|${d.phase}`;
          if (dispatched.has(key)) return send(200, { outcome: 'duplicate-dispatch', reason: null, response: null });
          dispatched.add(key);
          if (forced) { const f = forced; forced = undefined; return send(200, { ...f, response: null }); }
          const w = body.window as { start: string; endExclusive: string };
          return send(200, { outcome: 'accepted', reason: null, response: { ResultsByTime: [{ TimePeriod: { Start: w.start, End: w.endExclusive },
            Total: { UnblendedCost: { Amount: '12.34', Unit: 'USD' } }, Groups: [], Estimated: true }], GroupDefinitions: [] } });
        }
        default: return send(404, { code: 'adapter-error', message: 'unknown route' });
      }
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    Object.assign(process.env, { AWS_ADAPTER_CAPABILITIES: 'cost', AWS_ADAPTER_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
      AWS_ADAPTER_SERVICE_CREDENTIAL: CREDENTIAL, AWS_VENDOR_ROLE_ARN: VENDOR, AWS_COST_ENABLED: 'true' });
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init();
    assertMongoIfRequired(app.get(MongoService).isConnected()); store = app.get(OrgStore);
    await seedUsers(app, ['adapter-cost-admin']); actor = await adminOfNewOrg(app, 'adapter-cost-admin', 'Adapter cost');
  });
  afterAll(async () => {
    expect(sts).not.toHaveBeenCalled(); expect(ce).not.toHaveBeenCalled();
    sts.mockRestore(); ce.mockRestore();
    await app?.close(); await new Promise<void>(r => (fake ? fake.close(() => r()) : r()));
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const col = () => store.for(actor.orgId).collection<CloudConnectionDoc>('cloud_connections');
  const cost = () => store.for(actor.orgId).collection<CloudCostBudget & CloudCostQueryReservation>('cloud_cost');
  const post = (path: string, data: object) => actor.agent.post(base + path).set('x-csrf-token', actor.csrf).send(data);
  const hex = () => randomBytes(16).toString('hex');
  const billingRole = () => `arn:aws:iam::${ACCOUNT}:role/spot-billing-${id}`;
  const approve = async (maxRequests = 2): Promise<string> =>
    (await post('/cost/approve', { expectedGeneration: 1, approvalId: hex(), maxRequests, acknowledgePaidQueries: true }).expect(201)).body.budgetId;
  const query = (budgetId: string, requestId = hex()) => post('/cost/query', { expectedGeneration: 1, budgetId, requestId, acknowledgePaidQuery: true }).expect(201);

  beforeEach(async () => {
    process.env.AWS_ADAPTER_CAPABILITIES = 'cost';
    seen = []; dispatched = new Set(); forced = undefined; refusePrepare = undefined; down = new Set(); stateAtDispatch = undefined;
    // The paid query needs one elapsed UTC day this month; on the 1st, run the whole case one day later rather than skip it.
    if (new Date().getUTCDate() === 1) jest.useFakeTimers({ now: Date.now() + 86_400_000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'] });
    id = 'cc' + randomBytes(12).toString('hex'); base = '/api/mt/cloud-connections/' + id;
    await col().insertOne({ _id: id, orgId: actor.orgId, provider: 'aws', name: 'Adapter cost', scopeId: ACCOUNT, regions: ['eu-west-1'], generation: 1,
      status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: new Date(), errorCode: null,
      aws: { roleArn: `arn:aws:iam::${ACCOUNT}:role/inventory`, vendorPrincipal: VENDOR, externalId: 'inventory-external-id', ownershipNonce: nonce,
        billing: { roleArn: billingRole(), externalId: 'f'.repeat(64), ownershipNonce: nonce, status: 'trust-verified', preparedAt: new Date(), preparedBy: actor.ctx.userId, trustVerifiedAt: new Date() } } } as CloudConnectionDoc);
  });
  afterEach(() => { jest.useRealTimers(); });

  it('verifies the separate billing trust through the adapter, with the billing binding and no billed query', async () => {
    await col().updateOne({ _id: id }, { $set: { 'aws.billing.status': 'prepared', 'aws.billing.trustVerifiedAt': null } });
    expect((await post('/billing/verify', { expectedGeneration: 1, setupApplied: true }).expect(201)).body).toMatchObject({ trustVerified: true, billedQueries: 0 });
    expect(seen).toEqual([{ path: '/v1/cost/trust/verify', body: { nonce, binding: { connectionId: id, accountId: ACCOUNT, regions: ['eu-west-1'],
      roleArn: billingRole(), externalId: 'f'.repeat(64), vendorPrincipal: VENDOR } } }]);
    expect((await col().findOne({ _id: id }))!.aws!.billing!.status).toBe('trust-verified');
  });

  it('a paid query is pinned csharp, fenced durably before dispatch, sent once, and its result judged by the snapshot rule', async () => {
    const budgetId = await approve(), requestId = hex();
    const answer = (await query(budgetId, requestId)).body;
    expect(answer).toMatchObject({ replay: false, latest: { requestId, state: 'finished', code: null }, snapshot: { status: 'available', amount: '12.34', currency: 'USD', accountId: ACCOUNT } });
    expect(seen.map(s => s.path)).toEqual(['/v1/cost/query/prepare', '/v1/cost/query/dispatch']);
    expect(stateAtDispatch).toBe('dispatching'); // the fence committed before the adapter could send
    const [prepare, dispatch] = seen;
    expect(prepare.body).toMatchObject({ nonce, generation: '1', dispatch: { orgId: actor.orgId, recordId: requestId, phase: 'cost' },
      binding: { roleArn: billingRole(), externalId: 'f'.repeat(64) }, window: answer.snapshot.window });
    expect(dispatch.body).toEqual({ ...prepare.body, token: expect.stringMatching(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/) });
    expect(await cost().findOne({ _id: 'request:' + requestId })).toMatchObject({ adapterPath: 'csharp', state: 'finished' });
    expect(await cost().findOne({ _id: budgetId })).toMatchObject({ consumed: 1, dispatchFence: 1 });
    // A replay of the same request id is answered from the record: no second prepare, no second dispatch, no second slot.
    expect((await query(budgetId, requestId)).body).toMatchObject({ replay: true, request: { requestId, state: 'finished' } });
    expect(seen).toHaveLength(2); expect((await cost().findOne({ _id: budgetId }))!.consumed).toBe(1);
  });

  it('an adapter not-sent after the fence records failed cost-not-sent, logs its reason and keeps the allowance consumed', async () => {
    const budgetId = await approve(), requestId = hex();
    forced = { outcome: 'not-sent', reason: 'facts-changed' };
    const warn = jest.spyOn(Logger.prototype, 'warn');
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'failed', code: 'cost-not-sent' }, snapshot: null });
    expect(warn).toHaveBeenCalledWith(`aws dispatch not-sent request=${requestId} phase=cost reason=facts-changed`);
    warn.mockRestore();
    expect(await cost().findOne({ _id: 'request:' + requestId })).toMatchObject({ adapterPath: 'csharp', state: 'failed', fencedAt: expect.any(Date) });
    expect(await cost().findOne({ _id: budgetId })).toMatchObject({ consumed: 1, dispatchFence: 1 }); // never refunded
  });

  it('a definite AWS refusal records failed cost-forbidden', async () => {
    const budgetId = await approve(), requestId = hex();
    forced = { outcome: 'rejected', reason: 'cost-forbidden' };
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'failed', code: 'cost-forbidden' } });
  });

  it('a duplicate-dispatch answer is recorded as outcome-unknown, never as a result or a failure', async () => {
    const budgetId = await approve(), requestId = hex();
    dispatched.add(`${actor.orgId}|${requestId}|cost`); // the adapter already saw this identity
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'outcome-unknown', code: 'cost-query-outcome-unknown' }, snapshot: null });
  });

  it('a dispatch whose connection drops is outcome-unknown', async () => {
    const budgetId = await approve(), requestId = hex();
    down.add('/v1/cost/query/dispatch');
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'outcome-unknown', code: 'cost-query-outcome-unknown' } });
  });

  it('a prepare refusal fails before the fence: no dispatch, no fence, the slot stays consumed', async () => {
    const budgetId = await approve(), requestId = hex();
    refusePrepare = [403, { code: 'billing-trust-unverified', message: 'A separate active AWS billing trust binding is required.' }];
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'failed', code: 'cost-preflight-failed' } });
    expect(seen.map(s => s.path)).toEqual(['/v1/cost/query/prepare']);
    expect(await cost().findOne({ _id: 'request:' + requestId })).toMatchObject({ adapterPath: 'csharp', fencedAt: null });
    expect(await cost().findOne({ _id: budgetId })).toMatchObject({ consumed: 1, dispatchFence: 0 });
  });

  it('an unreachable adapter at prepare records aws-adapter-unavailable before the fence', async () => {
    const budgetId = await approve(), requestId = hex();
    down.add('/v1/cost/query/prepare');
    expect((await query(budgetId, requestId)).body).toMatchObject({ latest: { requestId, state: 'failed', code: 'aws-adapter-unavailable' } });
    expect(await cost().findOne({ _id: 'request:' + requestId })).toMatchObject({ fencedAt: null });
  });
});
