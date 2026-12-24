import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

// Controllable api mock — the size-explorer open/select/close interaction is the unit under test, so the
// explorer's catalog + price feeds are per-test spies alongside the estimate the form always fetches.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep real exports (ApiError etc.) — only `api` is stubbed
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      accounts: vi.fn(),
      // D13 group C — see SaasCreate.test.tsx; the capacity hint must not interfere with the explorer tests.
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn(), vmSizes: vi.fn(), sizes: vi.fn() }),
    },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const mt = api.mt as unknown as {
  accounts: ReturnType<typeof vi.fn>;
  cost: { estimate: ReturnType<typeof vi.fn>; vmSizes: ReturnType<typeof vi.fn>; sizes: ReturnType<typeof vi.fn> };
};
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp: gatekeeper', scopeRg: 'granted-rg', health: 'healthy', healthDetail: '', tier: 'power' }];
const CATALOG = {
  v: 1 as const, region: 'eastus', source: 'azure-live' as const, fetchedAt: new Date().toISOString(), note: '',
  sizes: [
    { name: 'Standard_D2as_v5', category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false },
    { name: 'Standard_F8as_v7', category: 'compute-optimized', vCpus: 8, ramGiB: 16, gpus: 0, maxDataDisks: 16, spotCapable: true, restricted: false },
  ],
};
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
// The wizard's last-resort egress lookup calls ipify from the browser — tests never hit the network (§3.4).
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
afterEach(() => vi.clearAllMocks());

describe('SaasCreate — size explorer select commits AND closes', () => {
  it('clicking Select closes the explorer panel and the collapsed Size summary shows the picked size', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' });
    mt.cost.vmSizes.mockResolvedValue(CATALOG);
    mt.cost.sizes.mockResolvedValue(undefined); // no price feed — rows show "—", irrelevant here
    render1(<SaasCreate role="admin" />);

    // open the explorer
    const toggle = await screen.findByRole('button', { name: /Change ▾/ });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = await screen.findByRole('group', { name: /Choose a size/ });

    // pick a different size row, then commit with Select
    await userEvent.click(await within(panel).findByRole('button', { name: 'Choose Standard_F8as_v7' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Select' }));

    // the panel CLOSES (the toggle reads "Change ▾" again, collapsed) …
    expect(await screen.findByRole('button', { name: /Change ▾/ })).toHaveAttribute('aria-expanded', 'false');
    // … and the picked size shows in the collapsed Size summary — i.e. OUTSIDE the (collapsed-but-mounted) panel
    expect(screen.getAllByText('Standard_F8as_v7').some((el) => !panel.contains(el))).toBe(true);
  });
});
