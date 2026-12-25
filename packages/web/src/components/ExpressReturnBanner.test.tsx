import { expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ExpressReturnBanner } from './ExpressReturnBanner';
import { api } from '../api';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { previewV3 } from '../test/expressPreview';

vi.mock('../api', () => ({ api: { mt: { accounts: vi.fn(), express: { availability: vi.fn(), get: vi.fn(), start: vi.fn(), discover: vi.fn(), chooseScope: vi.fn(), grant: vi.fn(), handoff: vi.fn(), abandon: vi.fn() } } } }));
const methods = vi.mocked(api.mt.express);
const attempt = (over: Partial<ExpressConnectAttemptV1> = {}): ExpressConnectAttemptV1 => ({
  v: 2, attemptId: 'ea1', orgId: 'o1', accountId: '', pendingAccount: {name:'Pending Azure'}, state: 'awaiting-subscription-admin', pendingExchange: null,
  failureReason: null, handoffId: 'hf1', evidence: null, consentedTenantId: null,
  startedAt: '2026-09-26T00:00:00.000Z', updatedAt: '2026-09-26T00:00:00.000Z', ...over,
});
const ui = (handoffToken?: string | null) => render(<MantineProvider><ExpressReturnBanner attemptId="ea1" handoffToken={handoffToken} /></MantineProvider>);
beforeEach(() => { vi.resetAllMocks(); vi.mocked(api.mt.accounts).mockResolvedValue(['a1','original-account'].map(id=>({id,cloud:'azure',name:'Saved',identity:'app',tier:'power',health:'healthy',healthDetail:'',source:'express-app',azureTenantId:'tenant1',subscriptionId:'s1'}))); methods.availability.mockResolvedValue({ready:true,reason:'ready'}); window.history.replaceState({}, '', '/accounts'); });
afterEach(() => { vi.useRealTimers(); });

it('restores an expired abandoned attempt with an explicit original-target restart and no automatic write', async () => {
  methods.get.mockResolvedValue(attempt({state:'abandoned',failureReason:'expired',handoffId:'old-guest',consentedTenantId:'tenant1',retryable:false,operation:{status:'partial',journal:[]}}));
  methods.start.mockResolvedValue(attempt({attemptId:'ea2',state:'awaiting-admin-consent',handoffId:null,authorizationUrl:'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize'}));
  ui();
  const restart=await screen.findByRole('button',{name:'Restart authorization for this connection'});
  expect(methods.start).not.toHaveBeenCalled();expect(methods.grant).not.toHaveBeenCalled();
  expect(screen.queryByText('Some Azure changes were recorded')).toBeNull();
  await userEvent.click(restart);
  expect(methods.start).toHaveBeenCalledExactlyOnceWith({name:'Pending Azure',tenantId:'tenant1'});
  expect(await screen.findByRole('link',{name:'Continue to Microsoft'})).toBeVisible();
  expect(methods.grant).not.toHaveBeenCalled();
});

it('shows a real one-time administrator URL and keeps the bearer exclusively in its fragment', async () => {
  methods.get.mockResolvedValue(attempt()); ui('one-time-secret');
  expect(await screen.findByText('Give this link to an Azure administrator')).toBeInTheDocument();
  const value = screen.getByText(/\/express-handoff\?/).textContent!;
  const url = new URL(value);
  expect(url.origin).toBe(window.location.origin); expect(url.pathname).toBe('/express-handoff');
  expect(url.searchParams.get('org')).toBe('o1'); expect(url.searchParams.get('attempt')).toBe('ea1');
  expect(url.search).not.toContain('one-time-secret'); expect(new URLSearchParams(url.hash.slice(1)).get('handoff')).toBe('one-time-secret');
  expect(screen.getByRole('button', { name: 'Copy administrator link' })).toBeInTheDocument();
  expect(screen.getByText(/does not create an application account/)).toBeInTheDocument();
  expect(screen.queryByText(/cannot open it in a browser yet/i)).toBeNull();
});

it('a reload without the bearer renders no fake copyable token', async () => {
  methods.get.mockResolvedValue(attempt()); ui(null);
  await screen.findByText('Not connected yet — waiting for an account owner');
  expect(screen.queryByText('Give this link to an Azure administrator')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy administrator link' })).toBeNull();
});

it('stale handoff fragments are hidden after a verified terminal grant', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'granted', handoffId: null, evidence: { v: 1, roleDefinitionId: 'r1', assignmentId: 'a1', scope: '/subscriptions/s1', verifiedAt: '2026-09-26T10:00:00.000Z' } }));
  ui('stale-secret');
  await screen.findByText('Permissions saved');
  expect(screen.queryByText(/stale-secret/)).toBeNull();
  expect(screen.getByText(/Last confirmed against Azure/)).toHaveTextContent('/subscriptions/s1');
  expect(screen.getByText(/permissions can be changed/)).toBeInTheDocument();
});

it('uses the persisted state for success and offers resume discovery after the OAuth return', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'granting', handoffId: null }));
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" reason="The return completed" /></MantineProvider>);
  expect(await screen.findByText('Approved — choosing where we may manage machines')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Read available subscriptions' })).toBeInTheDocument();
  expect(methods.start).not.toHaveBeenCalled(); expect(methods.grant).not.toHaveBeenCalled();
  expect(screen.queryByText('Permissions saved')).toBeNull();
});

it.each(['partial', 'recovery-required', 'cancellation-requested'] as const)('%s never gets the completed connection message', async state => {
  methods.get.mockResolvedValue(attempt({ state, operation: { status: 'partial', journal: [] } })); ui();
  await screen.findByText(state);
  expect(screen.queryByText('Permissions saved')).toBeNull();
  expect(screen.queryByText(/Nothing was changed in your subscription/)).toBeNull();
});

it.each(['cancellation-requested', 'abandoned', 'failed'] as const)('a restored %s keeps read-only journal evidence even when resume controls are absent', async state => {
  const scope = '/subscriptions/s1/resourceGroups/production';
  const recordedAt = '2026-09-26T12:34:56.000Z';
  methods.get.mockResolvedValue(attempt({ state, handoffId: null, retryable: false, failureReason: state === 'failed' ? 'assignment-refused' : null,
    operation: { status: state === 'cancellation-requested' ? 'running' : 'partial', journal: [
      { key: 'machines', scope, roleDefinitionId: 'r1', assignmentId: 'as1', principalId: 'p1', stage: 'assignment-written', ownership: 'created', at: recordedAt },
      { key: 'cost', scope: '/subscriptions/s1', roleDefinitionId: 'r2', assignmentId: 'as2', principalId: 'p1', stage: 'planned', ownership: 'unknown', at: recordedAt },
    ] } }));
  const onConnected = vi.fn();
  render(<MantineProvider><ExpressReturnBanner guided attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  expect(await screen.findByText('Recorded permission progress')).toBeVisible();
  expect(screen.getByText(/Cancellation cannot undo a completed Azure write/)).toBeVisible();
  if (state === 'cancellation-requested') expect(screen.getByText(/An Azure request may still finish/)).toBeVisible();
  else expect(screen.getByText(/reconcile any recorded changes before starting another/)).toBeVisible();
  await userEvent.click(screen.getByText('Recorded permission steps'));
  const recorded = screen.getByLabelText('Permission checkpoint 1');
  expect(within(recorded).getByText('Role assignment written')).toBeVisible();
  expect(within(recorded).getByText('Assignment created by this attempt')).toBeVisible();
  expect(within(recorded).getByText(`Scope: ${scope}`)).toBeVisible();
  expect(recorded.querySelector('time')).toHaveAttribute('datetime', recordedAt);
  expect(recorded.querySelector('time')).toHaveTextContent(new Date(recordedAt).toLocaleString());
  const planned = within(screen.getByLabelText('Permission checkpoint 2'));
  expect(planned.getByText('Planned — write not confirmed')).toBeVisible();
  expect(planned.getByText('Ownership not confirmed')).toBeVisible();
  expect(planned.queryByText('Role assignment verified')).toBeNull();
  expect(screen.getByText('Support reference: ea1')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reconcile and retry the same grant' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Read available subscriptions' })).toBeNull();
  expect(screen.queryByText('Permissions saved')).toBeNull();
  expect(methods.get).toHaveBeenCalledExactlyOnceWith('ea1');
  expect(methods.start).not.toHaveBeenCalled();
  expect(methods.grant).not.toHaveBeenCalled();
  expect(methods.handoff).not.toHaveBeenCalled();
  expect(onConnected).not.toHaveBeenCalled();
});

it('a sponsor can read a guest-owned partial journal without receiving grant or retry controls', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'partial', retryable: true, operation: { status: 'partial', journal: [
    { key: 'machines', scope: '/subscriptions/s1', roleDefinitionId: 'r1', assignmentId: 'as1', principalId: 'p1', stage: 'verified', ownership: 'preexisting', at: '2026-09-26T12:34:56.000Z' },
  ] } }));
  render(<MantineProvider><ExpressReturnBanner guided attemptId="ea1" /></MantineProvider>);
  expect(await screen.findByText('Recorded permission progress')).toBeVisible();
  expect(screen.getByText(/administrator who opened the private link must review this result/)).toBeVisible();
  await userEvent.click(screen.getByText('Recorded permission steps'));
  expect(within(screen.getByLabelText('Permission checkpoint 1')).getByText('Existing assignment')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reconcile and retry the same grant' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
  expect(methods.start).not.toHaveBeenCalled();
  expect(methods.grant).not.toHaveBeenCalled();
});

it('failed returns show the API failure reason and unreadable attempts do not report success', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'consent-declined' }));
  const view = ui();
  expect(await screen.findByText(/approval was declined/i)).toBeInTheDocument();
  view.unmount(); methods.get.mockRejectedValue(new Error('This attempt belongs to another organization'));
  ui(); expect(await screen.findByText('This attempt belongs to another organization')).toBeInTheDocument();
  expect(screen.queryByText('Permissions saved')).toBeNull();
});

it('a successful resumed grant updates the parent banner rather than retaining a stale partial outcome', async () => {
  const preview = previewV3({ tenantId: 't1', clientId: 'app1', scope: '/subscriptions/s1', costScope: '/subscriptions/s1', digest: 'current-preview' });
  methods.get.mockResolvedValue(attempt({ state: 'partial', handoffId: null, preview, retryable: true, operation: { status: 'partial', journal: [] } }));
  methods.grant.mockResolvedValue(attempt({ state: 'granted', preview, evidence: { v: 1, roleDefinitionId: 'r1', assignmentId: 'as1', scope: preview.scope, verifiedAt: '2026-09-26T10:00:00Z' } }));
  const onConnected = vi.fn();
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  await userEvent.click(await screen.findByRole('button', { name: 'Reconcile and retry the same grant' }));
  expect(await screen.findByText('Permissions saved')).toBeInTheDocument();
  expect(screen.queryByText('partial')).toBeNull(); expect(screen.queryByText('Permission setup is incomplete')).toBeNull();
  expect(methods.grant).toHaveBeenCalledWith('ea1', 'current-preview');
  expect(onConnected).toHaveBeenCalledOnce();
  expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'ea1', state: 'granted' }));
});

it('polls administrator completion, notifies once, and stops reading after success', async () => {
  vi.useFakeTimers();
  methods.get.mockResolvedValue(attempt());
  const onConnected = vi.fn();
  const view = render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  await act(async () => {});
  expect(screen.getByText(/checks for completion automatically/)).toBeInTheDocument();
  methods.get.mockResolvedValue(attempt({ state: 'granted', updatedAt: '2026-09-26T10:00:00Z' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.getByText('Permissions saved')).toBeInTheDocument();
  expect(onConnected).toHaveBeenCalledOnce();
  const reads = methods.get.mock.calls.length;
  const replacementCallback = vi.fn();
  view.rerender(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={replacementCallback} /></MantineProvider>);
  await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(30_000); });
  expect(methods.get).toHaveBeenCalledTimes(reads);
  expect(replacementCallback).not.toHaveBeenCalled();
  expect(methods.grant).not.toHaveBeenCalled();
  expect(methods.handoff).not.toHaveBeenCalled();
});

it('focus refreshes without overlapping a pending read and discards results after a different return or unmount', async () => {
  methods.get.mockResolvedValue(attempt());
  const onConnected = vi.fn();
  const view = render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  await screen.findByText(/checks for completion automatically/);
  let finish!: (value: ExpressConnectAttemptV1) => void;
  methods.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const before = methods.get.mock.calls.length;
  fireEvent.focus(window); fireEvent.focus(window);
  expect(methods.get).toHaveBeenCalledTimes(before + 1);
  expect(screen.getByRole('button', { name: 'Check connection status' })).toBeDisabled();
  methods.get.mockResolvedValue(attempt({ attemptId: 'ea2', state: 'failed', failureReason: 'expired' }));
  view.rerender(<MantineProvider><ExpressReturnBanner attemptId="ea2" onConnected={onConnected} /></MantineProvider>);
  await screen.findByText(/connection attempt expired/);
  await act(async () => finish(attempt({ state: 'granted' })));
  expect(screen.queryByText('Permissions saved')).toBeNull();
  expect(onConnected).not.toHaveBeenCalled();
  const stoppedAt = methods.get.mock.calls.length;
  fireEvent.focus(window);
  expect(methods.get).toHaveBeenCalledTimes(stoppedAt);
  view.unmount();
  fireEvent.focus(window);
  expect(methods.get).toHaveBeenCalledTimes(stoppedAt);
});

it('retains the last server state after a refresh error and lets the user retry without granting roles', async () => {
  methods.get.mockResolvedValue(attempt());
  const onConnected = vi.fn();
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  await screen.findByText(/checks for completion automatically/);
  methods.get.mockRejectedValueOnce(new Error('Service unavailable'));
  fireEvent.focus(window);
  expect(await screen.findByText('Status refresh failed: Service unavailable')).toBeInTheDocument();
  expect(screen.getByText('Not connected yet — waiting for an account owner')).toBeInTheDocument();
  expect(onConnected).not.toHaveBeenCalled();
  methods.get.mockResolvedValue(attempt({ state: 'granted' }));
  await userEvent.click(screen.getByRole('button', { name: 'Check connection status' }));
  expect(await screen.findByText('Permissions saved')).toBeInTheDocument();
  expect(onConnected).toHaveBeenCalledOnce();
  expect(methods.grant).not.toHaveBeenCalled();
});

it('bounds automatic reads to ten minutes and can explicitly check a long-running handoff again', async () => {
  vi.useFakeTimers();
  methods.get.mockResolvedValue(attempt());
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" /></MantineProvider>);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
  expect(screen.getByText(/Automatic status checks are paused/)).toBeInTheDocument();
  const reads = methods.get.mock.calls.length;
  expect(reads).toBeLessThanOrEqual(122);
  await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(60_000); });
  expect(methods.get).toHaveBeenCalledTimes(reads);
  methods.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'expired' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check connection status' })));
  expect(screen.getByText(/connection attempt expired/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Check connection status' })).toBeNull();
  expect(methods.grant).not.toHaveBeenCalled();
});

it('does not let an older pending read replace the successful result of a resumed grant', async () => {
  const preview = previewV3({ tenantId: 't1', clientId: 'app1', scope: '/subscriptions/s1', costScope: '/subscriptions/s1', digest: 'preview' });
  const waiting = attempt({ preview, state: 'awaiting-subscription-admin' });
  methods.get.mockResolvedValue(waiting);
  methods.grant.mockResolvedValue(attempt({ state: 'granted', preview }));
  const onConnected = vi.fn();
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  await screen.findByText(/checks for completion automatically/);
  expect(screen.queryByRole('button', {name:'Confirm and grant Azure access'})).toBeNull();
  methods.get.mockResolvedValue(attempt({preview,state:'granting',handoffId:null}));
  fireEvent.focus(window);
  await screen.findByRole('button', { name: 'Confirm and grant Azure access' });
  let finish!: (value: ExpressConnectAttemptV1) => void;
  methods.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.focus(window);
  await userEvent.click(screen.getByRole('button', { name: 'Confirm and grant Azure access' }));
  await screen.findByText('Permissions saved');
  await act(async () => finish(waiting));
  expect(screen.getByText('Permissions saved')).toBeInTheDocument();
  expect(onConnected).toHaveBeenCalledOnce();
  await waitFor(() => expect(methods.grant).toHaveBeenCalledOnce());
});

it.each(['reload','transition'])('observes an active administrator without rediscovering or clearing their preview (%s)', async route => {
  const active = attempt({state:'granting',suggestedScope:'/subscriptions/s1'});
  methods.get.mockResolvedValue(route === 'reload' ? active : attempt());
  const onConnected = vi.fn();
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onConnected={onConnected} /></MantineProvider>);
  if(route === 'transition') {
    await screen.findByText(/checks for completion automatically/);
    methods.get.mockResolvedValue(active); fireEvent.focus(window);
  }
  await screen.findByText(/administrator is reviewing this connection in their browser/);
  expect(methods.discover).not.toHaveBeenCalled(); expect(methods.chooseScope).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{name:'Read available subscriptions'})).toBeNull();
  methods.get.mockResolvedValue({...active,state:'granted'}); fireEvent.focus(window);
  await screen.findByText('Permissions saved'); expect(onConnected).toHaveBeenCalledOnce();
  expect(methods.grant).not.toHaveBeenCalled();
});

it('dismiss remains one explicit accessible action', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'granted' })); const onDismiss = vi.fn();
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" onDismiss={onDismiss} /></MantineProvider>);
  await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' })); expect(onDismiss).toHaveBeenCalledOnce();
});

it('a directory-required return preserves the original new-account name across recovery', async () => {
  const user = userEvent.setup();
  methods.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'azure-directory-required', accountId: undefined, pendingAccount: { name: 'Production servers' } }));
  methods.start.mockResolvedValue(attempt({ attemptId: 'next-attempt', state: 'awaiting-admin-consent', accountId: undefined, pendingAccount: { name: 'Production servers' }, authorizationUrl: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize' }));
  ui();
  const input = await screen.findByRole('textbox', { name: /Azure directory domain or ID/ });
  expect(screen.queryByText('Permissions saved')).toBeNull();
  await user.type(input, ' Contoso.onmicrosoft.com ');
  await user.click(screen.getByRole('button', { name: 'Continue with this Azure directory' }));
  expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize');
  expect(methods.start).toHaveBeenCalledWith({ name: 'Production servers', tenantId: 'contoso.onmicrosoft.com' });
  expect(methods.start).toHaveBeenCalledTimes(1);
  expect(methods.get).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Not connected')).toBeNull();
});

it('directory recovery keeps the original existing-account target', async () => {
  const user = userEvent.setup();
  methods.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'azure-directory-required', accountId: 'original-account' }));
  methods.start.mockResolvedValue(attempt({ attemptId: 'next-attempt', state: 'awaiting-admin-consent', authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize' }));
  ui();
  await user.click(await screen.findByRole('button', { name: 'Try another Microsoft account' }));
  await screen.findByRole('link', { name: 'Continue to Microsoft' });
  expect(methods.start).toHaveBeenCalledWith({ accountId: 'original-account', tenantId: undefined });
});

it('a legacy return without its original target explains how to restart and invents no account label', async () => {
  methods.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'azure-directory-required', accountId: undefined, pendingAccount: undefined }));
  ui();
  expect(await screen.findByText(/Start a new connection from Connect account/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Continue with this Azure directory' })).toBeNull();
  expect(methods.start).not.toHaveBeenCalled();
});

it('keeps watching after one failed status read and pauses only after three in a row (W2, 2026-10-04)', async () => {
  vi.useFakeTimers();
  methods.get.mockResolvedValue(attempt());
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" /></MantineProvider>);
  await act(async () => {});
  methods.get.mockRejectedValueOnce(new Error('Service unavailable'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.queryByText(/Automatic status checks are paused/)).toBeNull();
  methods.get.mockResolvedValue(attempt({ state: 'granted', updatedAt: '2026-09-26T10:00:00Z' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.getByText('Permissions saved')).toBeInTheDocument();
  vi.useRealTimers();
});

it('pauses automatic checks after three consecutive failed reads', async () => {
  vi.useFakeTimers();
  methods.get.mockResolvedValue(attempt());
  render(<MantineProvider><ExpressReturnBanner attemptId="ea1" /></MantineProvider>);
  await act(async () => {});
  methods.get.mockRejectedValue(new Error('Service unavailable'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.queryByText(/Automatic status checks are paused/)).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.getByText(/Automatic status checks are paused/)).toBeInTheDocument();
  const reads = methods.get.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(methods.get).toHaveBeenCalledTimes(reads);
  vi.useRealTimers();
});

it('API-F-002: a name-taken setup tells the owner to pick another name and offers no "Finish setup"', async () => {
  // The server's view says it: neither resumable nor retryable — a resume would carry the same taken name.
  methods.get.mockResolvedValue(attempt({ state: 'recovery-required', failureReason: 'name-taken', handoffId: null, consentedTenantId: 'tenant1',
    resumable: false, retryable: false, operation: { status: 'partial', journal: [] } }));
  ui();
  expect(await screen.findByText('An account with this name was created meanwhile — pick another name and start again.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
});
