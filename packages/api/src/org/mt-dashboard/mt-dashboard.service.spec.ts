import { MtDashboardService } from './mt-dashboard.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function make(over: { accounts?: unknown[]; budgets?: unknown[]; unallocated?: unknown } = {}) {
  const finance = { accountFinancials: jest.fn().mockResolvedValue({ accounts: 'accounts' in over ? over.accounts : [] }) };
  const budget = { getProjects: jest.fn().mockResolvedValue({ budgets: 'budgets' in over ? over.budgets : [], unallocated: 'unallocated' in over ? over.unallocated : null, asOf: 'x' }) };
  return { svc: new MtDashboardService(finance as never, budget as never), finance, budget };
}

describe('MtDashboardService — SaaS dashboard presentation adapter', () => {
  it('financials: maps whole-sub + managed slice; forbidden access → null spend (UI renders —), never $0', async () => {
    const { svc } = make({ accounts: [
      { name: 'acme-prod', total: { status: 'ok', actual: 4910, currency: 'USD' }, managed: { status: 'ok', actual: 1284, currency: 'USD' } },
      { name: 'acme-eu', total: { status: 'forbidden' }, managed: { status: 'forbidden' } },
    ] });
    const rows = await svc.financials(ctx);
    expect(rows[0]).toEqual({ account: 'acme-prod', cloud: 'azure', wholeSubMtdUsd: 4910, managedSliceUsd: 1284, currency: 'USD', access: 'ok' });
    expect(rows[1]).toEqual({ account: 'acme-eu', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, currency: 'USD', access: 'forbidden' });
  });

  it('financials: an UNAUTHORIZED read (cost API rejected the subscription) → null spend + its own access value, never $0 (COST-401)', async () => {
    const { svc } = make({ accounts: [
      { name: 'azure-sponsored', total: { status: 'unauthorized' }, managed: { status: 'unauthorized' } },
    ] });
    const rows = await svc.financials(ctx);
    expect(rows[0]).toEqual({ account: 'azure-sponsored', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, currency: 'USD', access: 'unauthorized' });
  });

  it('financials: whole-sub OK but managed BLOCKED → access reflects the blocked read, NOT a false green "ok" (codex)', async () => {
    const { svc } = make({ accounts: [
      { name: 'acme-partial', total: { status: 'ok', actual: 2000, currency: 'USD' }, managed: { status: 'unavailable' } },
    ] });
    const rows = await svc.financials(ctx);
    expect(rows[0]).toEqual({ account: 'acme-partial', cloud: 'azure', wholeSubMtdUsd: 2000, managedSliceUsd: null, currency: 'USD', access: 'unavailable' });
  });

  it('budgets: flattens rows AND carries spentBasis/comparable/unbudgeted (cost-honesty — never drops the estimate caveat)', async () => {
    const { svc } = make({ budgets: [
      { label: 'Engineering', target: 3000, spent: 1284, thresholdPct: 80, currency: 'USD', spentBasis: 'estimate', comparable: false },
      { label: 'ml', target: 800, spent: 540, thresholdPct: 90, currency: 'USD' }, // missing → safe defaults (estimate, not comparable)
    ] });
    const rows = await svc.budgets(ctx);
    expect(rows).toEqual([
      { scope: 'Engineering', budgetUsd: 3000, spentUsd: 1284, thresholdPct: 80, currency: 'USD', spentBasis: 'estimate', comparable: false, unbudgeted: false },
      { scope: 'ml', budgetUsd: 800, spentUsd: 540, thresholdPct: 90, currency: 'USD', spentBasis: 'estimate', comparable: false, unbudgeted: false },
    ]);
  });

  it('budgets: untagged spend NEVER vanishes — `unallocated` becomes an explicit unbudgeted, non-comparable row (cost gate)', async () => {
    const { svc } = make({
      budgets: [{ label: 'ml', target: 800, spent: 540, thresholdPct: 90, currency: 'USD', spentBasis: 'estimate', comparable: false }],
      unallocated: { amount: 96, currency: 'USD', basis: 'estimate' },
    });
    const rows = await svc.budgets(ctx);
    expect(rows).toContainEqual({ scope: 'Unallocated (untagged)', budgetUsd: 0, spentUsd: 96, thresholdPct: 0, currency: 'USD', spentBasis: 'estimate', comparable: false, unbudgeted: true });
  });

  it('budgets: an unbudgeted project (target 0) with spend is flagged unbudgeted (no false "0% OK")', async () => {
    const { svc } = make({ budgets: [{ label: 'web', target: 0, spent: 210, currency: 'USD', spentBasis: 'estimate', comparable: false }] });
    const rows = await svc.budgets(ctx);
    expect(rows[0].unbudgeted).toBe(true);
  });

  it('budgets: zero-amount unallocated with a currency excluded (currencyMismatch) is STILL surfaced (disclosure not dropped)', async () => {
    const { svc } = make({ budgets: [], unallocated: { amount: 0, currency: 'USD', basis: 'estimate', currencyMismatch: true } });
    const rows = await svc.budgets(ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'Unallocated (untagged)', currencyMismatch: true, unbudgeted: true, comparable: false });
  });

  it('financials: empty when the org has no accounts', async () => {
    const { svc } = make();
    expect(await svc.financials(ctx)).toEqual([]);
  });
});
