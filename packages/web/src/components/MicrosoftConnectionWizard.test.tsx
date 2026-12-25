import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
vi.mock('../api', () => ({ api: { azureInteractive: { status: vi.fn(), groups: vi.fn(), configure: vi.fn() }, mt: { accounts: { recheck: vi.fn() }, express: { get: vi.fn(), start: vi.fn(), availability: vi.fn(), grant: vi.fn(), discover: vi.fn(), chooseScope: vi.fn(), abandon: vi.fn() } } } }));
import { api } from '../api';
import { MicrosoftConnectionWizard } from './MicrosoftConnectionWizard';
import { previewV3 } from '../test/expressPreview';

const attempt: ExpressConnectAttemptV1 = { v: 2, attemptId: 'ea1', orgId: 'org1', accountId: '', pendingAccount: { name: 'Work Azure' }, state: 'awaiting-admin-consent', pendingExchange: 'authorization-code', failureReason: null, handoffId: null, evidence: null, consentedTenantId: 'tenant', startedAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z' };
const account: MtAccount = { id: 'a1', name: 'Work Azure', cloud: 'azure', source: 'express-app', identity: 'Microsoft application', health: 'degraded', healthStatus: 'unchecked', healthDetail: 'Not verified', tier: 'power' };
function view(props: Partial<React.ComponentProps<typeof MicrosoftConnectionWizard>> = {}, strict = false) {
  const callbacks = { onClose: vi.fn(), onSaved: vi.fn(), onOpenAccount: vi.fn(), onConnectionsChange: vi.fn() };
  const content = (next = props) => <MantineProvider><MicrosoftConnectionWizard opened role="admin" accounts={[]} accountsStatus="ready" {...callbacks} {...next}/></MantineProvider>;
  const rendered = render(strict ? <StrictMode>{content()}</StrictMode> : content());
  return { ...rendered, ...callbacks, rerenderWizard: (next: typeof props) => rendered.rerender(strict ? <StrictMode>{content(next)}</StrictMode> : content(next)) };
}
beforeEach(() => {
  vi.resetAllMocks(); window.history.replaceState({}, '', '/accounts');
  vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [] });
  vi.mocked(api.mt.express.get).mockResolvedValue(attempt);
});
afterEach(() => { vi.useRealTimers(); });

describe('Microsoft wizard state and server-backed return', () => {
  it('checks other access during cost waiting and requires a successful later cost check to clear refusal', async () => {
    vi.useFakeTimers();
    const lastCostRetryAt = new Date(Date.now() + 60_000).toISOString();
    const denied: MtAccount = { ...account, healthStatus: 'cost-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-09-01T08:00:00Z', lastCostError: 'Azure denied cost permission', lastCostErrorCategory: 'forbidden', lastCostRetryAt };
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    vi.mocked(api.mt.accounts.recheck).mockResolvedValueOnce(denied).mockResolvedValueOnce(denied).mockResolvedValueOnce({ ...denied, lastCostRetryAt: null, lastCostError: null, lastCostErrorCategory: null, lastCostOkAt: '2026-10-01T08:01:00Z' });
    view({ returned: { attemptId: 'ea1', reason: null, handoffToken: null } });
    await act(async () => {});
    expect(screen.getByText('Azure denied cost permission')).toBeVisible();
    expect(screen.getByText(/earlier cost access refusal remains unresolved/)).toHaveTextContent(new Date(lastCostRetryAt).toLocaleString());
    expect(screen.getByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check sign-in and machines' })));
    expect(api.mt.accounts.recheck).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Azure denied cost permission')).toBeVisible();
    expect(screen.queryByText(/Azure permissions can take time/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue to connection summary' })).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.getByText('Azure denied cost permission')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(api.mt.accounts.recheck).toHaveBeenCalledTimes(2);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check again' })));
    expect(api.mt.accounts.recheck).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(screen.queryByText('Azure denied cost permission')).toBeNull();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('offers a cost repair only for the saved Express account and keeps summary continuation available', async () => {
    const denied: MtAccount = { ...account, azureTenantId: 'tenant', subscriptionId: 'sub', scopeRg: 'production', healthStatus: 'cost-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastCostError: 'Azure denied cost permission', lastCostErrorCategory: 'forbidden' };
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    vi.mocked(api.mt.accounts.recheck).mockResolvedValue(denied);
    const onRepair = vi.fn();
    view({ returned: { attemptId: 'ea1', reason: null, handoffToken: null }, onRepair });
    await userEvent.click(await screen.findByRole('button', { name: 'Repair cost access' }));
    expect(onRepair).toHaveBeenCalledExactlyOnceWith(denied);
    expect(screen.getByText(/Waiting alone does not repair a missing permission/)).toBeVisible();
    expect(screen.queryByText(/Azure permissions can take time/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue to connection summary' })).toBeEnabled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it.each(['admin', 'operator'] as const)('opens the five-stage default account entry for %s without creating an attempt', async role => {
    view({ role });
    const progress = screen.getByRole('list', { name: 'Connection progress' });
    expect(within(progress).getAllByRole('listitem')).toHaveLength(5);
    expect(await screen.findByRole('button', { name: 'Connect Microsoft' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /Service Principal|Workload Identity Federation/ })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it.each(['auditor', 'viewer', 'finops'] as const)('does not request Microsoft connection state or show an auth action for %s', role => {
    view({ role });
    expect(screen.getByText(/needs the Admin or Operator role/)).toBeVisible();
    expect(api.azureInteractive.status).not.toHaveBeenCalled();
    expect(api.mt.express.get).not.toHaveBeenCalled();
  });
  it('restores the returned attempt with GET and never invents a lost authorization URL or auto-starts/grants', async () => {
    view({ returned: { attemptId: 'ea1', reason: 'provider says connected', handoffToken: null } });
    expect(await screen.findByText('Not connected yet — the approval is still outstanding')).toBeVisible();
    expect(api.mt.express.get).toHaveBeenCalledWith('ea1');
    expect(screen.getByRole('list', { name: 'Connection progress' }).querySelector('[aria-current="step"]')).toHaveTextContent('Permissions');
    expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
  });
  it.each(['partial', 'recovery-required', 'cancellation-requested', 'failed', 'abandoned'] as const)('keeps %s incomplete without a runtime check or grant', async state => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, state, failureReason: state === 'failed' ? 'consent-declined' : null });
    view({ returned: { attemptId: 'ea1', reason: null, handoffToken: null } });
    await waitFor(() => expect(api.mt.express.get).toHaveBeenCalled());
    expect(screen.getByRole('list', { name: 'Connection progress' }).querySelector('[aria-current="step"]')).toHaveTextContent('Permissions');
    expect(screen.queryByText('Your Azure connection is ready')).toBeNull();
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('a persisted grant enters verification once under StrictMode and never substitutes saved permissions for runtime proof', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    let resolve!: (row: MtAccount) => void;
    vi.mocked(api.mt.accounts.recheck).mockReturnValue(new Promise(done => { resolve = done; }));
    const events = view({ returned: { attemptId: 'ea1', reason: null, handoffToken: null } }, true);
    await screen.findByText('Checking application sign-in, machine access and cost access…');
    expect(screen.getByRole('heading', { name: 'Check Azure access' })).toBeVisible();
    expect(screen.queryByText('Your Azure connection is ready')).toBeNull();
    expect(api.mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('a1');
    await act(async () => resolve(account));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to connection summary' }));
    expect(screen.getByRole('heading', { name: 'Connection saved — access needs attention' })).toBeVisible();
    expect(screen.getByRole('list', { name: 'Connection progress' })).toHaveTextContent('Verify — needs attention');
    expect(events.onSaved).toHaveBeenCalledOnce();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('an explicit retry of an empty partial attempt advances from Permissions to Verify after persistence', async () => {
    const preview = previewV3({tenantId:'tenant',clientId:'app',scope:'/subscriptions/sub/resourceGroups/dev',costScope:'/subscriptions/sub',digest:'current-reviewed-digest'});
    vi.mocked(api.mt.express.get).mockResolvedValue({...attempt,state:'partial',failureReason:'grant-identity-mismatch',retryable:true,preview,operation:{status:'partial',journal:[]}});
    vi.mocked(api.mt.express.grant).mockResolvedValue({...attempt,state:'granted',accountId:'a1',failureReason:null,preview});
    let completeCheck!: (row:MtAccount)=>void;
    vi.mocked(api.mt.accounts.recheck).mockReturnValue(new Promise(resolve=>{completeCheck=resolve;}));
    view({returned:{attemptId:'ea1',reason:null,handoffToken:null}},true);
    const retry=await screen.findByRole('button',{name:'Reconcile and retry the same grant'});
    expect(screen.getByRole('list',{name:'Connection progress'}).querySelector('[aria-current="step"]')).toHaveTextContent('Permissions');
    expect(api.mt.express.grant).not.toHaveBeenCalled();expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
    await userEvent.click(retry);
    expect(api.mt.express.grant).toHaveBeenCalledExactlyOnceWith('ea1',preview.digest);
    expect(await screen.findByRole('heading',{name:'Check Azure access'})).toBeVisible();
    expect(screen.getByRole('list',{name:'Connection progress'}).querySelector('[aria-current="step"]')).toHaveTextContent('Verify');
    expect(api.mt.accounts.recheck).toHaveBeenCalledExactlyOnceWith('a1');
    expect(screen.queryByText('Your Azure connection is ready')).toBeNull();
    await act(async()=>completeCheck(account));
    expect(await screen.findByRole('button',{name:'Continue to connection summary'})).toBeEnabled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });
  it('rejects a recheck for another account, then permits an explicit retry with current proof', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    vi.mocked(api.mt.accounts.recheck).mockResolvedValueOnce({ ...account, id: 'other' }).mockResolvedValueOnce({ ...account, healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' });
    view({ returned: { attemptId: 'ea1', reason: null, handoffToken: null } });
    expect(await screen.findByText('The saved connection could not be checked. Retry the access check.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('heading', { name: 'Your Azure connection is ready' })).toBeVisible();
    expect(api.mt.accounts.recheck).toHaveBeenCalledTimes(2);
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('accepts later persisted parent health only for this granted account without another automatic mutation', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    vi.mocked(api.mt.accounts.recheck).mockResolvedValue({ ...account, healthStatus: 'role-blocked' });
    const blocked: MtAccount = { ...account, healthStatus: 'role-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleError: 'Earlier scoped machine refusal' };
    const props = { returned: { attemptId: 'ea1', reason: null, handoffToken: null }, accounts: [blocked], onVerify: api.mt.accounts.recheck };
    const events = view(props);
    await screen.findByRole('button', { name: 'Continue to connection summary' });
    const proof: MtAccount = { ...account, healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' };
    events.rerenderWizard({ ...props, accounts: [blocked, { ...proof, id: 'other' }] });
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    events.rerenderWizard({ ...props, accounts: [proof] });
    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('heading', { name: 'Your Azure connection is ready' })).toBeVisible();
    expect(api.mt.accounts.recheck).not.toHaveBeenCalled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('a successful parent probe supersedes an earlier failed check for the same saved account', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    vi.mocked(api.mt.accounts.recheck).mockRejectedValue(new Error('Temporary check failure'));
    const props = { returned: { attemptId: 'ea1', reason: null, handoffToken: null }, accounts: [account], onVerify: api.mt.accounts.recheck };
    const events = view(props);
    await screen.findByText('Temporary check failure');
    events.rerenderWizard({ ...props, accounts: [{ ...account, healthStatus: 'ok', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostOkAt: '2026-10-01T08:00:00Z' }] });
    expect(screen.queryByText('Temporary check failure')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('heading', { name: 'Your Azure connection is ready' })).toBeVisible();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
});


describe('persisted Microsoft account refresh', () => {
  const returned = { attemptId: 'ea1', reason: null, handoffToken: null };
  const denied: MtAccount = { ...account, healthStatus: 'cost-blocked', lastTokenOkAt: '2026-10-01T08:00:00Z', lastRoleOkAt: '2026-10-01T08:00:00Z', lastCostError: 'Azure denied cost permission', lastCostErrorCategory: 'forbidden' };
  const ready: MtAccount = { ...denied, healthStatus: 'ok', lastCostOkAt: '2026-10-02T13:05:52Z', lastCostError: null, lastCostErrorCategory: null };
  it.each(['role-blocked', 'secret-expiring', 'ok'] as const)('does not mistake retained %s status for a renewed credential check under StrictMode', async healthStatus => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    const renewed: MtAccount = { ...account, healthStatus, lastTokenOkAt: null, lastRoleOkAt: null,
      lastRoleError: 'Earlier machine refusal', lastCostRetryAt: new Date(Date.now() + 600_000).toISOString() };
    const onVerify = vi.fn().mockResolvedValue(renewed);
    view({ returned, accounts: [renewed], onVerify }, true);
    await waitFor(() => expect(onVerify).toHaveBeenCalledExactlyOnceWith('a1', false, true));
    expect(await screen.findByRole('button', { name: 'Check sign-in and machines' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.grant).not.toHaveBeenCalled();
  });
  it('deduplicates a manual check during cost waiting and does not hide a fresh token failure', async () => {
    const waiting: MtAccount = { ...ready, lastCostRetryAt: new Date(Date.now() + 600_000).toISOString() };
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    let finish!: (row: MtAccount) => void;
    const onVerify = vi.fn(() => new Promise<MtAccount>(resolve => { finish = resolve; }));
    const events = view({ returned, accounts: [waiting], onVerify });
    const button = await screen.findByRole('button', { name: 'Check sign-in and machines' });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(onVerify).toHaveBeenCalledExactlyOnceWith('a1');
    const refused: MtAccount = { ...waiting, healthStatus: 'token-error', healthDetail: 'Saved application sign-in refused' };
    events.rerenderWizard({ returned, accounts: [refused], onVerify });
    await act(async () => finish(refused));
    expect(screen.getByText('Saved application sign-in refused')).toBeVisible();
    expect(screen.getAllByText('A working application sign-in is needed to check this access.')).toHaveLength(2);
    expect(screen.queryByText('Verified', { exact: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });
  it('updates an open wizard from persisted GET health without another provider check', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    const onVerify = vi.fn().mockResolvedValue(denied);
    const events = view({ returned, accounts: [denied], onVerify });
    expect(await screen.findByText('Azure denied cost permission')).toBeVisible();
    events.rerenderWizard({ returned, accounts: [ready], onVerify });
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(screen.queryByText('Azure denied cost permission')).toBeNull();
    expect(onVerify).not.toHaveBeenCalled();
  });
  it('does not retain prior success after same-ID rotation, scope reset or deletion', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted', scope: '/subscriptions/old/resourceGroups/old' });
    const onVerify = vi.fn().mockResolvedValue(ready);
    const events = view({ returned, accounts: [ready], onVerify });
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeEnabled();
    events.rerenderWizard({ returned, accounts: [{ ...account, healthStatus: 'token-error', subscriptionId: 'sub-current', scopeRg: 'new-scope', lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null }], onVerify });
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.getByText(/sub-current.*new-scope/)).toBeVisible();
    events.rerenderWizard({ returned, accounts: [], onVerify });
    expect(screen.queryByLabelText('Current Azure access checks')).toBeNull();
    expect(onVerify).not.toHaveBeenCalled();
  });
  it('keeps a newer GET denial when an earlier manual POST returns old success', async () => {
    vi.mocked(api.mt.express.get).mockResolvedValue({ ...attempt, accountId: 'a1', state: 'granted' });
    let finish!: (row: MtAccount) => void;
    const onVerify = vi.fn(() => new Promise<MtAccount>(resolve => { finish = resolve; }));
    const events = view({ returned, accounts: [ready], onVerify });
    await screen.findByRole('button', { name: 'Continue' });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    events.rerenderWizard({ returned, accounts: [denied], onVerify });
    await act(async () => finish(ready));
    expect(screen.getByText('Azure denied cost permission')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(onVerify).toHaveBeenCalledExactlyOnceWith('a1');
  });
});
