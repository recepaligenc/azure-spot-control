import { describe, expect, it } from 'vitest';
import type { Alert, CloudConnectionV1, CostTrend } from '@idlezero/contracts';
import type { MtAccount, MtVm } from '../api';
import { aboveMaxPriceCount, awsConnectedCount, problemItems, problemKinds, spendSeries } from './overview-model';

const vm = (id: string, over: Partial<MtVm> = {}): MtVm => ({
  id, azureId: `/x/${id}`, accountId: 'acc1', name: id, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
  powerState: 'running', desiredState: 'running', project: null, ...over,
});
const account = (id: string, over: Partial<MtAccount> = {}): MtAccount => ({
  id, cloud: 'azure', name: id, identity: 'SP', health: 'healthy', healthDetail: 'Healthy', tier: '—', ...over,
});

const connection = (id: string, over: Partial<CloudConnectionV1>): CloudConnectionV1 => ({
  id, name: id, provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'], status: 'connected', generation: 1,
  createdAt: '', verifiedAt: null, firstInventoryAt: null, errorCode: null,
  capabilities: { inventory: true, power: false, cost: false, automation: false }, ...over,
});
const CONNECTIONS = [
  connection('aws-prod', {}),
  connection('aws-staging', { status: 'error', errorCode: 'provider-refused' }),
  connection('gcp-1', { provider: 'gcp', status: 'error' }),
];

// The fleet of the approved mock: two running, one asleep, and three DISTINCT spot problems.
const FLEET: MtVm[] = [
  vm('dev-a'),
  vm('web-demo', { priority: 'on-demand' }),
  vm('build-01', { powerState: 'deallocated', desiredState: 'stopped' }),
  vm('gpu-train', { powerState: 'deallocated', capacityBlocked: true }),
  vm('ci-runner', { powerState: 'deallocated', lastStartError: 'spot_price_too_low' }),
  vm('portal-stg', { powerState: 'deallocated', evictedAt: '2026-12-04T10:00:00Z' }),
];

describe('overview model', () => {
  it('counts connected AWS accounts from the connection list only', () => {
    expect(awsConnectedCount(CONNECTIONS)).toBe(1);
  });

  it('lists one row per problem with its own cause, and drops an alert or account already listed', () => {
    const alerts: Alert[] = [
      { id: 'capacity:gpu-train', severity: 'warning', category: 'capacity', title: 'Spot capacity unavailable', detail: 'd', vmId: 'gpu-train', vmName: 'gpu-train' },
      { id: 'cost-access:contoso', severity: 'warning', category: 'cost-access', title: 'Cost unreadable', detail: 'd' },
      { id: 'budget:warn', severity: 'warning', category: 'budget', title: 'Budget nearly spent', detail: 'd' },
    ];
    const accounts = [
      account('acme'),
      account('contoso', { health: 'down', healthStatus: 'secret-expired', healthDetail: 'SP credential expired 2d ago — re-key it' }),
    ];
    const items = problemItems(FLEET, accounts, alerts, CONNECTIONS);
    expect(items.map((i) => [i.name, i.kind, i.chip.label])).toEqual([
      ['gpu-train', 'capacity', 'Capacity blocked'],
      ['ci-runner', 'max-price', 'Price too low'],
      ['portal-stg', 'eviction', 'Evicted'],
      ['contoso', 'account', 'Secret expired'],
      ['aws-staging', 'account', 'Connection error'],
      ['Budget nearly spent', 'budget', 'Budget'],
    ]);
    expect(items[0].target).toEqual({ type: 'box', id: 'gpu-train' });
    expect(items[3].target).toEqual({ type: 'account', id: 'contoso' });
    expect(items[4]).toMatchObject({ cloud: 'AWS', target: { type: 'view', view: 'accounts', cloud: 'aws' } });
    expect(items[5].target).toEqual({ type: 'view', view: 'budgets', cloud: 'azure' });
    expect(problemKinds(items)).toEqual(['capacity', 'max-price', 'eviction', 'account', 'budget']);
    expect(aboveMaxPriceCount(FLEET)).toBe(1);
  });

  it('takes the last 30 days, billed where Azure reported it and the estimate (kept apart) where it did not', () => {
    const points: CostTrend['points'] = Array.from({ length: 40 }, (_, i) => ({
      date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
      billed: i >= 38 ? null : 40,
      estimate: 45,
    }));
    const s = spendSeries(points);
    expect(s.bars).toHaveLength(30);
    expect(s.billedDays).toBe(28);
    expect(s.estimateDays).toBe(2);
    expect(s.billedTotal).toBe(28 * 40);
    expect(s.estimateTotal).toBe(2 * 45);
    expect(s.max).toBe(45);
    expect(s.bars[29]).toMatchObject({ basis: 'estimate', value: 45 });
  });
});
