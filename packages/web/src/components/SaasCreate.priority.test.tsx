import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep real exports (ApiError etc.) — only `api` is stubbed
  api: {
    myIp: vi.fn(async () => ({ ip: null })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      accounts: vi.fn(),
      // The form now also asks for spot CAPACITY advice (D13 group C); rejecting keeps these tests about the
      // purchase model — the hint degrades to "—" and blocks nothing.
      vms: { create: vi.fn(async () => ({ id: 'v1', name: 'b', priority: 'on-demand' })), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), {
        estimate: vi.fn(async () => ({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'ok', asOf: '' })),
        sizePrice: vi.fn(async (_r: string, size: string) => ({ v: 1, size, region: 'eastus', currency: 'USD', spotHourly: /B/.test(size) ? null : 0.018, onDemandHourly: 0.086, onDemandMonthly247: 63, spotCapable: !/B/.test(size), basis: 'payg-list-compute-only' })),
        vmSizes: vi.fn(async () => ({
          v: 1, region: 'eastus', source: 'azure-live', fetchedAt: new Date().toISOString(), note: '',
          sizes: [
            { name: 'Standard_D2as_v5', category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false },
            { name: 'Standard_B2s', category: 'general-purpose', vCpus: 2, ramGiB: 4, gpus: 0, maxDataDisks: 4, spotCapable: false, restricted: false },
          ],
        })),
      }),
    },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const mt = api.mt as unknown as { accounts: ReturnType<typeof vi.fn> };
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme', identity: 'sp', health: 'healthy', healthDetail: '', tier: 'power' }];
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: React.ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no net'); }));
afterEach(() => vi.clearAllMocks());

describe('SaasCreate — purchase model (C1, radio + per-size support)', () => {
  it('shows BOTH models as radios with guidance; defaults to Spot; switching to On-demand selects it', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Purchase model');
    expect(screen.getByRole('radio', { name: /Spot/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'On-demand' })).toBeInTheDocument();
    expect(screen.getByText(/may be evicted when Azure needs capacity/i)).toBeInTheDocument();
    expect(screen.getByText(/no eviction, but it bills the on-demand rate/i)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Spot/i })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'On-demand' }));
    expect(screen.getByRole('radio', { name: 'On-demand' })).toBeChecked();
  });

  /** Domain pass DA6 (2026-09-22): spot capacity odds do not apply to a box that never waits on spot capacity. */
  it('the SPOT capacity hint shows for a spot box and disappears for an on-demand one', async () => {
    sessionStorage.clear(); // the form restores a saved draft — an earlier test's On-demand choice would start this one there
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Purchase model');
    expect(await screen.findByText('Spot capacity here:')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'On-demand' }));
    expect(screen.queryByText('Spot capacity here:')).toBeNull();
  });

  it('picking an on-demand-only (B-series) size in the explorer DISABLES Spot and moves the choice to On-demand', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Purchase model');
    expect(screen.getByRole('radio', { name: /Spot/i })).toBeEnabled(); // D-series default supports spot
    // open the explorer, choose the B-series (on-demand only), select
    await userEvent.click(screen.getByRole('button', { name: /Change/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Choose Standard_B2s' }));
    await userEvent.click(screen.getByRole('button', { name: 'Select' }));
    // Spot is now unavailable for this size → disabled, and the choice auto-moved to On-demand
    expect(screen.getByRole('radio', { name: /Spot/i })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'On-demand' })).toBeChecked();
  });
});
