import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

// GRANT-1 W4: the Create box form reads the SELECTED account's capability status and, when `create` is not effective
// because the express connection predates the current permissions, shows the server's reason beside the Live option.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      accounts: vi.fn(),
      capabilities: vi.fn(),
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))), provisionConfig: vi.fn(async () => ({ liveCreateEnabled: false, spendEnabled: true })) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn(() => Promise.reject(new Error('not under test here'))) }),
    },
    sshKeys: { list: vi.fn(async () => { throw new Error('unavailable'); }), save: vi.fn(), remove: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers'; // UI-P1-003 W6: these tests drive the full form

const mt = api.mt as unknown as { accounts: ReturnType<typeof vi.fn>; capabilities: ReturnType<typeof vi.fn>; vms: { placement: ReturnType<typeof vi.fn> } };
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
afterEach(() => { vi.clearAllMocks(); sessionStorage.clear(); });

const REASON = "this connection's confirmed permissions do not include it (creating a box writes a virtual network, network card, public IP and security group; the v1 role has no network write) — update the permissions: an Azure administrator signs in again and approves the current set";
const account = { id: 'x1', cloud: 'azure', name: 'Older permissions', identity: 'Express application', scopeRg: 'rg-legacy', health: 'healthy', healthDetail: '', tier: '—', source: 'express-app' };
const create = (over: Record<string, unknown>) => [{ v: 1, key: 'create', title: 'Create box', toggleable: true, intent: true, grantState: 'missing', effective: false,
  scopeLevel: 'rg', requiredRole: null, missing: [], probeHealth: 'unprobeable', lastSuccessAt: null, reason: REASON, ...over }];

describe('SaasCreate — GRANT-1 create capability reason', () => {
  it('shows the "update the permissions" reason for the selected account, and leaves the Live switch logic alone', async () => {
    mt.accounts.mockResolvedValue([account]);
    mt.capabilities.mockResolvedValue(create({}));
    render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    expect(await screen.findByText(`Live create on this account: ${REASON}.`)).toBeVisible();
    expect(mt.capabilities).toHaveBeenCalledWith('x1');
    // still disabled by the server switches, exactly as before (the reason only explains)
    expect(screen.getByRole('radio', { name: 'Live (real VM)' })).toBeDisabled();
  });

  it('says nothing when create is effective, or refused for another reason', async () => {
    mt.accounts.mockResolvedValue([account]);
    mt.capabilities.mockResolvedValueOnce(create({ effective: true, grantState: 'declared', reason: null }));
    const { unmount } = render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    await waitFor(() => expect(mt.capabilities).toHaveBeenCalledWith('x1'));
    expect(screen.queryByText(/Live create on this account/)).toBeNull();
    unmount();
    mt.capabilities.mockResolvedValueOnce(create({ reason: 'disabled by admin (capability turned off)' }));
    render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    await waitFor(() => expect(mt.capabilities).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Live create on this account/)).toBeNull();
  });

  it('a refused placement score on an express account points at the permission update (the create form passes the account kind)', async () => {
    mt.accounts.mockResolvedValue([{ ...account, express: { installedManifestVersion: 1, currentManifestVersion: 2, permissionsNeedUpdate: true,
      updateRequiresNewConnection: false, providers: [], providerActionNeeded: false } }]);
    mt.capabilities.mockResolvedValue(create({}));
    mt.vms.placement.mockResolvedValue({ asOf: '2026-10-08T10:00:00Z', size: 'Standard_D2as_v5', reason: 'forbidden', scores: [], best: null, note: 'Capacity only.' });
    render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    expect(await screen.findByText('— This connection’s confirmed permissions do not include the spot placement score — update the permissions (an Azure administrator signs in again).')).toBeVisible();
    expect(screen.queryByText(/Compute Recommendations Role/)).toBeNull();
  });

  const forbidden = { asOf: '2026-10-08T10:00:00Z', size: 'Standard_D2as_v5', reason: 'forbidden', scores: [], best: null, note: 'Capacity only.' };
  it('5W2-B3: an express account the server sent no summary for is not called old — the neutral message', async () => {
    mt.accounts.mockResolvedValue([account]); // source express-app, no `express` summary
    mt.capabilities.mockResolvedValue(create({ effective: true, grantState: 'declared', reason: null }));
    mt.vms.placement.mockResolvedValue(forbidden);
    render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    expect(await screen.findByText('— Azure refused the spot placement score for this connection; check the account on the Cloud accounts screen.')).toBeVisible();
    expect(screen.queryByText(/do not include|predate/)).toBeNull();
  });

  it('5W2-B4: a whole-subscription express account is told to connect again, never to re-authorize', async () => {
    mt.accounts.mockResolvedValue([{ ...account, scopeRg: null, express: { installedManifestVersion: 1, currentManifestVersion: 2, permissionsNeedUpdate: true,
      updateRequiresNewConnection: true, providers: [], providerActionNeeded: false } }]);
    mt.capabilities.mockResolvedValue(create({}));
    mt.vms.placement.mockResolvedValue(forbidden);
    render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>); openFullForm();
    expect(await screen.findByText(/^— Azure refused the spot placement score\. This connection covers a whole subscription\./)).toBeVisible();
    // …and the Live create reason gives the same remedy instead of the server's "sign in again", which cannot help here.
    expect(screen.getByText('Live create on this account: This connection covers a whole subscription. The current permissions are granted inside one resource group: connect again and choose a resource group.')).toBeVisible();
    expect(screen.queryByText(/signs in again\)\./)).toBeNull();
  });
});
