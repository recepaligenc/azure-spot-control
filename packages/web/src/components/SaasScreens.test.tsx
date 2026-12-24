import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: { mt: { connector: vi.fn(), eviction: vi.fn() } },
}));
import { api } from '../api';
import { SaasConnector } from './SaasConnector';
import { SaasEviction } from './SaasEviction';

const mt = api.mt as unknown as { connector: ReturnType<typeof vi.fn>; eviction: ReturnType<typeof vi.fn> };
const render1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => vi.clearAllMocks());

describe('SaasConnector (data-plane trust)', () => {
  it('renders one row per component of the V1 answer: label, status and the server\'s detail', async () => {
    mt.connector.mockResolvedValueOnce({
      asOf: '2026-12-05T10:00:00.000Z',
      components: [
        { kind: 'agent', status: 'not-deployed', detail: 'no in-VM agent reporting (advisory; fail-open — never auto-stops)' },
        { kind: 'role', status: 'healthy', detail: '2 account(s) · secret-less / no expiry' },
      ],
    });
    render1(<SaasConnector />);
    expect(await screen.findByText('In-VM agent')).toBeTruthy();
    expect(screen.getByText('not-deployed')).toBeTruthy();
    expect(screen.getByText(/never auto-stops/i)).toBeTruthy();
    expect(screen.getByText('Account credential')).toBeTruthy();
    expect(screen.getByText('healthy')).toBeTruthy();
    expect(screen.getByText('2 account(s) · secret-less / no expiry')).toBeTruthy();
    expect(screen.getByText(/^as of /)).toBeTruthy();
  });

  it('shows an error alert on failure (no crash)', async () => {
    mt.connector.mockRejectedValueOnce(new Error('connector_unreachable'));
    render1(<SaasConnector />);
    expect(await screen.findByText(/Couldn’t load connector health/i)).toBeTruthy();
  });
});

describe('SaasEviction (spot advisory — distinct states)', () => {
  it('shows evictions / capacity-blocked / quota-blocked as DISTINCT counts + the no-fallback note', async () => {
    mt.eviction.mockResolvedValueOnce({
      evictions30d: 7, capacityBlockedNow: 2, quotaBlockedNow: 1,
      perSku: [{ sku: 'F8as_v7', region: 'eastus', evictions: 5, advisory: 'try westus2' }],
    });
    render1(<SaasEviction />);
    expect(await screen.findByText('evictions / 30d')).toBeTruthy();
    expect(screen.getByText('capacity-blocked now')).toBeTruthy();
    expect(screen.getByText(/quota-blocked — raise quota/i)).toBeTruthy();
    // Pin the MEANING, not the phrase: the panel must promise that a blocked box never becomes on-demand.
    // The wording changed on 2026-09-08 when the categorical "Spot-only" lead-in was corrected (F11),
    // and an assertion on the old phrasing turned green-to-red for a sentence that had become truer.
    expect(screen.getByText(/never falls back to on-demand|no on-demand fallback/i)).toBeTruthy();
    expect(screen.getByText(/try westus2/i)).toBeTruthy();
  });

  it('shows an error alert on failure', async () => {
    mt.eviction.mockRejectedValueOnce(new Error('unavailable'));
    render1(<SaasEviction />);
    expect(await screen.findByText(/Couldn’t load eviction data/i)).toBeTruthy();
  });
});
