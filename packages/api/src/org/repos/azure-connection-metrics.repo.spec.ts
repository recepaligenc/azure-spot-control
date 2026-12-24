import { AzureConnectionMetricsRepo, INTERACTIVE_METRIC_RETENTION_MS, interactiveMetricContext } from './azure-connection-metrics.repo';
import type { AccountDoc } from './accounts.repo';
const actor = { orgId: 'org1', userId: 'person1', session: 'api:private-session' };
const ctx = { ...actor, role: 'org-admin' as const, subtreeIds: ['org1'] };
const id = 'a'.repeat(48);
function make() {
  const interactive = { updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }), findOne: jest.fn().mockResolvedValue({ expiresAt: new Date(Date.now() + 90 * 86400_000) }) };
  const accounts = { updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }) };
  const attempts = { updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }) };
  const store = { ensureProvisioned: jest.fn(), for: jest.fn().mockReturnValue({ collection: (name: string) => name === 'accounts' ? accounts : name === 'express_attempts' ? attempts : interactive }) };
  const session = {};
  const mongo = { withTransaction: jest.fn(async (run: (session: object) => Promise<boolean>) => run(session)) };
  return { repo: new AzureConnectionMetricsRepo(store as never, mongo as never), interactive, accounts, attempts, store, mongo, session };
}
const account = (over: Partial<AccountDoc> = {}): AccountDoc => ({ _id: 'a1', orgId: 'org1', name: 'private name', source: 'express-app', subscriptionId: 'SUB', azureTenantId: 'tenant',
  isDefault: false, createdAt: new Date(), spOrgNonce: 'nonce', credentialGeneration: 2, scopeRg: 'RG',
  expressMetricBinding: { metricVersion: 1, attemptId: 'ea1', credentialGeneration: 2, scope: '/subscriptions/sub/resourcegroups/rg' }, ...over });
it('start is org/actor-bound idempotent insertion with fixed90-day retention and no session material', async () => {
  const h = make(); await h.repo.startInteractive(actor, id);
  const [filter, update, options] = h.interactive.updateOne.mock.calls[0];
  expect(filter).toEqual({ _id: id, orgId: actor.orgId, actorDigest: interactiveMetricContext(actor) });
  expect(options).toEqual({ upsert: true, timeoutMS: 2000 }); expect(update.$set).toBeUndefined();
  const doc = update.$setOnInsert;
  expect(doc.expiresAt.getTime() - doc.startedAt.getTime()).toBe(INTERACTIVE_METRIC_RETENTION_MS);
  expect(JSON.stringify(doc)).not.toMatch(/private-session|person1|token|nonce|verifier/);
  expect(h.store.ensureProvisioned).toHaveBeenCalledWith('org1');
});
it('another actor cannot take over a retry ID and expired retained attempts cannot restart', async () => {
  const h = make(); h.interactive.updateOne.mockRejectedValueOnce({ code: 11000 });
  await expect(h.repo.startInteractive(actor, id)).rejects.toThrow('new connection');
  h.interactive.findOne.mockResolvedValueOnce({ expiresAt: new Date(0) });
  await expect(h.repo.startInteractive(actor, id)).rejects.toThrow('expired');
  expect(interactiveMetricContext(actor)).not.toBe(interactiveMetricContext({ ...actor, orgId: 'org2' }));
  expect(interactiveMetricContext(actor)).not.toBe(interactiveMetricContext({ ...actor, session: 'other' }));
});
it('interactive completion takes earliest timestamp and refuses unmatched actor row', async () => {
  const h = make(), at = new Date(); await h.repo.recordInteractiveInventory(actor, id, at);
  expect(h.interactive.updateOne.mock.calls[0][1]).toEqual({ $min: { firstVmInventoryAt: at } });
  h.interactive.updateOne.mockResolvedValueOnce({ matchedCount: 0 });
  await expect(h.repo.recordInteractiveInventory(actor, id, at)).rejects.toThrow('new connection');
});
it.each([account({ source: 'sp-secret' }), account({ expressMetricBinding: undefined }), account({ credentialGeneration: 3 }), account({ scopeRg: 'other' })])('legacy, non-Express and mismatched snapshots cannot create runtime proof', async doc => {
  const h = make(); expect(await h.repo.recordExpressInventory(ctx, doc)).toBe(false); expect(h.mongo.withTransaction).not.toHaveBeenCalled();
});
it('runtime proof fences account and matching attempt in one transaction', async () => {
  const h = make(), at = new Date(); expect(await h.repo.recordExpressInventory(ctx, account(), at)).toBe(true);
  expect(h.mongo.withTransaction).toHaveBeenCalledWith(expect.any(Function), { timeoutMS: 2000 });
  expect(h.accounts.updateOne).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org1', source: 'express-app', credentialGeneration: 2, scopeRg: 'RG', 'expressMetricBinding.attemptId': 'ea1' }), { $inc: { inventoryMetricFence: 1 }, $min: { 'expressMetricBinding.firstInventoryAt': at } }, { session: h.session });
  expect(h.attempts.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: 'ea1', metricVersion: 1, state: 'granted', accountId: 'a1', 'runtimeMetricBinding.scope': '/subscriptions/sub/resourcegroups/rg' }), { $min: { firstRuntimeVmInventoryAt: at } }, { session: h.session });
});
it('late results after account deletion or reconnect cannot stamp a previous attempt', async () => {
  const h = make(); h.accounts.updateOne.mockResolvedValueOnce({ matchedCount: 0 });
  expect(await h.repo.recordExpressInventory(ctx, account())).toBe(false); expect(h.attempts.updateOne).not.toHaveBeenCalled();
});
it('measurement outage cannot fabricate proof or block worker power reconciliation', async () => {
  const h = make(); h.mongo.withTransaction.mockRejectedValueOnce(new Error('database diagnostic'));
  expect(await h.repo.recordExpressInventory(ctx, account())).toBe(false); expect(h.attempts.updateOne).not.toHaveBeenCalled();
});
it('already measured current account snapshots do not write on every worker pass', async () => {
  const h = make(); const doc = account(); doc.expressMetricBinding!.firstInventoryAt = new Date();
  expect(await h.repo.recordExpressInventory(ctx, doc)).toBe(false); expect(h.mongo.withTransaction).not.toHaveBeenCalled();
});
it('an unmatched attempt aborts the transaction so the account is not marked as measured', async () => {
  const h = make(); h.attempts.updateOne.mockResolvedValueOnce({ matchedCount: 0 });
  expect(await h.repo.recordExpressInventory(ctx, account())).toBe(false);
});
