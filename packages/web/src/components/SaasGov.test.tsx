import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: { mt: { permissions: vi.fn(), billing: vi.fn(), accounts: vi.fn().mockResolvedValue([]), capabilities: vi.fn(), setCapabilityIntent: vi.fn() } },
}));
import { api } from '../api';
import { SaasPermissions } from './SaasPermissions';
import { SaasBilling } from './SaasBilling';

const mt = api.mt as unknown as { permissions: ReturnType<typeof vi.fn>; billing: ReturnType<typeof vi.fn>; capabilities: ReturnType<typeof vi.fn> };
const render1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('SaasPermissions (least-privilege, for the security reviewer)', () => {
  it('declarations stay distinct from verification; missing RG is configuration, never an Azure role', async () => {
    mt.permissions.mockResolvedValue([{ capability: 'Create', requiredRole: 'VM Contributor', status: 'required' }]);
    mt.capabilities.mockResolvedValue([
      { v: 1, key: 'power', title: 'Power', grantState: 'declared', effective: true, intent: true, toggleable: true, missing: [],
        lastSuccessAt: new Date().toISOString(), probeHealth: 'ok', verification: { complete: false, basis: 'declaration', requiredActions: ['start'], verifiedActions: [], evidence: [], scope: null } },
      { v: 1, key: 'create', title: 'Create', grantState: 'partial', effective: false, intent: true, toggleable: true, missing: ['scopeRg'], lastSuccessAt: null, probeHealth: 'ok' },
    ]);
    render1(<SaasPermissions selectedAccountId="a1" onSelectAccount={() => {}} />);
    expect(await screen.findByText(/declared .*not verified$/)).toBeTruthy();
    expect(screen.getByText(/Set the resource group in Cloud accounts/)).toBeTruthy();
    expect(screen.queryByText(/grant.*scopeRg.*Azure/)).toBeNull();
  });

  it('open-page timer and focus age the evidence without issuing provider/API rechecks', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-09-26T12:00:00Z'); vi.setSystemTime(now);
    mt.permissions.mockResolvedValue([{ capability: 'Power', requiredRole: 'VM Contributor', status: 'covered' }]);
    mt.capabilities.mockResolvedValue([{ v: 1, key: 'power', title: 'Power', grantState: 'granted', effective: true, intent: true,
      toggleable: true, missing: [], lastSuccessAt: new Date(now).toISOString(), probeHealth: 'ok',
      verification: { complete: true, basis: 'scoped-evidence', requiredActions: ['start'], verifiedActions: ['start'], scope: '/subscriptions/sub',
        expiresAt: new Date(now + 30_000).toISOString(), evidence: [{ source: 'authorization-check' }] } }]);
    await act(async () => { render1(<SaasPermissions selectedAccountId="a1" onSelectAccount={() => {}} />); });
    expect(screen.getByText('granted')).toBeTruthy();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText('verification expired')).toBeTruthy();
    act(() => { vi.setSystemTime(now + 3_600_000); fireEvent.focus(window); });
    expect(screen.getByText(/stale — last verified 1h ago/)).toBeTruthy();
    expect(mt.capabilities).toHaveBeenCalledTimes(1);
    expect(mt.permissions).toHaveBeenCalledTimes(1);
  });
  it('renders the least-privilege requirements: requested roles + denied-by-design + the no-data guarantee', async () => {
    mt.permissions.mockResolvedValueOnce([
      { capability: 'VM / disk lifecycle (the managed boxes)', requiredRole: 'Virtual Machine Contributor — scoped to your chosen scope (RG recommended)', status: 'required' },
      { capability: 'Billed cost read (spend tracking)', requiredRole: 'Cost Management Reader — SUBSCRIPTION scope (an RG grant is not enough)', status: 'optional-default-on' },
      { capability: 'Assign Azure RBAC / grant ourselves more access', requiredRole: '— VM Contributor cannot assign roles', status: 'denied' },
    ]);
    render1(<SaasPermissions />);
    expect((await screen.findAllByText(/Cost Management Reader/)).length).toBeGreaterThan(0); // row + footer both name it
    expect(screen.getAllByText(/requested at connect/i).length).toBeGreaterThan(0); // the 'required' badge (truth-model; 'default-on at connect' also matches)
    expect(screen.getByText(/default-on at connect/i)).toBeTruthy(); // cost = optional-default-on (D1/D2)
    expect(screen.getByText(/Assign Azure RBAC/i)).toBeTruthy(); // the denied-by-design row
    expect(screen.getByText(/operational commitment/i)).toBeTruthy(); // the honest data-access footer (no false "cannot")
  });

  it('error state', async () => {
    mt.permissions.mockRejectedValueOnce(new Error('x'));
    render1(<SaasPermissions />);
    expect(await screen.findByText(/Couldn’t load permissions/i)).toBeTruthy();
  });
});

describe('SaasBilling (subscription with us, separate from cloud bill)', () => {
  it('shows plan + seats + the "separate from your cloud bill" framing; a non-admin sees Change plan disabled (RBAC)', async () => {
    mt.billing.mockResolvedValueOnce({ plan: 'Standard', planTier: 'standard', seatsUsed: 5, seatsTotal: 10, managedBoxes: 16, boxesTotal: 5, canGrow: false, renews: '2026-07-01' });
    render1(<SaasBilling role="auditor" />);
    expect(await screen.findByText(/5 of 10 used/i)).toBeTruthy();
    expect(await screen.findByText(/16 of 5 used — at capacity/i)).toBeTruthy(); // box headroom + at-capacity hint (finding #6)
    expect(screen.getByText(/separate from your cloud bill/i)).toBeTruthy();
    // RBAC shape (§4.0): forbidden ≠ dead — disabled WITH the needs-Admin hint (the admin flow lives in SaasBilling.test)
    expect(screen.getByRole('button', { name: /change plan/i })).toHaveProperty('disabled', true);
    expect(screen.getByText(/needs the Admin role/i)).toBeTruthy();
  });

  it('error state', async () => {
    mt.billing.mockRejectedValueOnce(new Error('x'));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText(/Couldn’t load billing/i)).toBeTruthy();
  });
});
