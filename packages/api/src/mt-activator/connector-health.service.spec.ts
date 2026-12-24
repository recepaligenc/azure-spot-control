import { ConnectorHealthService } from './connector-health.service';
import type { OrgContext } from '../org/org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const NOW = 1_700_000_000_000;

function harness(over: { accounts?: unknown[]; status?: { lastRunAt: string | null; lastRunOk: boolean; stalled: boolean } } = {}) {
  const accounts = { list: jest.fn().mockResolvedValue('accounts' in over ? over.accounts : []) };
  const reconcile = { getStatus: jest.fn().mockReturnValue(over.status ?? { lastRunAt: new Date(NOW - 12_000).toISOString(), lastRunOk: true, stalled: false }) };
  const svc = new ConnectorHealthService(accounts as never, reconcile as never);
  return { svc, accounts, reconcile };
}
const find = (comps: Array<{ kind: string; status: string; detail: string }>, kind: string) => comps.find((c) => c.kind === kind)!;

describe('ConnectorHealthService.health (§7 — honest-labelled trust panel)', () => {
  it('not-yet-deployed appliances are CANDIDLY labelled not-deployed, NEVER a fabricated "healthy"', async () => {
    const h = harness();
    const r = await h.svc.health(ctx, NOW);
    for (const kind of ['connector', 'activator', 'agent', 'event-pipeline']) {
      expect(find(r.components, kind).status).toBe('not-deployed');
      expect(find(r.components, kind).detail).not.toMatch(/healthy/i);
    }
  });

  it('the reconcile WORKER row is REAL NOW from getStatus — healthy + converging when a recent ok run exists', async () => {
    const h = harness();
    const r = await h.svc.health(ctx, NOW);
    expect(find(r.components, 'worker').status).toBe('healthy');
    expect(find(r.components, 'worker').detail).toMatch(/converging/);
  });

  it('a STALLED worker → down (not a green box) — "which component, why" resolves (§3.7)', async () => {
    const h = harness({ status: { lastRunAt: new Date(NOW - 600_000).toISOString(), lastRunOk: true, stalled: true } });
    const r = await h.svc.health(ctx, NOW);
    expect(find(r.components, 'worker').status).toBe('down');
  });

  it('a worker whose last run had errors → degraded (alive but failing, not "ok")', async () => {
    const h = harness({ status: { lastRunAt: new Date(NOW).toISOString(), lastRunOk: false, stalled: false } });
    expect(find((await h.svc.health(ctx, NOW)).components, 'worker').status).toBe('degraded');
  });

  it('credential row: no accounts → candid not-deployed (never a fake healthy)', async () => {
    const h = harness({ accounts: [] });
    expect(find((await h.svc.health(ctx, NOW)).components, 'role').status).toBe('not-deployed');
  });

  it('credential row: a secret-less account → healthy with an honest "secret-less" detail', async () => {
    const h = harness({ accounts: [{ _id: 'a1', secretExpiresAt: null }] });
    const role = find((await h.svc.health(ctx, NOW)).components, 'role');
    expect(role.status).toBe('healthy');
    expect(role.detail).toMatch(/secret-less/i);
  });

  it('credential row: a secret expiring ≤30d → degraded warn (not silently healthy)', async () => {
    const h = harness({ accounts: [{ _id: 'a1', secretExpiresAt: new Date(NOW + 10 * 86_400_000) }] });
    expect(find((await h.svc.health(ctx, NOW)).components, 'role').status).toBe('degraded');
  });

  it('credential row: an EXPIRED secret → down (reconnect), never healthy', async () => {
    const h = harness({ accounts: [{ _id: 'a1', secretExpiresAt: new Date(NOW - 1) }] });
    expect(find((await h.svc.health(ctx, NOW)).components, 'role').status).toBe('down');
  });

  it('is org-scoped — reads only the caller org\'s accounts', async () => {
    const h = harness();
    await h.svc.health(ctx, NOW);
    expect(h.accounts.list).toHaveBeenCalledWith(ctx);
  });
});
