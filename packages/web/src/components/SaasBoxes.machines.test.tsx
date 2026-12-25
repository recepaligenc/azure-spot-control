import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CloudConnectionV1, CloudInventoryV1, CostSummary, MtCost, VmCostEstimate } from '@idlezero/contracts';

vi.mock('../api', () => ({
  api: {
    mt: {
      vms: { list: vi.fn(), start: vi.fn(), stop: vi.fn(), attempts: { markChecked: vi.fn() } },
      cost: Object.assign(vi.fn(), { detail: vi.fn() }),
      boxOperations: { list: async () => [] },
      disks: { kept: async () => ({ disks: [], unavailable: [] }) },
    },
    cloudConnections: { list: vi.fn(), inventory: vi.fn() },
  },
}));
import { api, type MtVm } from '../api';
import { SaasBoxes } from './SaasBoxes';
import { awsMachinesVisible, awsState, machineSummary, awsMachine } from './machines-model';
import { awsVmDetailId } from '../lib/awsConnectionRead';

/** UI redesign wave 3 (Mock 2): ONE list of Azure boxes and AWS virtual machines. */
const vm = (over: Partial<MtVm>): MtVm => ({
  id: 'v1', azureId: '/x/v1', accountId: 'ac1', name: 'web-eu', region: 'northeurope', size: 'D4s_v5', priority: 'spot',
  powerState: 'running', desiredState: 'running', project: null, ...over,
});
const conn = (id: string, name: string): CloudConnectionV1 => ({
  id, name, provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'], status: 'connected', generation: 1,
  createdAt: '', verifiedAt: '', firstInventoryAt: '', errorCode: null, capabilities: { inventory: true, power: true, cost: false, automation: false },
});
const inventory = (resources: CloudInventoryV1['resources']): CloudInventoryV1 => ({ resources, complete: true, errors: [], asOf: '2026-12-05T10:00:00Z' });

const AZURE = [
  vm({ id: 'a1', name: 'dev-ayse', workload: 'interactive', computeRatePerHr: 0.21 }),
  vm({ id: 'a2', name: 'ci-runner', powerState: 'deallocated', lastStartError: 'spot_price_too_low', workload: 'serving' }),
  vm({ id: 'a3', name: 'portal-stg', powerState: 'deallocated', idleRatePerHr: 0.01 }),
];
const FRA = conn('cc1', 'AWS Frankfurt');
const BUILD = { id: 'arn:build', name: 'build-01', location: 'eu-central-1', state: 'stopped', spot: true };
const DEMO = { id: 'arn:demo', name: 'web-demo', location: 'us-east-1', state: 'running', spot: false };

const est = (vmId: string, liveEstimate: number | null, over: Partial<VmCostEstimate> = {}): VmCostEstimate => ({
  vmId, name: vmId, runningHours: 60, ratePerHour: 0.21, computeEstimate: null, diskEstimate: null, ipEstimate: null, liveEstimate,
  currency: 'USD', basis: 'compute+disk+ip', storageSynced: true, ...over,
});
const DETAIL: CostSummary = {
  total: 54.3, currency: 'USD', asOf: '2026-12-05T10:00:00Z', partial: false, billed: 198, billedCurrency: 'USD', billedPartial: false, billedReason: null,
  excludesIdleStorage: false, vms: [est('a1', 38.1), est('a2', 2.2, { storageSynced: false }), est('a3', 14)],
};
const BILLED: MtCost = { mtdBilledUsd: 198, mtdBilledIsEstimate: false, savedUsd: 95, idlePerMonthUsd: 43, currency: 'USD', note: '' };
const mtList = vi.mocked(api.mt.vms.list);
const costDetail = vi.mocked(api.mt.cost.detail);
const costSummary = vi.mocked(api.mt.cost);
const connList = vi.mocked(api.cloudConnections.list);
const inv = vi.mocked(api.cloudConnections.inventory);

function renderList(role: 'admin' | 'operator' | 'finops' | 'auditor' | 'viewer', props: Partial<Parameters<typeof SaasBoxes>[0]> = {}) {
  const onSelect = vi.fn();
  const onOpenAws = vi.fn();
  render(<MantineProvider><SaasBoxes role={role} onSelect={onSelect} withAws onOpenAws={onOpenAws} {...props} /></MantineProvider>);
  return { onSelect, onOpenAws };
}
const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });
const names = () => within(screen.getByRole('table')).getAllByRole('row').slice(1).map((r) => r.querySelector('td')?.querySelector('button, p')?.textContent);

beforeEach(() => {
  mtList.mockResolvedValue(AZURE);
  connList.mockResolvedValue([FRA]);
  inv.mockResolvedValue(inventory([BUILD, DEMO]));
  costDetail.mockResolvedValue(DETAIL);
  costSummary.mockResolvedValue(BILLED);
});
afterEach(() => vi.resetAllMocks());

describe('the merged Machines list', () => {
  it('lists Azure and AWS rows together, each with its cloud badge, region and its own action', async () => {
    const { onSelect, onOpenAws } = renderList('admin');
    await screen.findByText('build-01');
    expect(within(row('dev-ayse')).getByText('Azure')).toBeInTheDocument();
    expect(within(row('dev-ayse')).getByText('northeurope')).toBeInTheDocument();
    expect(within(row('build-01')).getByText('AWS')).toBeInTheDocument();
    expect(within(row('build-01')).getByText('eu-central-1')).toBeInTheDocument();
    expect(within(row('build-01')).getByText('Stopped')).toBeInTheDocument();
    expect(within(row('web-demo')).getByText('on-demand · AWS Frankfurt')).toBeInTheDocument();

    // Azure keeps its distinct spot class and its operator note; the running box offers Stop.
    expect(within(row('ci-runner')).getByText('Price too low')).toBeInTheDocument();
    expect(within(row('ci-runner')).getByText('raise max-price')).toBeInTheDocument();
    expect(within(row('dev-ayse')).getByText('$0.21/hr compute')).toBeInTheDocument();
    expect(within(row('portal-stg')).getByRole('button', { name: 'Wake' })).toBeInTheDocument();
    // AWS rows read no rate and offer no list power action: Open leads to its detail (power + active hours).
    expect(within(row('build-01')).queryByRole('button', { name: /wake|stop|start/i })).toBeNull();
    expect(within(row('build-01')).getByText('rate not read — storage can still bill')).toBeInTheDocument();
    await userEvent.click(within(row('build-01')).getByRole('button', { name: 'Open build-01 (AWS)' }));
    expect(onOpenAws).toHaveBeenCalledWith(awsVmDetailId('cc1', 'arn:build'));
    await userEvent.click(within(row('dev-ayse')).getByRole('button', { name: 'dev-ayse' }));
    expect(onSelect).toHaveBeenCalledWith('a1');

    // Summary: running = 1 Azure + 1 AWS; asleep = 1 Azure + 1 AWS stopped; attention = the Azure price block only.
    expect(screen.getByLabelText('2 running')).toBeInTheDocument();
    expect(screen.getByLabelText('2 asleep')).toBeInTheDocument();
    expect(screen.getByLabelText('1 needs attention')).toBeInTheDocument();
    // The month card (admin sees cost): CostSummary.total with its scope, plus the billed month (mtdBilledIsEstimate false).
    const card = await screen.findByRole('group', { name: '$54.30 this month, estimated' });
    expect(card).toHaveTextContent('estimate · compute + disk + IP · network excluded · managed Azure boxes · billed $198.00 · last ~2 days not billed yet');
    expect(card).not.toHaveTextContent('approximate');
    expect(inv).toHaveBeenCalledTimes(1); // one inventory read per connection per visit
  });

  it('filters by cloud, by attention and by workload type, and sorts by name', async () => {
    renderList('operator');
    await screen.findByText('build-01');
    expect(names()).toEqual(['build-01', 'ci-runner', 'dev-ayse', 'portal-stg', 'web-demo']);
    const chips = screen.getByRole('group', { name: 'Filter machines' });
    expect(within(chips).getAllByRole('button').map((b) => b.textContent)).toEqual(['All 5', 'Needs attention 1', 'dev box 1', 'serving 1', 'Azure 3', 'AWS 2']);

    await userEvent.click(within(chips).getByRole('button', { name: 'AWS 2' }));
    expect(names()).toEqual(['build-01', 'web-demo']);
    expect(within(chips).getByRole('button', { name: 'AWS 2' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(within(chips).getByRole('button', { name: 'Needs attention 1' }));
    expect(names()).toEqual(['ci-runner']);
    await userEvent.click(within(chips).getByRole('button', { name: 'dev box 1' }));
    expect(names()).toEqual(['dev-ayse']);
    await userEvent.click(within(chips).getByRole('button', { name: 'Azure 3' }));
    expect(names()).toEqual(['ci-runner', 'dev-ayse', 'portal-stg']);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort machines' }), 'rate');
    expect(names()).toEqual(['dev-ayse', 'portal-stg', 'ci-runner']); // $0.21 compute, $0.01 disk+IP, unknown last
  });

  it('opened from an AWS link, the list starts filtered to AWS', async () => {
    renderList('admin', { initialFilter: 'aws' });
    await screen.findByText('build-01');
    expect(names()).toEqual(['build-01', 'web-demo']);
  });

  it('a role whose AWS nav has no machines sees no AWS rows and issues no AWS read', async () => {
    for (const role of ['viewer', 'finops'] as const) {
      expect(awsMachinesVisible(role, false)).toBe(false);
      const { unmount } = render(<MantineProvider><SaasBoxes role={role} withAws onOpenAws={vi.fn()} /></MantineProvider>);
      await screen.findByText('dev-ayse');
      expect(screen.queryByText('build-01')).toBeNull();
      expect(within(screen.getByRole('group', { name: 'Filter machines' })).queryByRole('button', { name: /AWS/ })).toBeNull();
      unmount();
    }
    expect(connList).not.toHaveBeenCalled();
    expect(inv).not.toHaveBeenCalled();
    for (const role of ['admin', 'operator', 'auditor'] as const) expect(awsMachinesVisible(role, false)).toBe(true);
  });

  it('reads AWS connections one after another; a failed read is a note in the list and never hides the other rows', async () => {
    const STO = conn('cc2', 'AWS Stockholm');
    connList.mockResolvedValue([FRA, STO]);
    let release: (v: CloudInventoryV1) => void = () => undefined;
    inv.mockImplementation((id: string) => (id === 'cc1'
      ? new Promise<CloudInventoryV1>((resolve) => { release = resolve; })
      : Promise.reject(new Error('The connection check is busy.'))));
    renderList('admin');
    await screen.findByText('dev-ayse');
    await waitFor(() => expect(inv).toHaveBeenCalledWith('cc1'));
    expect(inv).toHaveBeenCalledTimes(1); // the second connection waits for the first
    release(inventory([BUILD]));
    expect(await screen.findByText('AWS Stockholm (AWS 123456789012): machines could not be read')).toBeInTheDocument();
    expect(screen.getByText('build-01')).toBeInTheDocument();
    expect(screen.getByText('dev-ayse')).toBeInTheDocument();
    expect(inv).toHaveBeenCalledTimes(2);
  });
});

describe('the "This month" card and column', () => {
  const cell = (name: string) => within(row(name)).getAllByRole('cell')[4];
  it('each Azure row shows its month-to-date estimate (approx. when disk/IP are not synced); AWS rows point to Cost; default sort is this month, high first', async () => {
    renderList('admin');
    await screen.findByText('build-01');
    expect(await screen.findByText('$38.10')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'This month' })).toHaveAttribute('scope', 'col');
    expect(cell('dev-ayse')).toHaveTextContent('$38.10');
    expect(cell('ci-runner')).toHaveTextContent('$2.20approx.');
    expect(cell('portal-stg')).toHaveTextContent('$14.00');
    expect(cell('build-01')).toHaveTextContent('—tagged cost is per account, on Cost');
    expect(names()).toEqual(['dev-ayse', 'portal-stg', 'ci-runner', 'build-01', 'web-demo']);
  });

  it('a partial estimate says it is approximate; an estimate-only month adds no billed figure', async () => {
    costDetail.mockResolvedValue({ ...DETAIL, partial: true });
    costSummary.mockResolvedValue({ ...BILLED, mtdBilledIsEstimate: true });
    renderList('admin');
    const card = await screen.findByRole('group', { name: '$54.30 this month, estimated' });
    expect(card).toHaveTextContent('approximate: some boxes are not fully priced');
    expect(card).not.toHaveTextContent('billed $');
  });

  it('a role that does not see cost gets "—" and no cost read', async () => {
    renderList('operator');
    await screen.findByText('build-01');
    expect(screen.getByRole('group', { name: '— this month, estimated' })).toHaveTextContent('your role does not see cost');
    expect(cell('dev-ayse')).toHaveTextContent('—');
    expect(cell('build-01').textContent).toBe('—');
    expect(costDetail).not.toHaveBeenCalled();
    expect(costSummary).not.toHaveBeenCalled();
  });
});

describe('machines-model', () => {
  it('AWS states: running and stopped are counted; terminated and unknown are never asleep', () => {
    const m = (state: string) => awsMachine(FRA, { ...BUILD, id: state, state });
    const s = machineSummary([vm({ powerState: 'running' })], ['running', 'stopped', 'pending', 'terminated', 'weird'].map(m));
    expect(s).toEqual({ running: 2, asleep: 1, attention: 0, transitioning: 1, other: 2, awsStopped: 1 });
    expect(awsState('terminated').bucket).toBe('other');
  });
});
