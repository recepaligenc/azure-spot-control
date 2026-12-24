import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { MtAccount } from '../api';
vi.mock('../api', () => ({ api: { mt: { accounts: { update: vi.fn(), recheck: vi.fn(), remove: vi.fn() }, vms: { list: vi.fn() }, accountPermissionCheck: vi.fn(), accountOffboard: vi.fn(), accountGrant: vi.fn() } } }));
import { api } from '../api';
import { MicrosoftConnectionManager } from './MicrosoftConnectionManager';

const account: MtAccount = { id: 'a1', name: 'Work Azure', cloud: 'azure', source: 'express-app', identity: 'Microsoft application', health: 'degraded', healthDetail: 'Not checked', healthStatus: 'unchecked', tier: 'power', azureTenantId: 'tenant', subscriptionId: 'subscription', scopeRg: 'production' };
const callbacks = () => ({ onBack: vi.fn(), onChanged: vi.fn(), onRemoved: vi.fn(), onReconfirm: vi.fn() });
function view(props: Partial<React.ComponentProps<typeof MicrosoftConnectionManager>> = {}) {
  const events = callbacks();
  const rendered = render(<MantineProvider><MicrosoftConnectionManager account={account} {...events} {...props}/></MantineProvider>);
  return { ...rendered, ...events };
}
beforeEach(() => { vi.resetAllMocks(); vi.mocked(api.mt.vms.list).mockResolvedValue([]); });
afterEach(() => { vi.useRealTimers(); });
function noLegacy() {
  expect(api.mt.accountPermissionCheck).not.toHaveBeenCalled();
  expect(api.mt.accountOffboard).not.toHaveBeenCalled();
  expect(api.mt.accountGrant).not.toHaveBeenCalled();
}

describe('Microsoft application account management', () => {
  it('checks a renewed account once during cost waiting and preserves unresolved cost evidence', async () => {
    const renewed: MtAccount = { ...account, lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null,
      lastCostError: 'Earlier cost refusal', lastCostErrorCategory: 'forbidden', lastCostRetryAt: new Date(Date.now() + 60_000).toISOString() };
    let finish!: (row: MtAccount) => void;
    vi.mocked(api.mt.accounts.recheck).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    view({ account: renewed });
    const button = screen.getByRole('button', { name: 'Check sign-in and machines' });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(api.mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('a1');
    await act(async () => finish({ ...renewed, healthStatus: 'cost-blocked', lastTokenOkAt: '2026-10-03T06:07:00Z', lastRoleOkAt: '2026-10-03T06:07:00Z' }));
    expect(screen.getAllByText('Verified', { exact: true })).toHaveLength(2);
    expect(screen.getByText('Earlier cost refusal')).toBeVisible();
    expect(screen.getByText(/earlier cost access refusal remains unresolved/)).toHaveTextContent(new Date(renewed.lastCostRetryAt!).toLocaleString());
    expect(screen.queryByText('Access verified')).toBeNull();
    noLegacy();
  });
  it('keeps cost repair available alongside independent verification during the provider wait', async () => {
    const denied: MtAccount = { ...account, lastCostError: 'Cost permission refused', lastCostErrorCategory: 'forbidden', lastCostRetryAt: new Date(Date.now() + 60_000).toISOString(), lastTokenOkAt: '2026-10-01T08:00:00Z' };
    const events = view({ account: denied });
    expect(screen.getByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
    expect(screen.getByText('Cost permission refused')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Repair cost access' }));
    expect(events.onReconfirm).toHaveBeenCalledExactlyOnceWith(denied);
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
    noLegacy();
  });
  it('updates cost retry guidance at expiry without automatically querying or promoting old evidence', async () => {
    vi.useFakeTimers();
    view({ account: { ...account, healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z', lastCostRetryAt: new Date(Date.now() + 1_000).toISOString() } });
    expect(screen.getByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
    expect(screen.queryByText('Access verified')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
    expect(screen.getByRole('button', { name: 'Verify access' })).toBeEnabled();
    expect(screen.queryByText('Access verified')).toBeNull();
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
  });
  it.each(['unauthorized', 'transient'] as const)('does not label %s as a repairable permission denial', category => {
    view({ account: { ...account, lastCostError: 'Current cost error', lastCostErrorCategory: category } });
    expect(screen.queryByRole('button', { name: 'Repair cost access' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconfirm existing permissions' })).toBeEnabled();
  });
  it('saves only a trimmed display name through the current account API', async () => {
    vi.mocked(api.mt.accounts.update).mockResolvedValue({ ...account, name: 'Renamed Azure' });
    const events = view();
    expect(screen.getByText(/Microsoft application · ongoing automation access/)).toBeVisible();
    expect(screen.queryByText(/secret-less|federated/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Rename connection' }));
    const name = screen.getByLabelText('Connection name');
    await userEvent.clear(name);
    expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled();
    await userEvent.type(name, '  Renamed Azure  ');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(api.mt.accounts.update).toHaveBeenCalledExactlyOnceWith('a1', { name: 'Renamed Azure' });
    expect(await screen.findByRole('heading', { name: 'Renamed Azure' })).toBeVisible();
    expect(events.onChanged).toHaveBeenCalledOnce();
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
    noLegacy();
  });
  it.each(['operator', 'auditor', 'viewer'] as const)('does not offer admin mutations to %s', role => {
    view({ role });
    expect(screen.getByText('Managing this connection needs the Admin role.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Verify access' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rename connection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from this app' })).toBeNull();
    expect(api.mt.accounts.update).not.toHaveBeenCalled();
    expect(api.mt.accounts.remove).not.toHaveBeenCalled();
    noLegacy();
  });
  it('rechecks this account and retains incomplete access rather than claiming saved means healthy', async () => {
    vi.mocked(api.mt.accounts.recheck).mockResolvedValue({ ...account, healthStatus: 'role-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleError: 'Selected scope denied' });
    view();
    await userEvent.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(await screen.findByText('Selected scope denied')).toBeVisible();
    expect(api.mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('a1');
    expect(screen.queryByText('Access verified')).toBeNull();
    noLegacy();
  });
  it('reconfirmation passes the original account, while absent identity disables that action', async () => {
    const events = view();
    await userEvent.click(screen.getByRole('button', { name: 'Reconfirm existing permissions' }));
    expect(events.onReconfirm).toHaveBeenCalledExactlyOnceWith(account);
    events.unmount();
    view({ account: { ...account, subscriptionId: undefined } });
    expect(screen.getByRole('button', { name: 'Reconfirm existing permissions' })).toBeDisabled();
  });
  it('requires the exact account name, discloses retained Azure resources, and preserves the account on 409', async () => {
    vi.mocked(api.mt.vms.list).mockResolvedValue([{ accountId: 'a1' }, { accountId: 'a1' }, { accountId: 'other' }] as never);
    vi.mocked(api.mt.accounts.remove).mockRejectedValueOnce(Object.assign(new Error('A machine is still being created. Wait and retry.'), { status: 409 })).mockResolvedValueOnce(undefined);
    const events = view();
    await userEvent.click(screen.getByRole('button', { name: 'Remove from this app' }));
    expect(await screen.findByText('2 managed machine records will leave this workspace.')).toBeVisible();
    expect(screen.getByText(/Azure VMs remain: running machines keep billing/)).toBeVisible();
    expect(screen.getByText(/Azure role assignments and the shared application identity are not deleted/)).toBeVisible();
    expect(screen.getByText(/These shared permissions can support other accounts/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Remove connection' })).toHaveFocus();
    const confirm = screen.getByRole('button', { name: 'Remove Work Azure' });
    const input = screen.getByLabelText('Type “Work Azure” to confirm');
    expect(confirm).toBeDisabled();
    await userEvent.type(input, 'work azure'); expect(confirm).toBeDisabled();
    await userEvent.clear(input); await userEvent.type(input, 'Work Azure '); expect(confirm).toBeDisabled();
    await userEvent.clear(input); await userEvent.type(input, 'Work Azure'); await userEvent.click(confirm);
    expect(await screen.findByText('A machine is still being created. Wait and retry.')).toBeVisible();
    expect(events.onRemoved).not.toHaveBeenCalled();
    expect(api.mt.accounts.remove).toHaveBeenCalledExactlyOnceWith('a1');
    await userEvent.click(confirm);
    await waitFor(() => expect(events.onRemoved).toHaveBeenCalledOnce());
    noLegacy();
  });
  it('discloses unknown dependent records when their list cannot be loaded', async () => {
    vi.mocked(api.mt.vms.list).mockRejectedValue(new Error('Unavailable'));
    view(); await userEvent.click(screen.getByRole('button', { name: 'Remove from this app' }));
    expect(await screen.findByText(/Their exact count could not be confirmed/)).toBeVisible();
    expect(api.mt.accounts.remove).not.toHaveBeenCalled();
  });
  it('discards a verification response for a manager that was unmounted', async () => {
    let resolve!: (value: MtAccount) => void;
    vi.mocked(api.mt.accounts.recheck).mockReturnValue(new Promise(done => { resolve = done; }));
    const events = view(); await userEvent.click(screen.getByRole('button', { name: 'Verify access' }));
    events.unmount(); await act(async () => resolve(account));
    expect(events.onChanged).not.toHaveBeenCalled();
  });
});

it('keeps the current parent health after a delayed controlled verification response', async () => {
  const proof: MtAccount = { ...account, healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' };
  const denied: MtAccount = { ...proof, lastCostError: 'New persisted denial', lastCostErrorCategory: 'forbidden', lastCostRetryAt: new Date(Date.now() + 60_000).toISOString() };
  let finish!: (row: MtAccount) => void;
  const onVerify = vi.fn(() => new Promise<MtAccount>(resolve => { finish = resolve; }));
  const events = callbacks();
  const content = (row: MtAccount) => <MantineProvider><MicrosoftConnectionManager account={row} {...events} onVerify={onVerify}/></MantineProvider>;
  const current = render(content(proof));
  await userEvent.click(screen.getByRole('button', { name: 'Verify access' }));
  current.rerender(content(denied));
  await act(async () => finish(proof));
  expect(screen.getByText('New persisted denial')).toBeVisible();
  expect(screen.queryByText('Access verified')).toBeNull();
  expect(screen.getByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
  expect(onVerify).toHaveBeenCalledExactlyOnceWith(account.id);
});

describe('GRANT-1 W4 — the account page names the permission update', () => {
  const status = (over: Partial<NonNullable<MtAccount['express']>>): NonNullable<MtAccount['express']> => ({ installedManifestVersion: 1, currentManifestVersion: 2,
    permissionsNeedUpdate: true, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false, ...over });
  it('an older permission set is updated through the same re-authorization', async () => {
    const older = { ...account, express: status({}) };
    const events = view({ account: older });
    expect(screen.getByText('Permissions need updating')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Update permissions' }));
    expect(events.onReconfirm).toHaveBeenCalledExactlyOnceWith(older);
  });
  it('an unfinished provider registration is finished through it', () => {
    view({ account: { ...account, express: status({ installedManifestVersion: 2, permissionsNeedUpdate: false, providerActionNeeded: true }) } });
    expect(screen.getByText('Azure setup incomplete')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Finish Azure setup' })).toBeEnabled();
  });
  it('a whole-subscription account is not offered a re-authorization the server would refuse', () => {
    view({ account: { ...account, scopeRg: null, express: status({ updateRequiresNewConnection: true }) } });
    expect(screen.getByText(/This connection covers a whole subscription/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Reconfirm existing permissions|Update permissions/ })).toBeNull();
    expect(screen.getByText(/connect a new account and choose a resource group/)).toBeVisible();
  });
  it('an account without the summary keeps the earlier reconfirm action', () => {
    view();
    expect(screen.getByRole('button', { name: 'Reconfirm existing permissions' })).toBeEnabled();
    expect(screen.queryByText('Permissions need updating')).toBeNull();
  });
});

describe('LIVE-F6 — the manage view says before the click that automatic setup is not available on this server', () => {
  const needsUpdate: MtAccount = { ...account, express: { installedManifestVersion: 1, currentManifestVersion: 2, permissionsNeedUpdate: true, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false } };
  const HINT = 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on, then reload this page.';

  it('disables the reconfirm button with the exact hint wired through aria-describedby, and does not start anything', async () => {
    const { onReconfirm } = view({ account: needsUpdate, availability: { ready: false, reason: 'permission-grants-disabled' } });
    const button = screen.getByRole('button', { name: 'Update permissions' });
    expect(button).toBeDisabled();
    const note = screen.getByText(HINT);
    expect(button).toHaveAttribute('aria-describedby', note.id);
    await userEvent.click(button);
    expect(onReconfirm).not.toHaveBeenCalled();
  });

  it.each([null, { ready: true, reason: 'ready' } as const])('stays enabled when availability is %j', async availability => {
    const { onReconfirm } = view({ account: needsUpdate, availability });
    const button = screen.getByRole('button', { name: 'Update permissions' });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(HINT)).toBeNull();
    await userEvent.click(button);
    expect(onReconfirm).toHaveBeenCalledExactlyOnceWith(needsUpdate);
  });
});
