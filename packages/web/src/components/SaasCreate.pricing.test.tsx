import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

// M16 — the selected size's price (spot + on-demand + 24/7) shows in the size field; the searchable catalog is the explorer.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep real exports (ApiError etc.) — only `api` is stubbed
  api: {
    myIp: vi.fn(async () => ({ ip: null })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      accounts: vi.fn(),
      // D13 group C — capacity advice is a different question from price; it must not disturb these tests.
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), {
        estimate: vi.fn(async () => ({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'ok', asOf: '' })),
        sizePrice: vi.fn(async (_region: string, size: string) => ({
          v: 1, size, region: 'eastus', currency: 'USD', spotHourly: 0.012, onDemandHourly: 0.096, onDemandMonthly247: 70, spotCapable: true, basis: 'payg-list-compute-only',
        })),
      }),
    },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const mt = api.mt as unknown as { accounts: ReturnType<typeof vi.fn>; cost: { sizePrice: ReturnType<typeof vi.fn> } };
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp: gatekeeper', health: 'healthy', healthDetail: '', tier: 'power' }];
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: React.ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled'); }));
afterEach(() => vi.clearAllMocks());

describe('SaasCreate — selected-size price (M16)', () => {
  it('prices the SELECTED size and shows BOTH the spot AND on-demand rate + 24/7 monthly (owner rule)', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    // the default size (Standard_D2as_v5) is priced via the per-size call
    await waitFor(() => expect(mt.cost.sizePrice).toHaveBeenCalledWith('eastus', 'Standard_D2as_v5'));
    expect(await screen.findByText(/compute-only/i)).toBeInTheDocument();
    // both prices visible for the selected size so the user compares spot vs on-demand
    expect((await screen.findAllByText((t) => /spot \$0\.012\/hr/.test(t))).length).toBeGreaterThan(0);
    expect((await screen.findAllByText((t) => /on-demand \$0\.096\/hr/.test(t))).length).toBeGreaterThan(0);
    expect((await screen.findAllByText((t) => /24\/7 \$70\/mo/.test(t))).length).toBeGreaterThan(0);
  });
});
