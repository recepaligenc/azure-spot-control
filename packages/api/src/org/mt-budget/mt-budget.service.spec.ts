import { BadRequestException } from '@nestjs/common';
import { MtBudgetService } from './mt-budget.service';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const vmRow = (id: string, project: string | null, tags: Record<string, string> = {}) => ({ _id: id, project, tagsJson: tags });
const costVm = (vmId: string, liveEstimate: number, currency = 'USD') => ({ vmId, liveEstimate, currency });

function make(over: {
  budgetDoc?: unknown;
  prefixRows?: unknown[];
  vms?: unknown[];
  summary?: unknown;
} = {}) {
  const repo = {
    getByScope: jest.fn().mockResolvedValue('budgetDoc' in over ? over.budgetDoc : null),
    listByScopePrefix: jest.fn().mockResolvedValue('prefixRows' in over ? over.prefixRows : []),
    set: jest.fn(),
  };
  const vms = { list: jest.fn().mockResolvedValue('vms' in over ? over.vms : []) };
  const audit = { append: jest.fn() };
  const summary = 'summary' in over ? over.summary : { total: 0, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: '2026-06-28T00:00:00Z', vms: [] };
  const cost = { summary: jest.fn().mockResolvedValue(summary) };
  return { svc: new MtBudgetService(repo as never, vms as never, audit as never, cost as never), repo, vms, audit, cost };
}

describe('MtBudgetService — org-scoped budgets (Wave 3 parity)', () => {
  it('get: with billed actuals + same currency, the over verdict is comparable', async () => {
    const { svc } = make({ budgetDoc: { target: 100, thresholdPct: 80, currency: 'USD' }, summary: { total: 50, currency: 'USD', billed: 150, billedCurrency: 'USD', asOf: 'x', vms: [] } });
    const v = await svc.get(ctx);
    expect(v).toMatchObject({ target: 100, spent: 150, comparable: true, over: true, spentBasis: 'billed' });
  });

  it('get: a PARTIAL billed total (some accounts excluded) is NOT comparable — no false verdict from an incomplete bill', async () => {
    const { svc } = make({ budgetDoc: { target: 100, thresholdPct: 80, currency: 'USD' }, summary: { total: 50, currency: 'USD', billed: 30, billedCurrency: 'USD', billedPartial: true, asOf: 'x', vms: [] } });
    const v = await svc.get(ctx);
    expect(v).toMatchObject({ spent: 30, spentBasis: 'billed', comparable: false, over: false, nearLimit: false });
  });

  it('get: estimate fallback (no billed) is NOT comparable — never a false under-budget verdict', async () => {
    const { svc } = make({ budgetDoc: { target: 100, thresholdPct: 80, currency: 'USD' }, summary: { total: 40, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [] } });
    const v = await svc.get(ctx);
    expect(v).toMatchObject({ spent: 40, spentBasis: 'estimate', comparable: false, over: false });
  });

  it('getProjects: groups spend by project, every spending project gets a row, untagged → unallocated', async () => {
    const { svc } = make({
      vms: [vmRow('v1', 'alpha'), vmRow('v2', 'alpha'), vmRow('v3', null)],
      summary: { total: 30, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [costVm('v1', 10), costVm('v2', 5), costVm('v3', 15)] },
    });
    const r = await svc.getProjects(ctx);
    const alpha = r.budgets.find((b) => b.label === 'alpha');
    expect(alpha).toMatchObject({ spent: 15, scope: 'project', comparable: false });
    expect(r.unallocated).toMatchObject({ amount: 15, basis: 'estimate' }); // v3 has no project
  });

  it('getProjects: a foreign-currency VM is NOT cross-summed (mixedCurrency disclosed, amount excluded)', async () => {
    const { svc } = make({
      vms: [vmRow('v1', 'alpha'), vmRow('v2', 'alpha')],
      summary: { total: 10, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [costVm('v1', 10, 'USD'), costVm('v2', 99, 'EUR')] },
    });
    const r = await svc.getProjects(ctx);
    const alpha = r.budgets.find((b) => b.label === 'alpha');
    expect(alpha).toMatchObject({ spent: 10, currencyMismatch: true }); // EUR VM excluded from the sum, flagged
  });

  it('getByTag: rejects a malformed tag key (400)', async () => {
    const { svc } = make();
    await expect(svc.getByTag(ctx, 'bad key!')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('getByTag: groups spend by the tag value', async () => {
    const { svc } = make({
      vms: [vmRow('v1', null, { team: 'platform' }), vmRow('v2', null, { team: 'platform' })],
      summary: { total: 20, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [costVm('v1', 8), costVm('v2', 12)] },
    });
    const r = await svc.getByTag(ctx, 'team');
    expect(r.budgets.find((b) => b.label === 'platform')).toMatchObject({ spent: 20, scope: 'tag', tagKey: 'team' });
  });

  it('listTagBudgets: every saved tag budget on EVERY key, spend per key and value, sorted by key then value', async () => {
    const { svc, repo } = make({
      prefixRows: [
        { _id: 'tag:team:platform', scope: 'tag:team:platform', target: 300, thresholdPct: 70, currency: 'USD' },
        { _id: 'tag:env:prod:eu', scope: 'tag:env:prod:eu', target: 50, thresholdPct: 80, currency: 'USD' },
      ],
      vms: [vmRow('v1', null, { team: 'platform', env: 'prod:eu' }), vmRow('v2', null, { team: 'platform' })],
      summary: { total: 20, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [costVm('v1', 8), costVm('v2', 12)] },
    });
    const r = await svc.listTagBudgets(ctx);
    expect(repo.listByScopePrefix).toHaveBeenCalledWith(ctx, 'tag:');
    expect(r.map((b) => [b.tagKey, b.label, b.target, b.spent])).toEqual([['env', 'prod:eu', 50, 8], ['team', 'platform', 300, 20]]);
    expect(r[1]).toMatchObject({ scope: 'tag', id: 'tag:team:platform', thresholdPct: 70, comparable: false });
  });

  it('setProject: upserts the scoped budget (project:<name>) + audits, then returns the recomputed row', async () => {
    const { svc, repo, audit } = make({ vms: [vmRow('v1', 'alpha')], summary: { total: 10, currency: 'USD', billed: null, billedCurrency: 'USD', asOf: 'x', vms: [costVm('v1', 10)] } });
    repo.getByScope.mockResolvedValue({ target: 200, thresholdPct: 80, currency: 'USD' });
    const r = await svc.setProject(ctx, { project: 'alpha', target: 200 }, 'user:u');
    expect(repo.set).toHaveBeenCalledWith(ctx, 'project:alpha', expect.objectContaining({ target: 200 }));
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'project-budget-set' }));
    expect(r).toMatchObject({ label: 'alpha', target: 200, spent: 10, comparable: false });
  });

  it('set: rejects an out-of-range target (400), no write', async () => {
    const { svc, repo } = make();
    await expect(svc.set(ctx, { target: -5 }, 'user:u')).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.set).not.toHaveBeenCalled();
  });
});
