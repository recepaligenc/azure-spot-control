import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { RegionListV1 } from '@idlezero/contracts';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 0 } })) },
    mt: {
      accounts: vi.fn(async () => ['a1', 'a2'].map((id) => ({ id, cloud: 'azure', name: id, identity: 'sp', scopeRg: 'rg', health: 'healthy', healthDetail: '', tier: 'power' }))),
      eviction: vi.fn(),
      vms: { create: vi.fn(), placement: vi.fn() },
      cost: Object.assign(vi.fn(), {
        estimate: vi.fn(async () => ({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'ok', asOf: '' })),
        regions: vi.fn(), sizePrice: vi.fn(),
      }),
    },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const catalog: RegionListV1 = { v: 1, source: 'azure-live', fetchedAt: '2026-09-26T00:00:00Z', note: '', regions: [
  { name: 'eastus', displayName: 'East US', geographyGroup: 'US' },
  { name: 'westeurope', displayName: 'West Europe', geographyGroup: 'Europe' },
] };
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('No network in unit tests'); }));
  vi.mocked(api.mt.cost.regions).mockResolvedValue(catalog);
  vi.mocked(api.mt.cost.sizePrice).mockImplementation(async (region, size) => ({ size, region, currency: 'USD', spotHourly: 0.012, onDemandHourly: 0.1, onDemandMonthly247: 73, spotCapable: true, basis: 'payg-list-compute-only' }));
  vi.mocked(api.mt.eviction).mockResolvedValue({ evictions30d: 3, capacityBlockedNow: 0, quotaBlockedNow: 0, perSku: [{ sku: 'Standard_D2as_v5', region: 'westeurope', evictions: 3, advisory: '' }] });
  vi.mocked(api.mt.vms.placement).mockImplementation(async (_account, size) => ({ asOf: '2026-09-26T00:00:00Z', size, reason: 'ok', best: 'westeurope', note: 'Capacity only.', scores: [
    { region: 'eastus', level: 'low', restricted: false, quotaAvailable: true, available: false },
    { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: true, available: true },
  ] }));
});
afterEach(() => { sessionStorage.clear(); vi.clearAllMocks(); vi.unstubAllGlobals(); });
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const show = () => { const r = render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm(); return r; };
async function secondAccount() {
  await userEvent.click(screen.getByRole('textbox', { name: 'Cloud account' }));
  await userEvent.click(await screen.findByRole('option', { name: 'a2 · sp' }));
}

describe('SaasCreate passes account-bound geography into actual placement advice', () => {
  it('shows suggested context without changing the selected region or triggering create', async () => {
    show();
    expect(await screen.findByText(/Different Azure geography: US → Europe/)).toBeInTheDocument();
    expect(await screen.findByText('Spot list price: USD 0.012/hour.')).toBeInTheDocument();
    expect(screen.getByText(/30-day eviction records: 3/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Region' })).toHaveValue('East US');
    expect(api.mt.vms.create).not.toHaveBeenCalled();
  });

  it('clears prior account geography while the new region request is pending; failed fallback remains unknown', async () => {
    let rejectSecond!: (reason: Error) => void;
    vi.mocked(api.mt.cost.regions).mockImplementation(async (account) => account === 'a1' ? catalog : new Promise((_resolve, reject) => { rejectSecond = reject; }));
    show();
    await screen.findByText(/Different Azure geography: US → Europe/);
    await secondAccount();
    await waitFor(() => expect(api.mt.cost.regions).toHaveBeenCalledWith('a2'));
    expect(await screen.findByText(/Geography comparison unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/Different Azure geography/)).toBeNull();
    await act(async () => { rejectSecond(new Error('catalog unavailable')); });
    expect(await screen.findByText(/Geography comparison unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Region' })).toHaveValue('East US');
  });

  it('ignores late prior-account region metadata and leaves legacy metadata unknown', async () => {
    let resolveFirst!: (value: RegionListV1) => void;
    const legacy = { ...catalog, source: 'cache' as const, regions: catalog.regions.map(({ name, displayName }) => ({ name, displayName })) };
    vi.mocked(api.mt.cost.regions).mockImplementation(async (account) => account === 'a1' ? new Promise((resolve) => { resolveFirst = resolve; }) : legacy);
    show();
    await waitFor(() => expect(api.mt.cost.regions).toHaveBeenCalledWith('a1'));
    await secondAccount();
    await waitFor(() => expect(api.mt.cost.regions).toHaveBeenCalledWith('a2'));
    await act(async () => { resolveFirst(catalog); });
    expect(await screen.findByText(/Geography comparison unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/Different Azure geography/)).toBeNull();
  });
});
