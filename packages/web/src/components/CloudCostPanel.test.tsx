import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CloudConnectionV1, CloudCostCacheV1 } from '@idlezero/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { CloudCostPanel } from './CloudCostPanel';
vi.mock('../api', () => ({ api: { cloudConnections: { cost: vi.fn(), approveCost: vi.fn(), queryCost: vi.fn(), revokeCost: vi.fn(), prepareBilling: vi.fn(), verifyBilling: vi.fn(), revokeBilling: vi.fn() } } }));
const connection: CloudConnectionV1 = { id: 'cc' + '1'.repeat(24), name: 'AWS', provider: 'aws', scopeId: '123456789012', regions: [], generation: 3, status: 'connected', createdAt: new Date().toISOString(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
  capabilities: { inventory: true, power: false, cost: false, automation: false }, awsBilling: { status: 'trust-verified', verification: 'trust-only', trustVerifiedAt: null, ownershipTag: { key: 'spotOrg', value: 'n' + 'a'.repeat(24) } } };
const cache: CloudCostCacheV1 = { connectionId: connection.id, generation: 3, source: 'persisted-only', queryEnabled: true, latest: null, snapshot: null };
const view = (c = connection, canQuery = true) => <MantineProvider><CloudCostPanel connection={c} canManage={false} canQuery={canQuery} onChanged={async () => undefined} /></MantineProvider>;
beforeEach(() => { vi.resetAllMocks(); vi.mocked(api.cloudConnections.cost).mockResolvedValue(cache); });
describe('explicit single-query AWS cost consent', () => {
  it('reads cached data without provider queries or exposing financial mutations to auditors', async () => {
    render(view(connection, false)); const user = userEvent.setup();
    await screen.findByText(/Missing data does not mean zero spend/);
    await user.click(screen.getByRole('button', { name: 'Read saved result (no AWS query)' }));
    expect(api.cloudConnections.cost).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Approve one query allowance' })).not.toBeInTheDocument();
    expect(api.cloudConnections.queryCost).not.toHaveBeenCalled();
  });
  it('requires approval and a second deliberate send, then blocks retry after a lost response', async () => {
    const allowance = { budgetId: 'budget:' + 'a'.repeat(32), generation: 3, maxRequests: 1, consumed: 0, status: 'active' as const, expiresAt: new Date(Date.now() + 60_000).toISOString(), estimatedMaximumQueryChargesUsd: '0.01', requestPriceUsd: '0.01' as const, pricingScope: 'primary-billing-view' as const };
    vi.mocked(api.cloudConnections.approveCost).mockResolvedValue(allowance);
    vi.mocked(api.cloudConnections.queryCost).mockRejectedValue(new Error('Response lost; read saved result'));
    render(view()); const user = userEvent.setup();
    const approve = await screen.findByRole('button', { name: 'Approve one query allowance' });
    expect(approve).toBeDisabled();
    await user.click(screen.getByLabelText(/I approve one paid AWS query/)); await user.click(approve);
    const send = await screen.findByRole('button', { name: 'Run approved paid query once' });
    expect(api.cloudConnections.queryCost).not.toHaveBeenCalled(); await user.click(send);
    await screen.findByText('Response lost; read saved result'); expect(send).toBeDisabled();
    expect(api.cloudConnections.queryCost).toHaveBeenCalledTimes(1);
    expect(api.cloudConnections.approveCost).toHaveBeenCalledWith(connection.id, expect.objectContaining({ maxRequests: 1, acknowledgePaidQueries: true, expectedGeneration: 3 }));
  });
  it('shows a definite billing refusal without pretending the provider outcome is unknown', async () => {
    vi.mocked(api.cloudConnections.cost).mockResolvedValue({ ...cache, latest: { requestId: 'a'.repeat(32), generation: 3, state: 'failed', code: 'cost-forbidden', at: new Date().toISOString(), completedAt: new Date().toISOString() } });
    render(view());
    expect(await screen.findByText(/AWS refused billing access/)).toBeInTheDocument();
    expect(screen.queryByText(/Latest query: outcome-unknown/)).not.toBeInTheDocument();
    expect(api.cloudConnections.queryCost).not.toHaveBeenCalled();
  });
  it('rejects a cached response belonging to another account', async () => {
    vi.mocked(api.cloudConnections.cost).mockResolvedValue({ ...cache, connectionId: 'foreign' });
    render(view()); expect(await screen.findByText('Cost result scope changed')).toBeInTheDocument();
    expect(api.cloudConnections.queryCost).not.toHaveBeenCalled();
  });
  it('ignores a late result after switching connections', async () => {
    let finish!: (value: CloudCostCacheV1) => void;
    const next = { ...connection, id: 'cc' + '2'.repeat(24) };
    vi.mocked(api.cloudConnections.cost).mockImplementationOnce(() => new Promise(r => { finish = r; })).mockResolvedValue({ ...cache, connectionId: next.id, queryEnabled: false });
    const ui = render(view()); ui.rerender(view(next));
    await screen.findByText('Paid queries are disabled in this deployment. Saved results remain readable.');
    await act(async () => { finish(cache); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve one query allowance' })).toBeDisabled());
  });
});
