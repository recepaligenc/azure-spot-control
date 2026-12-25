import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ExpressConnectFlow, AzureInteractiveConnectPanel, expressFailureMessage } from './ExpressConnectFlow';
import { api } from '../api';
import { providerResultLine, type DiscoveryResultV1, type ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { previewV3 } from '../test/expressPreview';

vi.mock('../api', () => ({
  api: { azureInteractive: { status: vi.fn(), groups: vi.fn(), configure: vi.fn(), vms: vi.fn(), vm: vi.fn(), enroll: vi.fn(), power: vi.fn(), disconnect: vi.fn(), start: vi.fn(), renew: vi.fn(), reauthorize: vi.fn(), forgetDirectory: vi.fn() }, mt: { accounts: vi.fn(), express: {
    availability: vi.fn(), start: vi.fn(), get: vi.fn(), consentReturn: vi.fn(), discover: vi.fn(), chooseScope: vi.fn(),
    resume: vi.fn(), handoff: vi.fn(), grant: vi.fn(), abandon: vi.fn(), resumeSetup: vi.fn(), reauthorize: vi.fn(),
  } } },
}));
const mockApi = api as unknown as { mt: { accounts: ReturnType<typeof vi.fn>; express: Record<string, ReturnType<typeof vi.fn>> } };
const SUB = '11111111-2222-3333-4444-555555555555';
const scope = `/subscriptions/${SUB}/resourceGroups/production`;
const attempt = (over: Partial<ExpressConnectAttemptV1> = {}): ExpressConnectAttemptV1 => ({
  v: 2, attemptId: 'ea1', orgId: 'o1', accountId: 'a1', state: 'awaiting-admin-consent', pendingExchange: 'authorization-code',
  failureReason: null, handoffId: null, evidence: null, consentedTenantId: null,
  startedAt: '2026-09-26T00:00:00.000Z', updatedAt: '2026-09-26T00:00:00.000Z', ...over,
});
const preview = previewV3({ tenantId: 'tenant1', clientId: 'app1', scope, costScope: `/subscriptions/${SUB}`, digest: 'reviewed-digest' });
const journal = [{ key: 'machines', scope, roleDefinitionId: 'role1', assignmentId: 'assignment1', principalId: 'principal1', stage: 'assignment-written' as const, ownership: 'created' as const, at: '2026-09-26T00:00:00.000Z' }];
const discovery = (subscriptionId = ''): DiscoveryResultV1 => ({ v: 1, subscriptionId, visibleResourceGroups: subscriptionId ? ['production'] : [], signerCanAssignRoles: true,
  observedAt: '2026-09-26T00:00:00Z', subscriptions: [{ subscriptionId: SUB, displayName: 'My Azure subscription' }] });
const ui = () => render(<MantineProvider><ExpressConnectFlow target={{ name: 'Test connection' }} /></MantineProvider>);
beforeEach(() => { vi.resetAllMocks(); mockApi.mt.accounts.mockResolvedValue(['a1','existing-account'].map(id=>({id,cloud:'azure',source:'express-app',azureTenantId:'tenant1',subscriptionId:SUB,scopeRg:'production'}))); mockApi.mt.express.availability.mockResolvedValue({ready:true,reason:'ready'}); sessionStorage.clear(); window.history.replaceState({}, '', '/accounts'); });

it('shows the saved mismatch for an empty journal without claiming recorded Azure changes', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({ state:'partial',preview,retryable:true,failureReason:'grant-identity-mismatch',operation:{status:'partial',journal:[]} }));
  render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
  expect(await screen.findByText(/The saved connection or an Azure role assignment no longer matches/)).toBeVisible();
  expect(screen.getByText(/Return to the saved connection and start a new permission review if its details changed/)).toBeVisible();
  expect(screen.getByText('No steps have been recorded. This does not establish that no write occurred.')).toBeInTheDocument();
  expect(screen.queryByText('Some Azure changes were recorded')).toBeNull();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it.each(['partial','recovery-required','abandoned'] as const)('explicitly restarts expired %s with its original target and preserves the old journal', async state => {
  mockApi.mt.express.get.mockResolvedValue(attempt({state,accountId:'',pendingAccount:{name:'Test connection'},consentedTenantId:'tenant1',failureReason:'expired',preview,retryable:false,operation:{status:'partial',journal}}));
  mockApi.mt.express.start.mockResolvedValue(attempt({attemptId:'ea2',accountId:'',state:'awaiting-admin-consent',authorizationUrl:'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize'}));
  render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
  const restart = await screen.findByRole('button',{name:'Restart authorization for this connection'});
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{name:'Reconcile and retry the same grant'})).toBeNull();
  await userEvent.click(restart);
  expect(mockApi.mt.express.start).toHaveBeenCalledExactlyOnceWith({name:'Test connection',tenantId:'tenant1'});
  await screen.findByRole('link',{name:'Continue to Microsoft'});
  expect(screen.getByText('Previous attempt and recorded progress')).toBeInTheDocument();
  expect(screen.getAllByText('Support reference: ea1').length).toBeGreaterThan(0);
  expect(mockApi.mt.express.abandon).not.toHaveBeenCalled();expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('requires reconnecting an expired interactive source instead of silently converting its identity', async () => {
  const onBack = vi.fn();
  mockApi.mt.express.get.mockResolvedValue(attempt({state:'abandoned',failureReason:'expired',operation:{status:'partial',journal}}));
  render(<MantineProvider><ExpressConnectFlow target={{interactiveConnection:'old-session'}} initialAttemptId="ea1" onBack={onBack}/></MantineProvider>);
  expect(await screen.findByText(/Go back and reconnect the selected Microsoft account to start a new permission attempt/)).toBeVisible();
  expect(screen.queryByRole('button',{name:'Restart authorization for this connection'})).toBeNull();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button',{name:'Back'}));
  expect(onBack).toHaveBeenCalledOnce();
});

it('does not discover or prepare a suggested scope when a granting attempt has expired', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',failureReason:'expired',suggestedScope:scope}));
  render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
  await screen.findByRole('button',{name:'Restart authorization for this connection'});
  expect(mockApi.mt.express.discover).not.toHaveBeenCalled();
  expect(mockApi.mt.express.chooseScope).not.toHaveBeenCalled();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
});

it('refreshes an attempt that expires while the retry page is open and requires an explicit restart', async () => {
  const partial = attempt({state:'partial',preview,retryable:true,operation:{status:'partial',journal:[]}});
  mockApi.mt.express.get.mockResolvedValueOnce(partial).mockResolvedValueOnce({...partial,failureReason:'expired',retryable:false});
  mockApi.mt.express.grant.mockRejectedValue(new Error('No longer claimable'));
  render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
  await userEvent.click(await screen.findByRole('button',{name:'Reconcile and retry the same grant'}));
  await screen.findByRole('button',{name:'Restart authorization for this connection'});
  expect(screen.queryByRole('button',{name:'Reconcile and retry the same grant'})).toBeNull();
  expect(mockApi.mt.express.get.mock.calls).toEqual([['ea1'],['ea1']]);
  expect(mockApi.mt.express.grant).toHaveBeenCalledExactlyOnceWith('ea1',preview.digest);
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
});

it('shows the credential-storage sentence, not "not configured", when the server cannot store credentials', async () => {
  mockApi.mt.express.availability.mockResolvedValue({ready:false,reason:'credential-storage-unavailable'});
  ui();
  await screen.findByText('This server cannot store Azure credentials right now. Ask the application administrator to check the credential storage, then retry.');
  expect(screen.queryByText(/not configured on this server/)).toBeNull();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
});

it('blocks a new attempt before OAuth when automatic grants are disabled', async () => {
  mockApi.mt.express.availability.mockResolvedValue({ready:false,reason:'permission-grants-disabled'});
  ui();
  await screen.findByText(/Automatic Azure permissions are turned off on this server/);
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  mockApi.mt.express.availability.mockResolvedValue({ready:true,reason:'ready'});
  mockApi.mt.express.start.mockResolvedValue(attempt({authorizationUrl:'https://login.microsoftonline.com/authorize'}));
  await userEvent.click(screen.getByRole('button',{name:'Retry connection request'}));
  await screen.findByRole('link',{name:'Continue to Microsoft'});
  expect(mockApi.mt.express.start).toHaveBeenCalledTimes(1);
});

it('sends only the session-bound connection ID when enabling automation', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({authorizationUrl:'https://login.microsoftonline.com/authorize'}));
  render(<MantineProvider><ExpressConnectFlow target={{interactiveConnection:'a'.repeat(48)}} /></MantineProvider>);
  await screen.findByRole('link',{name:'Continue to Microsoft'});
  expect(mockApi.mt.express.start).toHaveBeenCalledWith({interactiveConnection:'a'.repeat(48)});
});

it('rechecks a saved scope after OAuth, prepares its preview once, and waits for explicit grant confirmation', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',suggestedScope:scope}));
  mockApi.mt.express.discover.mockResolvedValue(discovery(SUB));
  mockApi.mt.express.chooseScope.mockResolvedValue(attempt({state:'granting',scope,preview}));
  render(<StrictMode><MantineProvider><ExpressConnectFlow target={{name:'Personal'}} initialAttemptId="ea1" /></MantineProvider></StrictMode>);
  await screen.findByText('Review the Azure permissions this connection grants');
  expect(mockApi.mt.express.discover).toHaveBeenCalledExactlyOnceWith('ea1',SUB);
  expect(mockApi.mt.express.chooseScope).toHaveBeenCalledExactlyOnceWith('ea1',scope);
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  expect(screen.getByRole('button',{name:'Confirm and grant Azure access'})).toBeEnabled();
});

it.each(['subscription','resource group'])('does not restore a saved scope when the newly authorized %s is absent', async missing => {
  mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',suggestedScope:scope}));
  mockApi.mt.express.discover.mockResolvedValue({...discovery(SUB),...(missing==='subscription'?{subscriptionId:'other'}:{visibleResourceGroups:[]})});
  render(<MantineProvider><ExpressConnectFlow target={{name:'Personal'}} initialAttemptId="ea1" /></MantineProvider>);
  await screen.findByLabelText('Azure subscription', {selector:'input'});
  expect(mockApi.mt.express.chooseScope).not.toHaveBeenCalled();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('directs a known role-creation denial to an administrator without offering an enabled grant', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',suggestedScope:scope}));
  mockApi.mt.express.discover.mockResolvedValue({...discovery(SUB),signerCanAssignRoles:false,grantPermissionStatus:'admin-required'});
  mockApi.mt.express.chooseScope.mockResolvedValue(attempt({state:'granting',scope,preview}));
  render(<MantineProvider><ExpressConnectFlow target={{name:'Work'}} initialAttemptId="ea1" /></MantineProvider>);
  await screen.findByText(/Your Microsoft account cannot create and assign/);
  expect(screen.getByRole('button',{name:'Confirm and grant Azure access'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'Create a link for another Azure administrator'})).toBeEnabled();
});

it('keeps a compact prepared-preview authority refusal visible while resource selectors are collapsed', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granting', suggestedScope: scope }));
  mockApi.mt.express.discover.mockResolvedValue({ ...discovery(SUB), signerCanAssignRoles: false, grantPermissionStatus: 'admin-required' });
  mockApi.mt.express.chooseScope.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
  mockApi.mt.express.handoff.mockResolvedValue({ attempt: attempt({ state: 'awaiting-subscription-admin', scope, preview, handoffId: 'hf1' }), handoffToken: 'administrator-only' });
  render(<MantineProvider><ExpressConnectFlow compact target={{ name: 'Work' }} initialAttemptId="ea1" /></MantineProvider>);
  expect(await screen.findByText(/Your Microsoft account cannot create and assign/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Change resource scope' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByLabelText('Azure subscription', { selector: 'input' })).toBeNull();
  expect(screen.queryByLabelText('Machine access scope', { selector: 'input' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeDisabled();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  expect(mockApi.mt.express.handoff).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Create a link for another Azure administrator' }));
  expect(await screen.findByRole('button', { name: 'Copy administrator link' })).toBeVisible();
  expect(mockApi.mt.express.handoff).toHaveBeenCalledExactlyOnceWith('ea1');
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('starts a separate cloud connection and follows only the server-issued code+PKCE authorization URL', async () => {
  const authorizationUrl = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?response_type=code&state=server-state&code_challenge=challenge&code_challenge_method=S256';
  mockApi.mt.express.start.mockResolvedValue(attempt({ authorizationUrl })); ui();
  expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', authorizationUrl);
  expect(mockApi.mt.express.start).toHaveBeenCalledWith({ name: 'Test connection' });
  expect(screen.getByText(/Review the resources and permissions/)).toBeInTheDocument();
  expect(screen.queryByLabelText(/directory/i)).toBeNull();
  expect(screen.queryByRole('button', { name: /^Approved/ })).toBeNull();
  expect(mockApi.mt.express.consentReturn).not.toHaveBeenCalled();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('an existing-account start sends only its account ID and lets the server choose the saved Azure directory', async () => {
  const authorizationUrl = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/authorize?response_type=code';
  mockApi.mt.express.start.mockResolvedValue(attempt({ authorizationUrl }));
  render(<MantineProvider><ExpressConnectFlow target={{ accountId: 'existing-account' }} /></MantineProvider>);
  expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', authorizationUrl);
  expect(mockApi.mt.express.start).toHaveBeenCalledWith({ accountId: 'existing-account' });
  expect(mockApi.mt.express.start.mock.calls[0][0]).not.toHaveProperty('tenantId');
  expect(screen.queryByRole('textbox', { name: 'Azure directory domain or ID' })).toBeNull();
});

it('resumes the persisted OAuth return without creating another attempt or automatically granting anything', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granting', pendingExchange: null }));
  render(<MantineProvider><ExpressConnectFlow target={{ name: 'Azure' }} initialAttemptId="existing-attempt" /></MantineProvider>);
  await screen.findByRole('button', { name: 'Read available subscriptions' });
  expect(mockApi.mt.express.get).toHaveBeenCalledWith('existing-attempt');
  expect(mockApi.mt.express.start).not.toHaveBeenCalled(); expect(mockApi.mt.express.discover).not.toHaveBeenCalled(); expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('StrictMode creates one attempt and still renders its authorization response', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ authorizationUrl: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?response_type=code' }));
  render(<StrictMode><MantineProvider><ExpressConnectFlow target={{ accountId: 'a1' }} /></MantineProvider></StrictMode>);
  await screen.findByRole('link', { name: 'Continue to Microsoft' });
  expect(mockApi.mt.express.start).toHaveBeenCalledTimes(1);
});

it('an old directory reuse hint does not claim that new cloud authorization can be skipped', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ reusedConsent: true }));
  render(<MantineProvider><ExpressConnectFlow target={{ name: 'second' }} reusedDirectory="old-directory" /></MantineProvider>);
  await screen.findByText('Authorize Azure access');
  expect(screen.queryByText(/No approval needed this time/i)).toBeNull();
  expect(screen.getByText(/was closed or lost/)).toBeInTheDocument();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('requires discovery, an explicit subscription/scope, and confirmation of the current preview digest', async () => {
  const user = userEvent.setup();
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
  mockApi.mt.express.discover.mockResolvedValueOnce(discovery()).mockResolvedValueOnce(discovery(SUB));
  mockApi.mt.express.chooseScope.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
  mockApi.mt.express.grant.mockResolvedValue(attempt({ state: 'granted', preview, scope, pendingExchange: null }));
  ui();
  expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
  expect(mockApi.mt.express.discover).toHaveBeenCalledWith('ea1');
  await user.click(await screen.findByLabelText('Azure subscription', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'My Azure subscription' }));
  expect(mockApi.mt.express.discover).toHaveBeenLastCalledWith('ea1', SUB);
  await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'production' }));
  expect(mockApi.mt.express.chooseScope).toHaveBeenCalledWith('ea1', scope);
  await screen.findByText('Review the Azure permissions this connection grants');
  expect(screen.getByText('This covers the whole subscription My Azure subscription, including resources outside production.')).toBeInTheDocument();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Confirm and grant Azure access' }));
  expect(mockApi.mt.express.grant).toHaveBeenCalledWith('ea1', 'reviewed-digest');
  await screen.findByText('Azure connected');
});

it('a failed discovery shows the refusal and does not offer invented resources or a grant', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
  mockApi.mt.express.discover.mockRejectedValue(new Error('Azure discovery permission denied'));
  ui(); await userEvent.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
  expect(await screen.findByText('Azure discovery permission denied')).toBeInTheDocument();
  expect(screen.queryByLabelText('Machine access scope')).toBeNull(); expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it('partial writes retain their checkpoints and retry the same reviewed grant explicitly', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'partial', preview, retryable: true, operation: { status: 'partial', journal } }));
  mockApi.mt.express.grant.mockResolvedValue(attempt({ state: 'granted', preview, pendingExchange: null })); ui();
  expect(await screen.findByText('Permission setup is incomplete')).toBeInTheDocument();
  expect(screen.getByText(/1 checkpoints retained/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Read available subscriptions' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Reconcile and retry the same grant' }));
  expect(mockApi.mt.express.grant).toHaveBeenCalledWith('ea1', preview.digest);
  await screen.findByText('Azure connected');
});

it.each([true, false])('partial progress exposes stage, ownership, scope and recorded time without claiming completion (retryable=%s)', async retryable => {
  const rows = [
    { stage: 'planned', ownership: 'unknown', label: 'Planned — write not confirmed', owner: 'Ownership not confirmed' },
    { stage: 'definition-written', ownership: 'unknown', label: 'Role definition written', owner: 'Ownership not confirmed' },
    { stage: 'assignment-written', ownership: 'created', label: 'Role assignment written', owner: 'Assignment created by this attempt' },
    { stage: 'verified', ownership: 'preexisting', label: 'Role assignment verified', owner: 'Existing assignment' },
  ] as const;
  const checkpoints = rows.map((row, index) => ({ ...journal[0], key: `step-${index}`, scope: index % 2 ? `/subscriptions/${SUB}` : scope,
    stage: row.stage, ownership: row.ownership, at: `2026-09-26T00:0${index}:00.000Z` }));
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'partial', preview, retryable, operation: { status: 'partial', journal: checkpoints } }));
  render(<MantineProvider><ExpressConnectFlow compact target={{ name: 'Partial Azure' }} /></MantineProvider>);
  expect(await screen.findByText('Permission setup is incomplete')).toBeVisible();
  expect(screen.getByText('Recorded permission progress')).toBeVisible();
  if (retryable) expect(screen.getByRole('button', { name: 'Reconcile and retry the same grant' })).toBeEnabled();
  else {
    expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeDisabled();
    expect(screen.getByText(/Automatic retry is unavailable for this result/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Reconcile and retry the same grant' })).toBeNull();
  }
  await userEvent.click(screen.getByText('Recorded permission steps'));
  expect(screen.getByText('Support reference: ea1')).toBeVisible();
  expect(screen.getByText('Planned work and unknown ownership do not prove a completed Azure write.')).toBeVisible();
  rows.forEach((row, index) => {
    const checkpoint = screen.getByLabelText(`Permission checkpoint ${index + 1}`);
    expect(within(checkpoint).getByText(row.label)).toBeVisible();
    expect(within(checkpoint).getByText(row.owner)).toBeVisible();
    expect(within(checkpoint).getByText(`Scope: ${checkpoints[index].scope}`)).toBeVisible();
    expect(checkpoint.querySelector('time')).toHaveAttribute('datetime', checkpoints[index].at);
    expect(checkpoint.querySelector('time')).toHaveTextContent(new Date(checkpoints[index].at).toLocaleString());
    expect(within(checkpoint).queryByRole('button')).toBeNull();
  });
  const planned = within(screen.getByLabelText('Permission checkpoint 1'));
  expect(planned.queryByText('Role assignment verified')).toBeNull();
  expect(planned.queryByText('Role assignment written')).toBeNull();
  expect(planned.queryByText('Assignment created by this attempt')).toBeNull();
  expect(screen.queryByText('Azure connected')).toBeNull();
  expect(mockApi.mt.express.start).toHaveBeenCalledExactlyOnceWith({ name: 'Partial Azure' });
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  expect(mockApi.mt.express.abandon).not.toHaveBeenCalled();
});

it('an empty uncertain journal does not claim that Azure had no writes or that retry is available', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'recovery-required', retryable: false, operation: { status: 'unknown', journal: [] } }));
  render(<MantineProvider><ExpressConnectFlow compact target={{ name: 'Unknown result' }} initialAttemptId="ea1" /></MantineProvider>);
  expect(await screen.findByText(/Automatic retry is unavailable for this result/)).toBeVisible();
  await userEvent.click(screen.getByText('Recorded permission steps'));
  expect(screen.getByText('No steps have been recorded. This does not establish that no write occurred.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reconcile and retry the same grant' })).toBeNull();
  expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
});

it.each(['recovery-required', 'cancellation-requested'] as const)('%s never presents an uncertain/in-flight operation as connected or safely undone', async state => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state, preview, retryable: false, operation: { status: state === 'cancellation-requested' ? 'running' : 'unknown', journal } })); ui();
  expect(await screen.findByText(/Cancellation cannot undo a completed Azure write/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeDisabled();
  expect(screen.queryByText('Azure connected')).toBeNull();
});

it('cancelling asks the server to stop and preserves any recorded partial changes', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'partial', preview, retryable: true, operation: { status: 'partial', journal } }));
  mockApi.mt.express.abandon.mockResolvedValue(attempt({ state: 'cancellation-requested', preview, operation: { status: 'running', journal } })); ui();
  await userEvent.click(await screen.findByRole('button', { name: 'Stop this connection attempt' }));
  expect(mockApi.mt.express.abandon).toHaveBeenCalledWith('ea1', 'user-abandoned');
  await screen.findByText('Cancellation requested'); expect(screen.getByText(/1 checkpoints retained/)).toBeInTheDocument();
});

it('creates an attempt-scoped one-time administrator link without starting app login', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
  mockApi.mt.express.handoff.mockResolvedValue({ attempt: attempt({ state: 'awaiting-subscription-admin', handoffId: 'hf1' }), handoffToken: 'one-time-secret' }); ui();
  await userEvent.click(await screen.findByRole('button', { name: 'Create a link for another Azure administrator' }));
  expect(mockApi.mt.express.handoff).toHaveBeenCalledWith('ea1');
  expect(await screen.findByRole('button', { name: 'Copy administrator link' })).toBeInTheDocument();
  expect(screen.getByText(/access only to this connection attempt/)).toBeInTheDocument();
  expect(mockApi.mt.express.resume).not.toHaveBeenCalled();
});

it('a waiting-state reload offers a replacement administrator link instead of a dead end', async () => {
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'awaiting-subscription-admin', handoffId: 'old-handoff' }));
  mockApi.mt.express.handoff.mockResolvedValue({ attempt: attempt({ state: 'awaiting-subscription-admin', handoffId: 'replacement' }), handoffToken: 'replacement-secret' });
  render(<MantineProvider><ExpressConnectFlow target={{ name: 'Azure' }} initialAttemptId="ea1" /></MantineProvider>);
  await userEvent.click(await screen.findByRole('button', { name: 'Create a link for another Azure administrator' }));
  expect(mockApi.mt.express.handoff).toHaveBeenCalledWith('ea1');
  expect(await screen.findByRole('button', { name: 'Copy administrator link' })).toBeInTheDocument();
});

it.each([
  ['consent-declined', /approval was declined/i], ['provider-unavailable', /could not be reached/i],
  ['no-role-assignment-right', /role-assignment permission/i], ['role-definition-rejected', /role definition/i],
  ['assignment-refused', /assignment/i], ['expired', /This connection attempt expired\. Start a new attempt\./i],
  ['name-taken', /An account with this name was created meanwhile — pick another name and start again\./],
] as const)('failure %s renders a specific next-step explanation', async (failureReason, message) => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'failed', failureReason, pendingExchange: null })); ui();
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
});

it('success states when Azure was last checked, and never presents the grant as permanent', async () => {
  mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granted', pendingExchange: null, evidence: { v: 1, roleDefinitionId: 'r1', assignmentId: 'as1', scope, verifiedAt: '2026-09-26T10:00:00.000Z' } }));
  const onDone = vi.fn(); render(<MantineProvider><ExpressConnectFlow target={{ accountId: 'a1' }} onDone={onDone} /></MantineProvider>);
  expect(await screen.findByText(/Last confirmed against Azure/)).toHaveTextContent(scope);
  expect(screen.getByText(/revoke or change the roles/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Done' })); expect(onDone).toHaveBeenCalledOnce();
});

it('a failed start gives the server message and no authorization shortcut', async () => {
  mockApi.mt.express.start.mockRejectedValue(new Error('Azure connection is not configured')); ui();
  expect(await screen.findByText('Azure connection is not configured')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
});

it('interactive VM controls require enrollment and distinguish acceptance from completion', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  const connection = { id: 'c1', name: 'My Azure connection', scope: { subscriptionId: 's1' }, tenantId: 't1', expiresAt: '2026-09-10T18:00:00Z', tenants: [], subscriptions: [{ id: 's1', name: 'My subscription' }] };
  const vm = { id: '/vm1', name: 'My spot', resourceGroup: 'rg', location: 'west', priority: 'spot' as const, enrolled: false, manageable: true };
  interactive.status.mockResolvedValue({ enabled: true, connections: [connection] });
  interactive.groups.mockResolvedValue([]);
  interactive.vms.mockResolvedValueOnce([vm]).mockResolvedValueOnce([{ ...vm, enrolled: true }]);
  interactive.enroll.mockResolvedValue(undefined);
  interactive.power.mockResolvedValue({ action: 'start', status: 'submitted', auditRecorded: false });
  const user = userEvent.setup();
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  await screen.findByText('My spot');
  expect(screen.queryByRole('button', { name: 'Start VM' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Enable manual control for this session' }));
  await user.click(await screen.findByRole('button', { name: 'Start VM' }));
  expect(interactive.enroll).toHaveBeenCalledWith('c1', '/vm1');
  expect(interactive.power).toHaveBeenCalledWith('c1', '/vm1', 'start');
  expect(await screen.findByRole('status')).toHaveTextContent('completion is pending');
  expect(screen.getByRole('status')).toHaveTextContent('final audit record could not be saved');
});

it('interactive Azure refusal remains visible and does not offer successful enrollment', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [{ id: 'c1', name: 'My Azure connection', scope: { subscriptionId: 's1' }, tenantId: 't1', expiresAt: '2026-09-10T18:00:00Z', tenants: [], subscriptions: [{ id: 's1', name: 'Denied subscription' }] }] });
  interactive.groups.mockResolvedValue([]);
  interactive.vms.mockRejectedValue(new Error('Your Microsoft account does not have permission'));
  const user = userEvent.setup();
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('does not have permission');
  expect(screen.queryByRole('button', { name: 'Start VM' })).not.toBeInTheDocument();
});

/**
 * WHAT THE CONNECTION HAS PROVEN — the readiness card (finding
 * `interactive-connection-has-no-permission-readiness`, 2026-09-25). Before it, this flow had no permission
 * surface at all: a missing right showed up as an opaque Azure error mid-operation.
 */
const conn = (over = {}) => ({ id: 'c1', name: 'My Azure connection', scope: { subscriptionId: 's1' }, tenantId: 't1', expiresAt: '2026-09-10T18:00:00Z', tenants: [],
  subscriptions: [{ id: 's1', name: 'My subscription' }, { id: 's2', name: 'Other subscription' }], ...over });

const pickSubscription = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  const edit = screen.queryByRole('button', { name: 'Edit connection' });
  if (edit) await user.click(edit);
  await user.click(await screen.findByLabelText('Subscription', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name }));
};

it('readiness starts as NOT CHECKED, and never claims a write before one is attempted', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] });
  interactive.groups.mockResolvedValue([]);
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  const card = await screen.findByLabelText('What this connection has proven');
  expect(within(card).getByLabelText(/See your machines: unknown/)).toBeTruthy();
  expect(within(card).getByLabelText(/Start or stop a machine: unknown/)).toBeTruthy();
});

it('an EMPTY successful list still proves listing — and does not upgrade the write row', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] });
  interactive.groups.mockResolvedValue([]);
  interactive.vms.mockResolvedValue([]);                      // zero machines, and access is fine
  const user = userEvent.setup();
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  const card = await screen.findByLabelText('What this connection has proven');
  expect(await within(card).findByLabelText(/See your machines: ok/)).toBeTruthy();
  expect(within(card).getByText(/empty list proves this too/)).toBeTruthy();
  expect(within(card).getByLabelText(/Start or stop a machine: unknown/)).toBeTruthy();
});

it('a 403 reads as REFUSED and names the role; any other failure does NOT prescribe one', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] });
  interactive.groups.mockResolvedValue([]);
  interactive.vms.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
  const user = userEvent.setup();
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  const card = await screen.findByLabelText('What this connection has proven');
  expect(await within(card).findByLabelText(/See your machines: denied/)).toBeTruthy();
  expect(within(card).getByText(/needs at least Reader/)).toBeTruthy();

  interactive.vms.mockRejectedValueOnce(Object.assign(new Error('gateway timeout'), { status: 504 }));
  await user.click(screen.getByRole('button', { name: 'List / refresh VMs' }));
  expect(await within(card).findByLabelText(/See your machines: failed/)).toBeTruthy();
  expect(within(card).getByText(/not the same as being refused/)).toBeTruthy();
  expect(within(card).queryByText(/needs at least Reader/)).toBeNull();     // a timeout never prescribes a grant
});

it('evidence RESETS when the scope changes — one subscription proves nothing about another', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] });
  interactive.groups.mockResolvedValue([]);
  interactive.vms.mockResolvedValue([]);
  const user = userEvent.setup();
  render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  const card = await screen.findByLabelText('What this connection has proven');
  expect(await within(card).findByLabelText(/See your machines: ok/)).toBeTruthy();

  await pickSubscription(user, 'Other subscription');
  expect(screen.queryByLabelText('What this connection has proven')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Cancel editing' }));
  expect(await screen.findByLabelText('See your machines: unknown')).toBeInTheDocument();
});

/**
 * DISTINCT CALLBACK OUTCOMES (finding `interactive-first-discovery-failure-strands-the-customer`, 2026-09-25).
 * One sentence for every failure made a permission problem look like a dropped network.
 */
describe('the Microsoft return says WHAT went wrong', () => {
  const withOutcome = async (value: string) => {
    window.history.replaceState({}, '', `/accounts?azure_connection=${value}`);
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [] });
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    return screen.findByRole('alert');
  };

  it('refused → names the directory as the thing to change', async () => {
    expect(await withOutcome('refused')).toHaveTextContent(/refused the connection/);
  });

  it('expired → tells them to complete it in one go', async () => {
    expect(await withOutcome('expired')).toHaveTextContent(/expired or was cancelled/);
  });

  it('browser → names the browser session, which no generic message could', async () => {
    expect(await withOutcome('browser')).toHaveTextContent(/different browser session/);
  });

  it('an UNRECOGNISED value falls back to the generic wording and is never echoed', async () => {
    const alert = await withOutcome('%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    expect(alert).toHaveTextContent(/did not finish/);
    expect(alert.textContent).not.toMatch(/script/i);
  });

  it('connected shows NO error at all', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=connected');
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [] });
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    await screen.findByText('My Azure VMs — Microsoft connection');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/** ROUND-10 REVIEW — the three panel-side defects the reviewer reproduced in my first implementation. */
describe('round-10 corrections', () => {
  const conn2 = (over = {}) => ({ id: 'c1', name: 'My Azure connection', scope: { subscriptionId: 's1' }, tenantId: 't1', expiresAt: '2026-09-10T18:00:00Z', tenants: [],
    subscriptions: [{ id: 's1', name: 'My subscription' }], ...over });

  it('an EXPIRED authorization reads as reconnect, never as a missing role', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    window.history.replaceState({}, '', '/accounts');
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn2()] });
    interactive.groups.mockResolvedValue([]);
    interactive.vms.mockRejectedValueOnce(Object.assign(new Error('expired'), { status: 403, code: 'azure-reauth-required' }));
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
    const card = await screen.findByLabelText('What this connection has proven');
    expect(await within(card).findByLabelText(/See your machines: reconnect/)).toBeTruthy();
    expect(within(card).queryByText(/needs at least Reader/)).toBeNull();
  });

  it('an INHERITED key in the outcome parameter cannot reach React', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=__proto__');
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [] });
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    expect(await screen.findByRole('alert')).toHaveTextContent(/did not finish/);
  });

  it('a FAILED subscription read is told apart from an empty directory', async () => {
    window.history.replaceState({}, '', '/accounts');
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [
      { id: 'c1', tenantId: 't1', expiresAt: '2026-09-10T18:00:00Z', tenants: [{ id: 't2', name: 'Other directory' }],
        subscriptions: [], discovery: { subscriptions: 'failed' as const, tenants: 'ok' as const } },
    ] });
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    expect(await screen.findByText(/failed request, not an empty account/)).toBeTruthy();
    expect(screen.queryByText(/No subscriptions are visible/)).toBeNull();
    // …and the escape route the whole fix exists for is present
    expect(screen.getByRole('button', { name: 'Use another Azure directory' })).toBeTruthy();
  });
});

it('a failed start keeps its pre-POST key across retries and remount; explicit new connection changes it', async () => {
  sessionStorage.clear();
  const interactive = api.azureInteractive as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const context = 'a'.repeat(64);
  interactive.status.mockResolvedValue({ enabled: true, connections: [], metricContext: context });
  interactive.start.mockRejectedValue(new Error('response lost'));
  const user = userEvent.setup();
  const view = render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'Connect Microsoft' }));
  await screen.findByText('response lost');
  const key = interactive.start.mock.calls[0][2];
  expect(key).toMatch(/^[0-9a-f]{48}$/);
  expect(sessionStorage.getItem(`azure-interactive-attempt:${context}`)).toBe(key);
  await user.click(screen.getByRole('button', { name: 'Retry Microsoft connection' }));
  expect(interactive.start.mock.calls[1][2]).toBe(key);
  view.unmount(); render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'Retry Microsoft connection' }));
  expect(interactive.start.mock.calls[2][2]).toBe(key);
  await user.click(screen.getByRole('button', { name: 'Start a new Microsoft connection' }));
  expect(interactive.start.mock.calls[3][2]).not.toBe(key);
  sessionStorage.clear();
});
it('switching an older directory carries its server-returned logical attempt into the next Retry', async () => {
  sessionStorage.clear();
  const interactive = api.azureInteractive as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const context = 'c'.repeat(64), older = 'a'.repeat(48), newer = 'b'.repeat(48);
  sessionStorage.setItem(`azure-interactive-attempt:${context}`, newer);
  interactive.status.mockResolvedValue({ enabled: true, metricContext: context, connections: [{
    id: 'c1', metricAttemptId: older, tenantId: 'tenant1', expiresAt: '2099-01-01T00:00:00Z', subscriptions: [],
    tenants: [{ id: 'tenant1', name: 'First directory' }, { id: 'tenant2', name: 'Other directory' }],
  }] });
  interactive.start.mockResolvedValueOnce({ authorizeUrl: '#continued', metricAttemptId: older }).mockRejectedValue(new Error('retry paused'));
  const user = userEvent.setup(); const view = render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'Use another Azure directory' }));
  expect(screen.queryByLabelText('Another Azure directory')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Continue to this directory' }));
  expect(interactive.start).toHaveBeenCalledWith('c1', 'tenant2', older);
  expect(sessionStorage.getItem(`azure-interactive-attempt:${context}`)).toBe(older);
  window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
  view.unmount(); render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
  await user.type(await screen.findByRole('textbox', { name: /Azure directory domain or ID/ }), 'contoso.onmicrosoft.com');
  await user.click(screen.getByRole('button', { name: 'Retry Microsoft connection' }));
  expect(interactive.start).toHaveBeenLastCalledWith(undefined, 'contoso.onmicrosoft.com', older);
  sessionStorage.clear();
});

describe('Azure connection automatically asks Microsoft to choose the account', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [] });
    vi.mocked(api.azureInteractive).start.mockRejectedValue(new Error('authorization paused for test'));
  });

  it('preselects one valid deduplicated directory without asking for a technical identifier or authorizing automatically', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const tenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel accounts={[
      { cloud: 'azure', name: 'Existing production', azureTenantId: tenant.toUpperCase() },
      { cloud: 'azure', name: 'Same directory', azureTenantId: tenant },
      { cloud: 'aws', name: 'Not Azure', azureTenantId: SUB },
      { cloud: 'azure', name: 'Malformed', azureTenantId: 'bad' },
      { cloud: 'azure', name: 'Consumer', azureTenantId: '9188040d-6c67-4c5b-b112-36a304b66dad' },
    ]} /></MantineProvider>);
    await screen.findByText('Existing production / Same directory');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(tenant)).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue with Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, tenant, expect.any(String));
    expect(api.azureInteractive.groups).not.toHaveBeenCalled();
    expect(api.azureInteractive.vms).not.toHaveBeenCalled();
  });

  it('manual advanced recovery overrides a known hint and the Portal help stays available', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel accounts={[{ cloud: 'azure', name: 'Saved account', azureTenantId: SUB }]} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Use a different directory (advanced)' }));
    await user.type(screen.getByRole('textbox', { name: /Azure directory domain or ID/ }), 'different.onmicrosoft.com');
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, 'different.onmicrosoft.com', expect.any(String));
    expect(screen.getByRole('link', { name: 'Open Azure Portal to find your directory' })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('requires a choice between multiple known directories without requiring manual input', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const user = userEvent.setup();
    const view = render(<MantineProvider><AzureInteractiveConnectPanel accounts={[
      { cloud: 'azure', name: 'Saved account', azureTenantId: SUB },
      { cloud: 'azure', name: 'Other account', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    ]} /></MantineProvider>);
    const picker = await screen.findByRole('textbox', { name: 'Azure directory' });
    expect(screen.getByRole('button', { name: 'Continue with Microsoft' })).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    await user.click(picker); await user.click(screen.getByRole('option', { name: 'Saved account' }));
    view.rerender(<MantineProvider><AzureInteractiveConnectPanel accounts={[]} /></MantineProvider>);
    expect(screen.getByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue(SUB);
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, SUB, expect.any(String));
  });

  it.each([1, 2])('keeps an explicitly chosen directory visible when refresh leaves %s other suggestions', async count => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const account = { cloud: 'azure' as const, name: 'My chosen directory', azureTenantId: SUB };
    const remaining = [
      { cloud: 'azure' as const, name: 'Other one', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      { cloud: 'azure' as const, name: 'Other two', azureTenantId: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee' },
    ].slice(0, count);
    const user = userEvent.setup();
    const view = render(<MantineProvider><AzureInteractiveConnectPanel accounts={[account, ...remaining]} /></MantineProvider>);
    await pickInteractive(user, 'Azure directory', 'My chosen directory');
    view.rerender(<MantineProvider><AzureInteractiveConnectPanel accounts={remaining} /></MantineProvider>);
    expect(screen.getByLabelText('Azure directory', { selector: 'input' })).toHaveValue('My chosen directory (previously selected)');
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue with Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, SUB, expect.any(String));
  });

  it.each([false, true])('keeps a manually edited destination visible when known suggestions arrive (previous choice: %s)', async previousChoice => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const accounts = [
      { cloud: 'azure' as const, name: 'First', azureTenantId: SUB },
      { cloud: 'azure' as const, name: 'Other', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    ];
    const user = userEvent.setup();
    const view = render(<MantineProvider><AzureInteractiveConnectPanel accounts={previousChoice ? accounts : []} /></MantineProvider>);
    if (previousChoice) {
      await pickInteractive(user, 'Azure directory', 'First');
      view.rerender(<MantineProvider><AzureInteractiveConnectPanel accounts={[]} /></MantineProvider>);
    }
    const manual = await screen.findByRole('textbox', { name: /Azure directory domain or ID/ });
    await user.clear(manual); await user.type(manual, 'explicit.onmicrosoft.com');
    view.rerender(<MantineProvider><AzureInteractiveConnectPanel accounts={[accounts[1]]} /></MantineProvider>);
    expect(screen.getByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue('explicit.onmicrosoft.com');
    expect(screen.queryByText('Other')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, 'explicit.onmicrosoft.com', expect.any(String));
  });

  it('starts immediately without asking for an account type or Azure directory', async () => {
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    const connect = await screen.findByRole('button', { name: 'Connect Microsoft' });
    expect(connect).toBeEnabled();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Azure directory domain or ID' })).toBeNull();
    await user.click(connect);
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.stringMatching(/^[0-9a-f]{48}$/));
  });

  it.each([' Contoso.onmicrosoft.com ', '11111111-2222-3333-4444-555555555555'])('keeps an explicit guest directory %s on retry', async directory => {
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    await user.click(await screen.findByText('Choose an Azure directory (optional)'));
    await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), directory);
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenLastCalledWith(undefined, directory.trim().toLowerCase(), expect.stringMatching(/^[0-9a-f]{48}$/));
    const key = vi.mocked(api.azureInteractive.start).mock.calls[0][2];
    await user.click(screen.getByRole('button', { name: 'Retry Microsoft connection' }));
    expect(api.azureInteractive.start).toHaveBeenLastCalledWith(undefined, directory.trim().toLowerCase(), key);
  });

  it.each(['person@contoso.com', 'https://contoso.onmicrosoft.com', 'common', 'organizations', 'consumers', 'bad..example', '9188040d-6c67-4c5b-b112-36a304b66dad'])('never infers a directory from invalid input %s', async directory => {
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    await user.click(await screen.findByText('Choose an Azure directory (optional)'));
    await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), directory);
    const connect = screen.getByRole('button', { name: 'Connect Microsoft' });
    expect(connect).toBeDisabled(); await user.click(connect);
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });

  it('keeps the reason for a disabled connection visible when invalid optional input is collapsed', async () => {
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    const toggle = await screen.findByRole('button', { name: 'Choose an Azure directory (optional)' });
    await user.click(toggle);
    await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), 'common');
    await user.click(toggle);
    expect(screen.queryByRole('textbox', { name: 'Azure directory domain or ID' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Open the directory field to correct or clear it.');
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
    await user.click(toggle);
    await user.clear(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }));
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });

  it('asks for a valid directory only after Microsoft could not determine it and never reports Azure connected', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required&keep=value');
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Azure access has not been connected yet/);
    expect(screen.queryByRole('radio')).toBeNull();
    const connect = screen.getByRole('button', { name: 'Connect Microsoft' });
    expect(connect).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: /Azure directory domain or ID/ }), 'person@example.com');
    expect(connect).toBeDisabled();
    await user.clear(screen.getByRole('textbox', { name: /Azure directory domain or ID/ }));
    await user.type(screen.getByRole('textbox', { name: /Azure directory domain or ID/ }), ' Contoso.onmicrosoft.com ');
    await user.click(connect);
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, 'contoso.onmicrosoft.com', expect.any(String));
    expect(window.location.search).toBe('?keep=value');
  });

  it('requires an explicit different-account choice before clearing the directory fallback', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Use a different Microsoft account' }));
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    expect(screen.getByText(/Returning with the same account will still require/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Continue with another Microsoft account' }));
    await screen.findByText('authorization paused for test');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.any(String));
    expect(screen.getByRole('button', { name: 'Retry Microsoft connection' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    expect(screen.queryByText(/Azure access has not been connected yet/)).toBeNull();
    expect(window.location.search).toBe('');
  });
});

it('retries a failed initial request instead of reusing its rejected initialization promise', async () => {
  const user = userEvent.setup();
  mockApi.mt.express.start.mockRejectedValueOnce(new Error('Temporary connection failure')).mockResolvedValueOnce(attempt({ authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize' }));
  ui();
  await user.click(await screen.findByRole('button', { name: 'Retry connection request' }));
  expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  expect(mockApi.mt.express.start).toHaveBeenCalledTimes(2);
});

it('recovers a resumed directory-required attempt with a new attempt and retries an HTTP failure', async () => {
  const user = userEvent.setup();
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'azure-directory-required', pendingExchange: null }));
  mockApi.mt.express.start.mockRejectedValueOnce(new Error('Temporary recovery failure')).mockResolvedValueOnce(attempt({ attemptId: 'next-attempt', authorizationUrl: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize' }));
  render(<MantineProvider><ExpressConnectFlow initialAttemptId="old-attempt" target={{ name: 'Original name' }}/></MantineProvider>);
  const continueButton = await screen.findByRole('button', { name: 'Continue with this Azure directory' });
  expect(continueButton).toBeDisabled();
  const directory = screen.getByRole('textbox', { name: /Azure directory domain or ID/ });
  await user.type(directory, 'user@example.com'); expect(continueButton).toBeDisabled();
  await user.clear(directory); await user.type(directory, ' Contoso.onmicrosoft.com ');
  await user.click(continueButton);
  await screen.findByText('Temporary recovery failure');
  expect(mockApi.mt.express.start).toHaveBeenLastCalledWith({ name: 'Original name', tenantId: 'contoso.onmicrosoft.com' });
  await user.click(continueButton);
  expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize');
  expect(mockApi.mt.express.get).toHaveBeenCalledTimes(1);
  expect(mockApi.mt.express.start).toHaveBeenCalledTimes(2);
});

it('lets an Express directory-required return try another account without supplying a directory', async () => {
  const user = userEvent.setup();
  mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'failed', failureReason: 'azure-directory-required', pendingExchange: null }));
  mockApi.mt.express.start.mockResolvedValueOnce(attempt({ attemptId: 'next-attempt', authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize' }));
  render(<MantineProvider><ExpressConnectFlow initialAttemptId="old-attempt" target={{ name: 'Original name', tenantId: 'stale.onmicrosoft.com' }}/></MantineProvider>);
  await user.click(await screen.findByRole('button', { name: 'Try another Microsoft account' }));
  await screen.findByRole('link', { name: 'Continue to Microsoft' });
  expect(mockApi.mt.express.start).toHaveBeenCalledWith({ name: 'Original name', tenantId: undefined });
  expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
});

const pending = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const interactiveUi = () => render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);

describe('session connection to automation transition', () => {
  it('prevents repeating automation for an existing scope, including a renamed source, without claiming it is healthy', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    const source = conn({name:'Another display name',expiresAt:'2099-01-01T00:00:00Z'});
    interactive.status.mockResolvedValue({enabled:true,connections:[source]}); interactive.groups.mockResolvedValue([]);
    const onEnable = vi.fn(); const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel accounts={[{cloud:'azure',name:'Original durable account',source:'express-app',azureTenantId:'T1',subscriptionId:'S1'}]} onEnableAutomation={onEnable} /></MantineProvider>);
    await screen.findByText(/An automation account already exists for these resources/);
    expect(screen.getByRole('button',{name:'Enable automation'})).toBeDisabled();
    await openResources(user); await review(user);
    expect(screen.getByRole('button',{name:'Continue to permissions'})).toBeDisabled();
    expect(onEnable).not.toHaveBeenCalled(); expect(interactive.configure).not.toHaveBeenCalled();
  });

  it.each(['sp-secret','different scope','different tenant'])('keeps a distinct automation connection available when the existing account is %s', async variant => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({enabled:true,connections:[conn({expiresAt:'2099-01-01T00:00:00Z'})]});
    interactive.groups.mockResolvedValue([]);
    const onEnable = vi.fn();
    render(<MantineProvider><AzureInteractiveConnectPanel accounts={[{cloud:'azure',name:'Existing',source:variant==='sp-secret'?'sp-secret':'express-app',azureTenantId:variant==='different tenant'?'t2':'t1',subscriptionId:'s1',scopeRg:variant==='different scope'?'limited':null}]} onEnableAutomation={onEnable} /></MantineProvider>);
    expect(await screen.findByRole('button',{name:'Enable automation'})).toBeEnabled();
  });

  it.each(['failed save', 'wrong connection', 'unmounted', 'renewal required'])('does not open automation after %s', async outcome => {
    const interactive = vi.mocked(api.azureInteractive);
    const original = conn({expiresAt:'2099-01-01T00:00:00Z'});
    const save = pending<Awaited<ReturnType<typeof api.azureInteractive.configure>>>();
    interactive.status.mockResolvedValue({enabled:true,connections:[original]});
    interactive.groups.mockResolvedValue([]);
    interactive.configure.mockReturnValue(save.promise);
    const onEnable = vi.fn();
    const user = userEvent.setup();
    const view = render(<MantineProvider><AzureInteractiveConnectPanel onEnableAutomation={onEnable} /></MantineProvider>);
    await openResources(user); await review(user);
    await user.click(screen.getByRole('button',{name:'Continue to permissions'}));
    expect(interactive.configure).toHaveBeenCalledOnce();
    if(outcome === 'unmounted') view.unmount();
    await act(async () => {
      if(outcome === 'failed save') save.reject(new Error('Save failed'));
      else save.resolve({...original,...(outcome==='wrong connection'?{id:'another'}:outcome==='renewal required'?{authorizationStatus:'reauth-required' as const,expiresAt:new Date(0).toISOString()}: {})});
    });
    expect(onEnable).not.toHaveBeenCalled();
    if(outcome === 'renewal required') await screen.findByText(/Reconnect or renew Microsoft access before continuing/);
    else if(outcome !== 'unmounted') expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('keeps Save connection as an explicit session-only choice', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    const original = conn({expiresAt:'2099-01-01T00:00:00Z'});
    interactive.status.mockResolvedValue({enabled:true,connections:[original]});
    interactive.groups.mockResolvedValue([]);
    interactive.configure.mockResolvedValue({...original,name:'Session only'});
    const onEnable = vi.fn(); const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel onEnableAutomation={onEnable} /></MantineProvider>);
    await openResources(user); const field=await review(user); await user.clear(field); await user.type(field,'Session only');
    await user.click(screen.getByRole('button',{name:'Save connection'}));
    await screen.findByRole('button',{name:'Edit connection'});
    expect(onEnable).not.toHaveBeenCalled();
    expect(screen.getByRole('button',{name:'Enable automation'})).toBeEnabled();
  });
});

const openResources = async (user: ReturnType<typeof userEvent.setup>) => {
  await screen.findByText('My Azure VMs — Microsoft connection');
  const edit = screen.queryByRole('button', { name: 'Edit connection' });
  if (edit) await user.click(edit);
  await screen.findByText('Choose your Azure resources');
};
const review = async (user: ReturnType<typeof userEvent.setup>) => {
  const next = await screen.findByRole('button', { name: 'Continue to review' });
  await waitFor(() => expect(next).toBeEnabled());
  await user.click(next);
  return screen.findByLabelText('Azure connection name');
};
const pickInteractive = async (user: ReturnType<typeof userEvent.setup>, label: string, option: string | RegExp) => {
  if (label === 'Azure connection') {
    const overview = screen.queryByRole('button', { name: 'View my connections' });
    if (overview) await user.click(overview);
  }
  const input = await screen.findByLabelText(label, { selector: 'input' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.click(input);
  await user.click(await screen.findByRole('option', { name: option }));
};

describe('Azure connection wizard', () => {
  it('suggests the same descriptive name in the guided wizard, following the resource group until edited (ACCOUNTS-CLARITY)', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    const fresh = conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: 'My subscription' }] });
    interactive.status.mockResolvedValue({ enabled: true, connections: [fresh] });
    interactive.groups.mockResolvedValue([{ name: 'production' }, { name: 'staging' }]);
    const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel wizard /></MantineProvider>);
    await pickInteractive(user, 'Resource group', 'production');
    const field = await screen.findByLabelText('Azure connection name');
    await waitFor(() => expect(field).toHaveValue('My subscription · production'));
    await pickInteractive(user, 'Resource group', 'staging');
    await waitFor(() => expect(field).toHaveValue('My subscription · staging'));
    await pickInteractive(user, 'Resource group', /All visible resource groups/);
    await waitFor(() => expect(field).toHaveValue('My subscription · all resource groups'));
    await user.clear(field); await user.type(field, 'Kept name');
    await pickInteractive(user, 'Resource group', 'production');
    expect(field).toHaveValue('Kept name');
  });

  it('defaults only sole real resources, suggests a safe name, reviews before save and restores a saved overview', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    const fresh = conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: 'My subscription' }] });
    const saved = conn({ name: 'Work production', scope: { subscriptionId: 's1', resourceGroup: 'production' } });
    interactive.status.mockResolvedValue({ enabled: true, connections: [fresh] });
    interactive.groups.mockResolvedValue([{ name: 'production' }]);
    interactive.configure.mockResolvedValue(saved); interactive.vms.mockResolvedValue([]);
    const user = userEvent.setup(); const view = interactiveUi();
    await openResources(user);
    expect(screen.getByLabelText('Subscription', { selector: 'input' })).toHaveValue('My subscription');
    await waitFor(() => expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('production'));
    expect(screen.queryByLabelText('Azure connection name')).toBeNull();
    expect(screen.queryByLabelText('Azure connection')).toBeNull();
    expect(screen.queryByRole('button', { name: 'List / refresh VMs' })).toBeNull();
    const input = await review(user);
    // ACCOUNTS-CLARITY: the suggestion names what the connection covers, not just the subscription.
    expect(input).toHaveValue('My subscription · production');
    expect(interactive.configure).not.toHaveBeenCalled();
    await user.clear(input); await user.type(input, ' Work production ');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await screen.findByText('Connection name and Azure resource scope saved for this application session.');
    expect(interactive.configure).toHaveBeenCalledWith({ connection: 'c1', name: 'Work production', subscriptionId: 's1', resourceGroup: 'production' });
    expect(screen.queryByLabelText('Azure connection name')).toBeNull();
    expect(screen.queryByLabelText('Subscription')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'List / refresh VMs' }));
    expect(interactive.vms).toHaveBeenCalledWith('c1', 's1', 'production');
    interactive.status.mockResolvedValue({ enabled: true, connections: [saved] });
    const nextGroups = pending<Array<{ name: string }>>(); interactive.groups.mockReturnValueOnce(nextGroups.promise);
    view.unmount(); interactiveUi();
    expect(await screen.findByText('Work production')).toBeInTheDocument();
    expect(screen.getByText('Resource group: production')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    await act(async () => nextGroups.resolve([{ name: 'production' }]));
    await openResources(user);
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('production');
  });

  it('requires choices for multiple resources, retains draft on Back, and never implicitly selects all groups', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined })] });
    interactive.groups.mockResolvedValue([{ name: 'one' }, { name: 'two' }]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    expect(screen.getByRole('button', { name: 'Continue to review' })).toBeDisabled();
    await pickSubscription(user, 'My subscription');
    await waitFor(() => expect(screen.getByLabelText('Resource group', { selector: 'input' })).toBeEnabled());
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Continue to review' })).toBeDisabled();
    await pickInteractive(user, 'Resource group', 'two');
    const input = await review(user); await user.clear(input); await user.type(input, 'Draft name');
    await user.click(screen.getByRole('button', { name: 'Back to resources' }));
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('two');
    expect(await review(user)).toHaveValue('Draft name');
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('keeps following the resource group when the name was only focused, not edited (ACCOUNTS-CLARITY review round 3)', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: 'My subscription' }] })] });
    interactive.groups.mockResolvedValue([{ name: 'production' }, { name: 'staging' }]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await pickInteractive(user, 'Resource group', 'production');
    let field = await review(user);
    expect(field).toHaveValue('My subscription · production');
    await user.click(field); await user.tab(); // touched for validation, but not edited
    await user.click(screen.getByRole('button', { name: 'Back to resources' }));
    await pickInteractive(user, 'Resource group', 'staging');
    field = await review(user);
    expect(field).toHaveValue('My subscription · staging');
    await user.type(field, ' (mine)'); // an actual edit is kept from now on
    await user.click(screen.getByRole('button', { name: 'Back to resources' }));
    await pickInteractive(user, 'Resource group', 'production');
    expect(await review(user)).toHaveValue('My subscription · staging (mine)');
  });

  it('sanitizes and limits the suggested name without changing the Azure resource identity', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: '\u0085' + 'x'.repeat(100) }] })] });
    interactive.groups.mockResolvedValue([{ name: 'one' }]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    // The control character is removed and the 80-unit limit holds, but the resource group survives the cut
    // (ACCOUNTS-CLARITY review R1-F2): it used to be dropped, which is what made long names collide.
    const field = await review(user);
    expect(field).toHaveValue('x'.repeat(72) + '… · one');
    expect((field as HTMLInputElement).value.length).toBeLessThanOrEqual(80);
    expect(interactive.groups).toHaveBeenCalledWith('c1', 's1');
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('keeps two accounts in the same tenant distinct and restores their saved scopes', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [
      conn({ id: 'identity-personal', name: 'Personal projects', scope: { subscriptionId: 's1', resourceGroup: 'dev' } }),
      conn({ id: 'identity-work', name: 'Work production', scope: { subscriptionId: 's2', resourceGroup: 'prod' } }),
    ] });
    interactive.groups.mockImplementation(async (_id, sub) => [{ name: sub === 's1' ? 'dev' : 'prod' }]);
    const user = userEvent.setup(); interactiveUi(); await screen.findByText('Personal projects');
    await pickInteractive(user, 'Azure connection', /Work production · ity-work/);
    expect(screen.getByText('Resource group: prod')).toBeInTheDocument();
    await openResources(user); expect(await review(user)).toHaveValue('Work production');
    await user.click(screen.getByRole('button', { name: 'Cancel editing' }));
    await pickInteractive(user, 'Azure connection', /Personal projects · personal/);
    expect(screen.getByText('Resource group: dev')).toBeInTheDocument();
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('offers distinct fallback labels for unfinished connections without cluttering their setup wizard', async () => {
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [
      conn({ id: 'connection-11111111', name: undefined, scope: undefined }),
      conn({ id: 'connection-22222222', name: undefined, scope: undefined }),
    ] });
    const user = userEvent.setup(); interactiveUi();
    await user.click(await screen.findByRole('button', { name: 'View my connections' }));
    await user.click(screen.getByLabelText('Azure connection', { selector: 'input' }));
    expect(screen.getByRole('option', { name: 't1 · 11111111 (setup needed)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 't1 · 22222222 (setup needed)' })).toBeInTheDocument();
  });

  it('selects the owned callback connection, consumes the hint and restores a later selection on reload', async () => {
    const context = 'd'.repeat(64);
    const connections = [conn({ id: 'newest-connection', name: 'Newest' }), conn({ id: 'callback-connection', name: 'Callback' })];
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections, metricContext: context });
    vi.mocked(api.azureInteractive).groups.mockResolvedValue([]);
    window.history.replaceState({}, '', '/accounts?azure_connection=connected&azure_connection_id=callback-connection&keep=1');
    const user = userEvent.setup(); const view = interactiveUi();
    expect(await screen.findByText('Callback')).toBeInTheDocument(); expect(window.location.search).toBe('?keep=1');
    await pickInteractive(user, 'Azure connection', /Newest/);
    expect(sessionStorage.getItem(`azure-interactive-selection:${context}`)).toBe('newest-connection');
    view.unmount(); interactiveUi(); expect(await screen.findByText('Newest')).toBeInTheDocument();
  });

  it('resumes an unfinished callback at Resources after refresh and ignores a foreign callback ID', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: 'One' }] })] });
    interactive.groups.mockResolvedValue([{ name: 'only-group' }]);
    window.history.replaceState({}, '', '/accounts?azure_connection=connected&azure_connection_id=foreign-user-connection');
    const user = userEvent.setup(); const view = interactiveUi(); await openResources(user);
    expect(interactive.groups).toHaveBeenCalledWith('c1', 's1');
    view.unmount(); interactiveUi(); await openResources(user);
    expect(screen.queryByLabelText('Azure connection name')).toBeNull();
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('starts another Microsoft account with a new metric key and no inherited directory, and can return to saved connections', async () => {
    const interactive = vi.mocked(api.azureInteractive); const context = 'e'.repeat(64); const original = 'a'.repeat(48);
    sessionStorage.setItem(`azure-interactive-attempt:${context}`, original);
    interactive.status.mockResolvedValue({ enabled: true, metricContext: context, connections: [conn({ metricAttemptId: original })] });
    interactive.groups.mockResolvedValue([]); interactive.start.mockRejectedValue(new Error('authorization paused'));
    const user = userEvent.setup(); interactiveUi();
    await user.click(await screen.findByRole('button', { name: 'Add another Microsoft account' }));
    await screen.findByText('authorization paused');
    expect(interactive.start).toHaveBeenCalledWith(undefined, undefined, expect.stringMatching(/^[0-9a-f]{48}$/));
    expect(interactive.start.mock.calls[0][2]).not.toBe(original);
    expect(screen.queryByLabelText('Azure connection name')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Back to my connections' }));
    expect(screen.getByText('My Azure connection')).toBeInTheDocument();
    expect(interactive.disconnect).not.toHaveBeenCalled();
  });

  it('keeps a saved connection available when another attempt needs a directory', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] });
    interactive.groups.mockResolvedValue([]); interactive.vms.mockResolvedValue([]);
    const user = userEvent.setup(); interactiveUi();
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Back to my connections' }));
    await user.click(screen.getByRole('button', { name: 'List / refresh VMs' }));
    expect(interactive.vms).toHaveBeenCalledWith('c1', 's1', undefined);
    expect(screen.getByLabelText('What this connection has proven')).toHaveTextContent('proven');
    expect(window.location.search).toBe('');
  });

  it('excludes the current directory and requires explicit continuation to another directory', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ tenants: [{ id: 't1', name: 'Current' }, { id: 't2', name: 'Other' }] })] });
    interactive.groups.mockResolvedValue([]); interactive.start.mockRejectedValue(new Error('paused'));
    const user = userEvent.setup(); interactiveUi();
    await user.click(await screen.findByRole('button', { name: 'Connect another Azure directory' }));
    expect(screen.queryByLabelText('Another Azure directory')).toBeNull();
    expect(screen.getByText('Other')).toBeInTheDocument();
    expect(interactive.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue to this directory' }));
    expect(interactive.start).toHaveBeenCalledWith('c1', 't2', undefined);
    await screen.findByText('paused'); await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('My Azure connection')).toBeInTheDocument();
  });

  it('shows no directory-switch action if Microsoft returned only the current directory', async () => {
    vi.mocked(api.azureInteractive).status.mockResolvedValue({ enabled: true, connections: [conn({ tenants: [{ id: 't1', name: 'Current' }] })] });
    vi.mocked(api.azureInteractive).groups.mockResolvedValue([]); interactiveUi();
    await screen.findByText('My Azure connection');
    expect(screen.queryByRole('button', { name: 'Connect another Azure directory' })).toBeNull();
  });

  it('distinguishes failed directory discovery and retries the existing directory without inventing alternatives', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ tenantId: SUB, discovery: { subscriptions: 'ok', tenants: 'failed' } })] });
    interactive.groups.mockResolvedValue([]); interactive.start.mockRejectedValue(new Error('retry paused'));
    const user = userEvent.setup(); interactiveUi();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not read the list of Azure directories');
    expect(screen.queryByRole('button', { name: 'Connect another Azure directory' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry directory discovery' }));
    await screen.findByText('retry paused');
    expect(interactive.start).toHaveBeenCalledWith(undefined, SUB, undefined);
    expect(interactive.disconnect).not.toHaveBeenCalled();
  });

  it('retries failed subscription discovery in the same directory without asking for its identifier', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined, tenantId: SUB, subscriptions: [], discovery: { subscriptions: 'failed', tenants: 'ok' } })] });
    interactive.start.mockRejectedValue(new Error('retry paused'));
    const user = userEvent.setup(); interactiveUi();
    expect(await screen.findByRole('alert')).toHaveTextContent('failed request, not an empty account');
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry Azure access' }));
    await screen.findByText('retry paused'); expect(interactive.start).toHaveBeenCalledWith(undefined, SUB, undefined);
  });

  it('does not default an empty group result to all groups', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ name: undefined, scope: undefined, subscriptions: [{ id: 's1', name: 'One' }] })] });
    interactive.groups.mockResolvedValue([]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await screen.findByText(/No resource groups were returned/);
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Continue to review' })).toBeDisabled();
    await pickInteractive(user, 'Resource group', 'All visible resource groups');
    expect(screen.getByRole('button', { name: 'Continue to review' })).toBeEnabled();
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('returning to the overview restores saved drafts so VM access never remains silently disabled', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([{ name: 'production' }]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await pickInteractive(user, 'Resource group', 'production');
    await user.click(screen.getByRole('button', { name: 'View my connections' }));
    expect(screen.getByText('Resource group: All visible resource groups')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('selecting another directory does not navigate until Continue and Back preserves the resource draft', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ tenants: [{ id: 't1', name: 'Current' }, { id: 't2', name: 'Second directory' }, { id: 't3', name: 'Third directory' }] })] });
    interactive.groups.mockResolvedValue([{ name: 'production' }]); interactive.start.mockRejectedValue(new Error('paused'));
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await pickInteractive(user, 'Resource group', 'production');
    await user.click(screen.getByRole('button', { name: 'Use another Azure directory' }));
    await pickInteractive(user, 'Another Azure directory', 'Third directory');
    expect(interactive.start).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Another Azure directory', { selector: 'input' })).toHaveValue('Third directory');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('production');
  });

  it('explicit all-groups selection omits resourceGroup without colliding with a valid group name', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ scope: { subscriptionId: 's1', resourceGroup: 'production' } })] });
    interactive.groups.mockResolvedValue([{ name: 'production' }, { name: '__all_visible_resource_groups__' }]);
    interactive.configure.mockResolvedValueOnce(conn({ scope: { subscriptionId: 's1', resourceGroup: '__all_visible_resource_groups__' } })).mockResolvedValueOnce(conn());
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await pickInteractive(user, 'Resource group', '__all_visible_resource_groups__'); await review(user);
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await screen.findByText('Connection name and Azure resource scope saved for this application session.');
    expect(interactive.configure).toHaveBeenLastCalledWith({ connection: 'c1', name: 'My Azure connection', subscriptionId: 's1', resourceGroup: '__all_visible_resource_groups__' });
    await openResources(user); await pickInteractive(user, 'Resource group', 'All visible resource groups'); await review(user);
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await screen.findByText('Connection name and Azure resource scope saved for this application session.');
    expect(interactive.configure).toHaveBeenLastCalledWith({ connection: 'c1', name: 'My Azure connection', subscriptionId: 's1' });
    expect(interactive.configure.mock.calls[1][0]).not.toHaveProperty('resourceGroup');
  });

  it.each(['   ', 'x'.repeat(81), 'bad\u0085name'])('blocks an invalid name %# before saving', async invalid => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] }); interactive.groups.mockResolvedValue([]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user); const input = await review(user);
    await user.clear(input); await user.type(input, invalid);
    expect(screen.getByRole('button', { name: 'Save connection' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'List / refresh VMs' })).toBeNull();
    expect(input).toHaveAttribute('aria-invalid', 'true'); expect(interactive.configure).not.toHaveBeenCalled();
  });

  it('clears old VMs and permission evidence during edits and Cancel restores the saved scope', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] }); interactive.groups.mockResolvedValue([{ name: 'production' }]);
    interactive.vms.mockResolvedValue([{ id: '/old', name: 'Old scope VM', resourceGroup: 'old', location: 'west', priority: 'spot', manageable: true, enrolled: true }]);
    const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' })); await screen.findByText('Old scope VM');
    await openResources(user); await pickInteractive(user, 'Resource group', 'production');
    expect(screen.queryByText('Old scope VM')).toBeNull(); expect(screen.queryByRole('button', { name: 'Start VM' })).toBeNull();
    expect(screen.queryByLabelText('What this connection has proven')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel editing' }));
    expect(screen.getByText('Resource group: All visible resource groups')).toBeInTheDocument();
    expect(screen.getByLabelText('See your machines: unknown')).toBeInTheDocument();
    expect(interactive.configure).not.toHaveBeenCalled(); expect(interactive.power).not.toHaveBeenCalled();
  });

  it('preserves saved scope after discovery failure, retries discovery, and never replaces a saved group with a sole different group', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ scope: { subscriptionId: 's1', resourceGroup: 'production' } })] });
    interactive.groups.mockRejectedValueOnce(new Error('Azure temporarily unavailable')).mockResolvedValueOnce([{ name: 'another' }]);
    const user = userEvent.setup(); interactiveUi(); await screen.findByText('My Azure connection');
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    await openResources(user); expect(await screen.findByRole('alert')).toHaveTextContent('Your saved scope is unchanged.');
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('production');
    await user.click(screen.getByRole('button', { name: 'Retry resource groups' }));
    await waitFor(() => expect(screen.getByLabelText('Resource group', { selector: 'input' })).toBeEnabled());
    expect(screen.getByLabelText('Resource group', { selector: 'input' })).toHaveValue('production');
    expect(screen.getByRole('button', { name: 'Continue to review' })).toBeDisabled();
    expect(screen.getByText('This resource group is no longer visible. Choose another group or retry discovery.')).toBeInTheDocument();
    expect(interactive.groups).toHaveBeenCalledTimes(2);
  });

  it('drops a late group response after switching accounts', async () => {
    const interactive = vi.mocked(api.azureInteractive); const old = pending<Array<{ name: string }>>();
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ name: 'current-group' }]);
    const user = userEvent.setup(); interactiveUi(); await pickInteractive(user, 'Azure connection', 'Second · c2');
    await act(async () => old.resolve([{ name: 'stale-group' }]));
    await openResources(user); await user.click(screen.getByLabelText('Resource group', { selector: 'input' }));
    expect(screen.getByRole('option', { name: 'current-group' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'stale-group' })).toBeNull();
  });

  it.each(['success', 'failure'])('drops late VM list %s and evidence after switching accounts', async outcome => {
    const interactive = vi.mocked(api.azureInteractive); const old = pending<Awaited<ReturnType<typeof api.azureInteractive.vms>>>();
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.vms.mockReturnValueOnce(old.promise);
    const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
    await pickInteractive(user, 'Azure connection', 'Second · c2');
    await act(async () => { if (outcome === 'success') old.resolve([{ id: '/old', name: 'Wrong account VM', resourceGroup: 'rg', location: 'west', priority: 'spot', manageable: true, enrolled: true }]); else old.reject(new Error('Old account refusal')); });
    expect(screen.queryByText('Wrong account VM')).toBeNull(); expect(screen.queryByText('Old account refusal')).toBeNull();
    expect(screen.getByLabelText('See your machines: unknown')).toBeInTheDocument(); expect(screen.getByText('Second')).toBeInTheDocument();
  });

  it('a late save updates only its original metadata without changing the active connection or displaying success there', async () => {
    const interactive = vi.mocked(api.azureInteractive); const old = pending<Awaited<ReturnType<typeof api.azureInteractive.configure>>>();
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.configure.mockReturnValueOnce(old.promise);
    const user = userEvent.setup(); interactiveUi(); await openResources(user); const input = await review(user);
    await user.clear(input); await user.type(input, 'First renamed'); await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await pickInteractive(user, 'Azure connection', 'Second · c2'); await act(async () => old.resolve(conn({ name: 'First renamed' })));
    expect(screen.getByText('Second')).toBeInTheDocument(); expect(screen.queryByRole('status')).toBeNull();
    await pickInteractive(user, 'Azure connection', 'First renamed · c1'); expect(screen.getByText('First renamed')).toBeInTheDocument();
  });

  it('a save resolving after returning to the same connection overview updates its scope and keeps VM controls usable', async () => {
    const interactive = vi.mocked(api.azureInteractive); const old = pending<Awaited<ReturnType<typeof api.azureInteractive.configure>>>();
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([{ name: 'production' }]); interactive.configure.mockReturnValueOnce(old.promise); interactive.vms.mockResolvedValue([]);
    const user = userEvent.setup(); interactiveUi(); await openResources(user);
    await pickInteractive(user, 'Resource group', 'production');
    const input = await review(user); await user.clear(input); await user.type(input, 'First renamed');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await user.click(screen.getByRole('button', { name: 'View my connections' }));
    await act(async () => old.resolve(conn({ name: 'First renamed', scope: { subscriptionId: 's1', resourceGroup: 'production' } })));
    expect(screen.getByText('First renamed')).toBeInTheDocument();
    expect(screen.getByText('Resource group: production')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'List / refresh VMs' }));
    expect(interactive.vms).toHaveBeenCalledWith('c1', 's1', 'production');
  });

  it('Cancel setup disconnects only that unfinished connection and preserves another account and unrelated retry key', async () => {
    const interactive = vi.mocked(api.azureInteractive); const context = 'f'.repeat(64), key = 'b'.repeat(48);
    sessionStorage.setItem(`azure-interactive-attempt:${context}`, key);
    interactive.status.mockResolvedValue({ enabled: true, metricContext: context, connections: [conn({ name: undefined, scope: undefined }), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.disconnect.mockResolvedValue(undefined);
    const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'Cancel setup' }));
    await screen.findByText('Second'); expect(interactive.disconnect).toHaveBeenCalledWith('c1');
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
    expect(sessionStorage.getItem(`azure-interactive-attempt:${context}`)).toBe(key);
    expect(screen.queryByLabelText('Azure connection')).toBeNull();
  });

  it('disconnects only the selected saved connection', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.disconnect.mockResolvedValue(undefined);
    const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'Disconnect this connection' }));
    await screen.findByText('Second'); expect(interactive.disconnect).toHaveBeenCalledWith('c1');
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
  });

  it('shows and retries status failure instead of hiding connections', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    interactive.status.mockRejectedValueOnce(new Error('Session check unavailable')).mockResolvedValueOnce({ enabled: true, connections: [] });
    const user = userEvent.setup(); interactiveUi(); expect(await screen.findByRole('alert')).toHaveTextContent('Session check unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry checking Microsoft connections' }));
    expect(await screen.findByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
  });
});

it('late power acceptance cannot claim success or show a notice for a different account', async () => {
  const interactive = vi.mocked(api.azureInteractive); const old = pending<Awaited<ReturnType<typeof api.azureInteractive.power>>>();
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
  interactive.groups.mockResolvedValue([]); interactive.power.mockReturnValueOnce(old.promise);
  interactive.vms.mockResolvedValue([{ id: '/vm1', name: 'First account VM', location: 'west', resourceGroup: 'dev', priority: 'spot', manageable: true, enrolled: true }]);
  const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'List / refresh VMs' }));
  await user.click(await screen.findByRole('button', { name: 'Start VM' })); await pickInteractive(user, 'Azure connection', 'Second · c2');
  await act(async () => old.resolve({ action: 'start', status: 'submitted', auditRecorded: true }));
  expect(screen.queryByText('First account VM')).toBeNull(); expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText('Start or stop a machine: unknown')).toBeInTheDocument(); expect(interactive.power).toHaveBeenCalledWith('c1', '/vm1', 'start');
});

it('a pending disconnect removes its target even after switching away and back', async () => {
  const interactive = vi.mocked(api.azureInteractive); const old = pending<Awaited<ReturnType<typeof api.azureInteractive.disconnect>>>();
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
  interactive.groups.mockResolvedValue([]); interactive.disconnect.mockReturnValueOnce(old.promise);
  const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'Disconnect this connection' }));
  await pickInteractive(user, 'Azure connection', 'Second · c2'); await pickInteractive(user, 'Azure connection', 'My Azure connection · c1');
  await act(async () => old.resolve(undefined)); expect(screen.getByText('Second')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled(); expect(interactive.disconnect).toHaveBeenCalledOnce(); expect(interactive.disconnect).toHaveBeenCalledWith('c1');
});

it('publishes authoritative public connections to its list consumer and rejects unowned selection hints', async () => {
  const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
  interactive.groups.mockResolvedValue([]);
  const view = render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} selectionRequest={{ id: 'foreign-user-connection', requestId: 1 }} /></MantineProvider>);
  await screen.findByText('My Azure connection');
  expect(changed).toHaveBeenLastCalledWith({ status: 'ready', enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Second' })] });
  expect(screen.queryByText('foreign-user-connection')).toBeNull();
  view.rerender(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} selectionRequest={{ id: 'c2', requestId: 2 }} /></MantineProvider>);
  expect(await screen.findByText('Second')).toBeInTheDocument();
  expect(screen.getByLabelText('Microsoft Azure connection')).toHaveFocus();
  expect(interactive.status).toHaveBeenCalledOnce(); expect(interactive.start).not.toHaveBeenCalled();
});

it('a consumed row selection request cannot reset a later editor draft on parent rerender', async () => {
  const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] }); interactive.groups.mockResolvedValue([]);
  const selectionRequest = { id: 'c1', requestId: 1 };
  const view = render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} selectionRequest={selectionRequest} /></MantineProvider>);
  const user = userEvent.setup(); await openResources(user); const input = await review(user);
  await user.clear(input); await user.type(input, 'Draft keeps its name');
  view.rerender(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} selectionRequest={{ ...selectionRequest }} /></MantineProvider>);
  expect(screen.getByLabelText('Azure connection name')).toHaveValue('Draft keeps its name');
  expect(interactive.configure).not.toHaveBeenCalled();
});

describe('Microsoft access renewal stays inside the application session', () => {
  it('renews only near expiry while visible and coalesces ticks for a connection already renewing', async () => {
    const interactive = vi.mocked(api.azureInteractive);
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const originalInterval = window.setInterval.bind(window);
    let poll: (() => void) | undefined;
    const intervalSpy = vi.spyOn(window, 'setInterval').mockImplementation((handler, timeout, ...args) => {
      if (timeout === 30_000 && typeof handler === 'function') poll = handler as () => void;
      return originalInterval(handler, timeout, ...args) as unknown as ReturnType<typeof setInterval>;
    });
    const renewal = pending<Awaited<ReturnType<typeof api.azureInteractive.renew>>>();
    const near = conn({ canRenew: true, authorizationStatus: 'reauth-required' as const, credentialVersion: 1, expiresAt: new Date(now - 1000).toISOString() });
    const far = conn({ id: 'c2', name: 'Far from expiry', canRenew: true, credentialVersion: 1, expiresAt: new Date(now + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [near, far] }); interactive.groups.mockResolvedValue([]);
    interactive.renew.mockReturnValueOnce(renewal.promise);
    const view = interactiveUi();
    try {
      await screen.findByText('My Azure connection');
      expect(interactive.renew).not.toHaveBeenCalled();
      visible.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(interactive.renew).toHaveBeenCalledTimes(1); expect(interactive.renew).toHaveBeenCalledWith('c1');
      now += 30_000; await act(async () => { poll?.(); poll?.(); });
      expect(interactive.renew).toHaveBeenCalledTimes(1);
      await act(async () => renewal.resolve({ ...near, authorizationStatus: 'active', credentialVersion: 2, expiresAt: new Date(now + 3600_000).toISOString() }));
      expect(screen.getByRole('button', { name: 'Renew access' })).toBeEnabled();
      now += 30_000; await act(async () => poll?.());
      expect(interactive.renew).toHaveBeenCalledTimes(1);
      expect(interactive.reauthorize).not.toHaveBeenCalled(); expect(interactive.start).not.toHaveBeenCalled();
    } finally { view.unmount(); intervalSpy.mockRestore(); visible.mockRestore(); nowSpy.mockRestore(); }
  });

  it('renewal merges only credential metadata and a later save cannot roll back its credential version', async () => {
    const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
    const original = conn({ canRenew: true, authorizationStatus: 'active' as const, credentialVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const renewed = { ...original, name: 'Stale response label', scope: { subscriptionId: 's2' }, credentialVersion: 2, expiresAt: new Date(Date.now() + 7200_000).toISOString() };
    interactive.status.mockResolvedValue({ enabled: true, connections: [original] }); interactive.groups.mockResolvedValue([]);
    interactive.renew.mockResolvedValue(renewed);
    interactive.configure.mockResolvedValue({ ...original, name: 'My edited label' });
    const user = userEvent.setup(); render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await openResources(user); const input = await review(user); await user.clear(input); await user.type(input, 'My edited label');
    await user.click(screen.getByRole('button', { name: 'Renew access' }));
    await waitFor(() => expect(changed.mock.lastCall?.[0].connections[0].credentialVersion).toBe(2));
    expect(screen.getByLabelText('Azure connection name')).toHaveValue('My edited label');
    expect(screen.getByText('Subscription: My subscription')).toBeInTheDocument();
    expect(changed.mock.lastCall?.[0].connections[0].name).toBe('My Azure connection');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    await screen.findByText('Connection name and Azure resource scope saved for this application session.');
    expect(changed.mock.lastCall?.[0].connections[0]).toMatchObject({ name: 'My edited label', credentialVersion: 2, expiresAt: renewed.expiresAt, scope: { subscriptionId: 's1' } });
  });

  it('a late renewal updates only its original connection while another account is selected', async () => {
    const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn(); const renewal = pending<Awaited<ReturnType<typeof api.azureInteractive.renew>>>();
    const first = conn({ canRenew: true, credentialVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [first, conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.renew.mockReturnValue(renewal.promise);
    const user = userEvent.setup(); render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Renew access' }));
    await pickInteractive(user, 'Azure connection', 'Second · c2');
    await act(async () => renewal.resolve({ ...first, credentialVersion: 2, expiresAt: new Date(Date.now() + 7200_000).toISOString() }));
    expect(screen.getByText('Second')).toBeInTheDocument(); expect(screen.queryByRole('status')).toBeNull();
    expect(changed.mock.lastCall?.[0].connections.find((item: { id: string }) => item.id === 'c1').credentialVersion).toBe(2);
  });

  it('a renewal response cannot restore a disconnected connection', async () => {
    const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn(); const renewal = pending<Awaited<ReturnType<typeof api.azureInteractive.renew>>>();
    const first = conn({ canRenew: true, credentialVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [first, conn({ id: 'c2', name: 'Second' })] });
    interactive.groups.mockResolvedValue([]); interactive.renew.mockReturnValue(renewal.promise); interactive.disconnect.mockResolvedValue(undefined);
    const user = userEvent.setup(); render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Renew access' }));
    await user.click(screen.getByRole('button', { name: 'Disconnect this connection' }));
    await screen.findByText('Second');
    await act(async () => renewal.resolve({ ...first, credentialVersion: 2, expiresAt: new Date(Date.now() + 7200_000).toISOString() }));
    expect(changed.mock.lastCall?.[0].connections.map((item: { id: string }) => item.id)).toEqual(['c2']);
    expect(screen.queryByText('My Azure connection')).toBeNull();
  });

  it('terminal renewal refusal requires an explicit in-place Microsoft reconnect and preserves saved scope', async () => {
    const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
    const first = conn({ canRenew: true, credentialVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [first] }); interactive.groups.mockResolvedValue([]);
    interactive.renew.mockRejectedValue(Object.assign(new Error('Consent revoked'), { status: 403, code: 'azure-reauth-required' }));
    interactive.reauthorize.mockRejectedValue(new Error('Microsoft navigation paused'));
    const user = userEvent.setup(); render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Renew access' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Microsoft requires you to reconnect this account');
    expect(screen.getByText(/No current Microsoft access/)).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).toBeNull();
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeDisabled();
    expect(interactive.reauthorize).not.toHaveBeenCalled(); expect(interactive.start).not.toHaveBeenCalled();
    expect(changed.mock.lastCall?.[0].connections[0]).toMatchObject({ id: 'c1', name: first.name, scope: first.scope, canRenew: false, authorizationStatus: 'reauth-required' });
    await user.click(screen.getByRole('button', { name: 'Reconnect this account' }));
    await screen.findByText('Microsoft navigation paused'); expect(interactive.reauthorize).toHaveBeenCalledWith('c1');
  });

  it.each([401, 403, 503])('a non-terminal HTTP %s keeps renewal retry available without declaring Microsoft consent revoked', async status => {
    const interactive = vi.mocked(api.azureInteractive);
    const first = conn({ canRenew: true, credentialVersion: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [first] }); interactive.groups.mockResolvedValue([]);
    interactive.renew.mockRejectedValueOnce(Object.assign(new Error('Service temporarily unavailable'), { status })).mockResolvedValueOnce({ ...first, credentialVersion: 2, expiresAt: new Date(Date.now() + 7200_000).toISOString() });
    const user = userEvent.setup(); interactiveUi(); await user.click(await screen.findByRole('button', { name: 'Renew access' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Retry renewal');
    expect(screen.queryByText(/Microsoft requires you to reconnect/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Renew access' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(interactive.renew).toHaveBeenCalledTimes(2); expect(interactive.reauthorize).not.toHaveBeenCalled();
  });

  it('accepts a newer terminal credential revision even though its bearer expiry is older', async () => {
    const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
    const first = conn({ canRenew: true, authorizationStatus: 'active' as const, credentialVersion: 4, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    interactive.status.mockResolvedValue({ enabled: true, connections: [first] }); interactive.groups.mockResolvedValue([]);
    interactive.renew.mockResolvedValue({ ...first, canRenew: false, authorizationStatus: 'reauth-required', credentialVersion: 5, expiresAt: new Date(0).toISOString() });
    const user = userEvent.setup(); render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Renew access' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Microsoft requires you to reconnect');
    expect(changed.mock.lastCall?.[0].connections[0]).toMatchObject({ credentialVersion: 5, authorizationStatus: 'reauth-required', canRenew: false });
  });
});

it('starts a fresh explicit connection after retained session metadata expires and reuses its pre-POST key on retry', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  const expired = conn({ canRenew: true, credentialVersion: 1, expiresAt: new Date(0).toISOString(), sessionExpiresAt: new Date(Date.now() - 1000).toISOString(), metricAttemptId: 'a'.repeat(48) });
  interactive.status.mockResolvedValue({ enabled: true, connections: [expired] }); interactive.groups.mockResolvedValue([]);
  interactive.start.mockRejectedValue(new Error('New authorization paused'));
  const user = userEvent.setup(); interactiveUi();
  expect(await screen.findByRole('alert')).toHaveTextContent('This connection session has ended');
  expect(screen.queryByRole('button', { name: 'Renew access' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reconnect this account' })).toBeNull();
  expect(interactive.renew).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Connect this account again' }));
  await screen.findByText('New authorization paused');
  expect(interactive.start).toHaveBeenCalledWith(undefined, 't1', expect.stringMatching(/^[0-9a-f]{48}$/));
  const attemptId = interactive.start.mock.calls[0][2];
  expect(attemptId).not.toBe('a'.repeat(48));
  await user.click(screen.getByRole('button', { name: 'Connect this account again' }));
  expect(interactive.start.mock.calls[1][2]).toBe(attemptId);
  expect(interactive.reauthorize).not.toHaveBeenCalled();
});

it.each(['refusal-first', 'save-first'])('a terminal renewal refusal wins over a configure response that implicitly renewed earlier (%s)', async order => {
  const interactive = vi.mocked(api.azureInteractive); const changed = vi.fn();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const save = pending<Awaited<ReturnType<typeof api.azureInteractive.configure>>>();
  const renewal = pending<Awaited<ReturnType<typeof api.azureInteractive.renew>>>();
  const original = conn({ canRenew: true, authorizationStatus: 'active' as const, credentialVersion: 1, expiresAt: new Date(Date.now() + 30_000).toISOString() });
  // Configure commits server revision 2, but its response is held. The subsequent renewal then clears
  // server revision 3 and returns a typed terminal error without publishing a credential revision.
  const committed = { ...original, name: 'Saved before refusal', scope: { subscriptionId: 's1', resourceGroup: 'production' }, credentialVersion: 2, expiresAt: new Date(Date.now() + 3600_000).toISOString() };
  interactive.status.mockResolvedValue({ enabled: true, connections: [original] }); interactive.groups.mockResolvedValue([{ name: 'production' }]);
  interactive.configure.mockReturnValue(save.promise); interactive.renew.mockReturnValue(renewal.promise);
  const user = userEvent.setup();
  const view = render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
  try {
    await openResources(user); await pickInteractive(user, 'Resource group', 'production');
    const input = await review(user); await user.clear(input); await user.type(input, 'Saved before refusal');
    await user.click(screen.getByRole('button', { name: 'Save connection' }));
    expect(interactive.configure).toHaveBeenCalledOnce(); expect(interactive.renew).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(interactive.renew).toHaveBeenCalledWith('c1');
    const refuse = () => renewal.reject(Object.assign(new Error('Consent revoked'), { status: 403, code: 'azure-reauth-required' }));
    if (order === 'refusal-first') {
      await act(async () => refuse());
      expect(changed.mock.lastCall?.[0].connections[0].authorizationStatus).toBe('reauth-required');
      await act(async () => save.resolve(committed));
    } else {
      await act(async () => save.resolve(committed));
      expect(changed.mock.lastCall?.[0].connections[0].credentialVersion).toBe(2);
      await act(async () => refuse());
    }
    expect(changed.mock.lastCall?.[0].connections[0]).toMatchObject({ name: committed.name, scope: committed.scope, authorizationStatus: 'reauth-required', canRenew: false });
    expect(screen.getByText('Saved before refusal')).toBeInTheDocument();
    expect(screen.getByText('Resource group: production')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Renew access' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconnect this account' })).toBeEnabled();
    expect(interactive.reauthorize).not.toHaveBeenCalled(); expect(interactive.start).not.toHaveBeenCalled();
  } finally { view.unmount(); visibility.mockRestore(); }
});

describe('interactive private directory recovery', () => {
  const otherTenant = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const history = { available: true, directories: [{ id: SUB, name: 'My verified directory' }] };
  beforeEach(() => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: history });
    vi.mocked(api.azureInteractive.start).mockRejectedValue(new Error('Authorization paused'));
  });

  it('uses private verified history in an empty workspace without automatically authorizing', async () => {
    const user = userEvent.setup(); interactiveUi();
    await screen.findByText('My verified directory');
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    expect(screen.queryByText(SUB)).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    expect(api.azureInteractive.groups).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue with Microsoft' }));
    await screen.findByText('Authorization paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, SUB, expect.any(String));
  });

  it('deduplicates history with workspace hints and ignores malformed or consumer directory IDs', async () => {
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [
      ...history.directories, { id: SUB.toUpperCase(), name: 'My verified directory' }, { id: 'malformed', name: 'Bad history' }, { id: '9188040d-6c67-4c5b-b112-36a304b66dad', name: 'Consumer history' },
    ] } });
    render(<MantineProvider><AzureInteractiveConnectPanel accounts={[{ cloud: 'azure', name: 'Workspace alias', azureTenantId: SUB }]} /></MantineProvider>);
    await screen.findByText('My verified directory / Workspace alias');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Bad history')).toBeNull(); expect(screen.queryByText('Consumer history')).toBeNull();
  });

  it.each(['empty', 'failed', 'legacy'] as const)('distinguishes %s history and makes one-time recovery primary', async kind => {
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], ...(kind === 'legacy' ? {} : { directoryHistory: { available: kind !== 'failed', directories: [] } }) });
    interactiveUi();
    expect(await screen.findByRole('alert')).toHaveTextContent('Signing in again with the same Microsoft account will not supply this directory');
    expect(screen.getByRole('link', { name: 'Open directory settings in Azure Portal' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Try another Microsoft account' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue with another Microsoft account' })).toBeNull();
    if (kind === 'empty') expect(screen.getByText('You have no remembered Azure directories yet.')).toBeVisible();
    else {
      expect(screen.queryByText('You have no remembered Azure directories yet.')).toBeNull();
      expect(screen.getByText(kind === 'failed' ? /We could not load your remembered Azure directories/ : /Remembered directory suggestions are unavailable/)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Retry directory suggestions' })).toBeEnabled();
    }
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });

  it('shows pending and failed workspace lookups without inventing an empty workspace', async () => {
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [] } });
    const view = render(<MantineProvider><AzureInteractiveConnectPanel accountsStatus="loading" /></MantineProvider>);
    await screen.findByText('Looking for Azure directories in your workspace accounts…');
    view.rerender(<MantineProvider><AzureInteractiveConnectPanel accountsStatus="error" /></MantineProvider>);
    expect(screen.getByText(/Workspace account lookup failed/)).toBeVisible();
    expect(screen.queryByText(/No Azure directory is known to this workspace/)).toBeNull();
  });

  it('keeps an explicit manual destination visible when a retried private lookup returns another directory', async () => {
    const lookup = pending<Awaited<ReturnType<typeof api.azureInteractive.status>>>();
    vi.mocked(api.azureInteractive.status).mockResolvedValueOnce({ enabled: true, connections: [], directoryHistory: { available: false, directories: [] } }).mockReturnValueOnce(lookup.promise);
    const user = userEvent.setup(); interactiveUi();
    await user.type(await screen.findByRole('textbox', { name: /Azure directory domain or ID/ }), otherTenant);
    await user.click(screen.getByRole('button', { name: 'Retry directory suggestions' }));
    expect(screen.getByText('Checking your remembered Azure directories…')).toBeVisible();
    await act(async () => lookup.resolve({ enabled: true, connections: [], directoryHistory: history }));
    expect(screen.getByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue(otherTenant);
    expect(screen.queryByText('My verified directory')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('Authorization paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, otherTenant, expect.any(String));
  });

  it('forgets only private directory metadata and keeps a live connection intact', async () => {
    window.history.replaceState({}, '', '/accounts');
    const first = conn({ tenantId: SUB, name: 'Live connection' });
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [first], directoryHistory: history });
    vi.mocked(api.azureInteractive.groups).mockResolvedValue([]);
    vi.mocked(api.azureInteractive.forgetDirectory).mockResolvedValue({ forgotten: true });
    const changed = vi.fn(); const user = userEvent.setup();
    render(<MantineProvider><AzureInteractiveConnectPanel onConnectionsChange={changed} /></MantineProvider>);
    await user.click(await screen.findByRole('button', { name: 'Remembered Azure directories' }));
    expect(screen.getByText(/privately for you in this workspace for up to 90 days/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Forget saved directory My verified directory' }));
    await screen.findByText(/Remembered directory removed/);
    expect(api.azureInteractive.forgetDirectory).toHaveBeenCalledWith(SUB);
    expect(api.azureInteractive.disconnect).not.toHaveBeenCalled();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    expect(changed.mock.lastCall?.[0].connections).toEqual([first]);
    expect(screen.getByText('Live connection')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Remembered Azure directories' })).toBeNull();
  });

  it('keeps a remembered suggestion after a failed forget and allows retry', async () => {
    vi.mocked(api.azureInteractive.forgetDirectory).mockRejectedValueOnce(new Error('Could not forget directory')).mockResolvedValueOnce({ forgotten: true });
    const user = userEvent.setup(); interactiveUi();
    await user.click(await screen.findByRole('button', { name: 'Remembered Azure directories' }));
    const forget = screen.getByRole('button', { name: 'Forget saved directory My verified directory' });
    await user.click(forget); await screen.findByText('Could not forget directory');
    expect(forget).toBeEnabled();
    await user.click(forget); await screen.findByText(/Remembered directory removed/);
    expect(screen.getByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
    expect(api.azureInteractive.forgetDirectory).toHaveBeenCalledTimes(2);
  });

  it('shows a failed remember separately from a working authorized connection', async () => {
    window.history.replaceState({}, '', '/accounts');
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [conn({ directoryHistorySaved: false })] });
    vi.mocked(api.azureInteractive.groups).mockResolvedValue([]);
    interactiveUi();
    expect(await screen.findByRole('alert')).toHaveTextContent('Azure access was connected, but we could not remember this directory');
    expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeEnabled();
  });

  it.each(['', '&azure_connection=directory-required'])('prefills a valid URL directory visibly without starting authorization (%s)', async outcome => {
    window.history.replaceState({}, '', `/accounts?keep=value&azure_directory=${otherTenant.toUpperCase()}${outcome}#details`);
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [] } });
    const user = userEvent.setup(); const view = render(<MantineProvider><AzureInteractiveConnectPanel accountsStatus="loading" /></MantineProvider>);
    expect(await screen.findByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue(otherTenant);
    expect(screen.getByText(/The directory from your link is filled in below/)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Open directory settings in Azure Portal' })).toBeNull();
    if (outcome) {
      expect(screen.getByRole('alert')).toHaveTextContent('The directory below is ready to use');
      expect(screen.getByRole('alert')).not.toHaveTextContent('then enter its ID or domain');
    }
    view.rerender(<MantineProvider><AzureInteractiveConnectPanel accounts={[{ cloud: 'azure', name: 'Late unrelated account', azureTenantId: SUB }]} /></MantineProvider>);
    expect(screen.getByRole('textbox', { name: /Azure directory domain or ID/ })).toHaveValue(otherTenant);
    expect(screen.queryByText('Late unrelated account')).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled(); expect(api.azureInteractive.groups).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('Authorization paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, otherTenant, expect.any(String));
    expect(window.location.search).toBe('?keep=value'); expect(window.location.hash).toBe('#details');
  });

  it.each(['9188040d-6c67-4c5b-b112-36a304b66dad', 'common', 'contoso.onmicrosoft.com', 'person@example.com', 'https://bad.example', 'not-a-guid'])('ignores invalid URL directory %s without posting', async hint => {
    window.history.replaceState({}, '', `/accounts?azure_directory=${encodeURIComponent(hint)}`);
    interactiveUi();
    expect(await screen.findByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: /Azure directory domain or ID/ })).toBeNull();
    expect(screen.queryByText(/The directory from your link/)).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });
});

it('restarts an explicitly selected unavailable connection with a new attempt key, retaining it on retry', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  const first = conn({ tenantId: SUB, metricAttemptId: 'a'.repeat(48), sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString() });
  interactive.status.mockResolvedValue({ enabled: true, connections: [first] }); interactive.groups.mockResolvedValue([]);
  interactive.reauthorize.mockRejectedValue(Object.assign(new Error('Old session unavailable'), { status: 403, code: 'azure-connection-unavailable' }));
  interactive.start.mockRejectedValue(new Error('Fresh authorization paused'));
  const user = userEvent.setup(); interactiveUi();
  await user.click(await screen.findByRole('button', { name: 'Reconnect this account' }));
  await screen.findByText('Fresh authorization paused');
  expect(interactive.reauthorize).toHaveBeenCalledWith('c1');
  expect(interactive.start).toHaveBeenCalledWith(undefined, SUB, expect.stringMatching(/^[0-9a-f]{48}$/));
  const attempt = interactive.start.mock.calls[0][2]; expect(attempt).not.toBe('a'.repeat(48));
  expect(screen.getByText(/previous connection session is no longer available/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Reconnect this account' }));
  expect(interactive.start.mock.calls[1][2]).toBe(attempt);
});

it.each([{ status: 403 }, { status: 403, code: 'azure-reauth-required' }, { status: 503, code: 'azure-connection-unavailable' }])('does not start a fresh connection for an unrelated reauthorize failure %j', async details => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn()] }); interactive.groups.mockResolvedValue([]);
  interactive.reauthorize.mockRejectedValue(Object.assign(new Error('Reconnect refused'), details));
  const user = userEvent.setup(); interactiveUi();
  await user.click(await screen.findByRole('button', { name: 'Reconnect this account' }));
  await screen.findByText('Reconnect refused');
  expect(interactive.start).not.toHaveBeenCalled();
});

it('never starts fallback authorization after the user selected a different connection', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  const result = pending<Awaited<ReturnType<typeof api.azureInteractive.reauthorize>>>();
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn(), conn({ id: 'c2', name: 'Other account' })] }); interactive.groups.mockResolvedValue([]);
  interactive.reauthorize.mockReturnValue(result.promise);
  const user = userEvent.setup(); interactiveUi();
  await user.click(await screen.findByRole('button', { name: 'Reconnect this account' }));
  await pickInteractive(user, 'Azure connection', 'Other account · c2');
  await act(async () => result.reject(Object.assign(new Error('Old session unavailable'), { status: 403, code: 'azure-connection-unavailable' })));
  expect(interactive.start).not.toHaveBeenCalled();
  expect(screen.getByText('Other account')).toBeVisible();
  expect(screen.queryByText(/previous connection session is no longer available/)).toBeNull();
});

it('an unavailable automatic renewal requires explicit reconnect and never starts Microsoft automatically', async () => {
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [conn({ canRenew: true, expiresAt: new Date(Date.now() + 30_000).toISOString() })] }); interactive.groups.mockResolvedValue([]);
  interactive.renew.mockRejectedValue(Object.assign(new Error('Old session unavailable'), { status: 403, code: 'azure-connection-unavailable' }));
  interactiveUi();
  expect(await screen.findByRole('alert')).toHaveTextContent('previous connection session is no longer available');
  expect(screen.getByRole('button', { name: 'List / refresh VMs' })).toBeDisabled();
  expect(interactive.start).not.toHaveBeenCalled(); expect(interactive.reauthorize).not.toHaveBeenCalled();
});

it.each([false, true])('distinguishes same-name directory choices and forget targets with full IDs (constructed collision: %s)', async constructed => {
  // These IDs intentionally share both their first 8 and last 8 characters; a short suffix is insufficient.
  const first = SUB;
  const second = '11111111-aaaa-3333-4444-555555555555';
  const third = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const directories = [{ id: first, name: 'Default Directory' }, { id: second, name: 'Default Directory' },
    ...(constructed ? [{ id: third, name: `Default Directory · ${first}` }] : [])];
  window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
  const interactive = vi.mocked(api.azureInteractive);
  interactive.status.mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories } });
  interactive.start.mockRejectedValue(new Error('Authorization paused'));
  interactive.forgetDirectory.mockResolvedValue({ forgotten: true });
  const user = userEvent.setup(); interactiveUi();
  await user.click(await screen.findByRole('textbox', { name: 'Azure directory' }));
  const firstLabel = `Default Directory · ${first}`;
  const secondLabel = `Default Directory · ${second}`;
  expect(screen.getByRole('option', { name: firstLabel })).toBeVisible();
  expect(screen.getByRole('option', { name: secondLabel })).toBeVisible();
  if (constructed) expect(screen.getByRole('option', { name: `Default Directory · ${first} · ${third}` })).toBeVisible();
  await user.click(screen.getByRole('option', { name: secondLabel }));
  expect(interactive.start).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Continue with Microsoft' }));
  await screen.findByText('Authorization paused');
  expect(interactive.start).toHaveBeenCalledWith(undefined, second, expect.any(String));
  await user.click(screen.getByRole('button', { name: 'Remembered Azure directories' }));
  expect(screen.getByRole('button', { name: `Forget saved directory ${firstLabel}` })).toBeVisible();
  if (constructed) expect(screen.getByRole('button', { name: `Forget saved directory Default Directory · ${first} · ${third}` })).toBeVisible();
  await user.click(screen.getByRole('button', { name: `Forget saved directory ${secondLabel}` }));
  await screen.findByText(/Remembered directory removed/);
  expect(interactive.forgetDirectory).toHaveBeenCalledWith(second);
  expect(interactive.forgetDirectory).toHaveBeenCalledOnce();
  expect(interactive.disconnect).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: `Forget saved directory ${secondLabel}` })).toBeNull();
});

it('stops asking the user to find a directory as soon as a valid manual destination is ready', async () => {
  window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
  vi.mocked(api.azureInteractive.status).mockResolvedValue({ enabled: true, connections: [], directoryHistory: { available: true, directories: [] } });
  const user = userEvent.setup(); interactiveUi();
  expect(await screen.findByRole('link', { name: 'Open directory settings in Azure Portal' })).toBeVisible();
  const input = screen.getByRole('textbox', { name: /Azure directory domain or ID/ });
  await user.type(input, SUB);
  expect(screen.queryByRole('link', { name: 'Open directory settings in Azure Portal' })).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('The directory below is ready to use');
  expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
  expect(screen.getByRole('link', { name: 'Open Azure Portal to find your directory' })).toBeVisible();
  await user.clear(input);
  expect(screen.getByRole('link', { name: 'Open directory settings in Azure Portal' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
  expect(api.azureInteractive.start).not.toHaveBeenCalled();
});


describe('Microsoft wizard original account reconfirmation', () => {
  it('surfaces the safe restart guidance when an older existing-account attempt has no server identity binding', async () => {
    const guidance = 'The existing connection changed or this older attempt has no identity binding. Restart permission setup from the saved connection.';
    mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',consentedTenantId:'tenant1',scope,preview}));
    mockApi.mt.express.grant.mockRejectedValue(Object.assign(new Error(guidance), { status: 409 }));
    render(<MantineProvider><ExpressConnectFlow target={{accountId:'a1'}} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByRole('button',{name:'Confirm and grant Azure access'}));
    expect(await screen.findByText(guidance)).toBeVisible();
    expect(mockApi.mt.express.grant).toHaveBeenCalledExactlyOnceWith('ea1', preview.digest);
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  });
  it('loads the original account, fixes its discovered resource scope and waits for confirmation', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({ state:'granting', consentedTenantId:'tenant1' }));
    mockApi.mt.express.discover.mockResolvedValue(discovery(SUB));
    mockApi.mt.express.chooseScope.mockResolvedValue(attempt({state:'granting',consentedTenantId:'tenant1',scope,preview}));
    render(<MantineProvider><ExpressConnectFlow target={{accountId:'a1'}} initialAttemptId="ea1"/></MantineProvider>);
    await screen.findByText('Review the Azure permissions this connection grants');
    expect(screen.getByText(/Previously granted roles and assignments are retained/)).toHaveTextContent(/identity may also serve other connections/);
    expect(mockApi.mt.accounts).toHaveBeenCalledOnce();
    expect(mockApi.mt.express.discover).toHaveBeenCalledExactlyOnceWith('ea1',SUB);
    expect(mockApi.mt.express.chooseScope).toHaveBeenCalledExactlyOnceWith('ea1',scope);
    expect(screen.getByLabelText('Azure subscription',{selector:'input'})).toBeDisabled();
    expect(screen.getByLabelText('Machine access scope',{selector:'input'})).toBeDisabled();
    expect(screen.getByRole('button',{name:'Confirm and grant Azure access'})).toBeEnabled();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  });
  it.each(['tenant','scope','cost','account'])('blocks a returned %s mismatch before a grant', async field => {
    const wrong = { ...preview, ...(field==='tenant'?{tenantId:'other'}:field==='scope'?{scope:'/subscriptions/other'}:field==='cost'?{costScope:'/subscriptions/other'}:{}) };
    mockApi.mt.express.get.mockResolvedValue(attempt({state:'granting',accountId:field==='account'?'other':'a1',consentedTenantId:'tenant1',scope,preview:wrong}));
    render(<MantineProvider><ExpressConnectFlow target={{accountId:'a1'}} initialAttemptId="ea1"/></MantineProvider>);
    await screen.findByText('The resource scope changed');
    expect(screen.getByRole('button',{name:'Confirm and grant Azure access'})).toBeDisabled();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });
  it('does not start authorization if the original account cannot be loaded', async () => {
    mockApi.mt.accounts.mockResolvedValue([]);
    render(<MantineProvider><ExpressConnectFlow target={{accountId:'a1'}}/></MantineProvider>);
    await screen.findByText(/original Azure account could not be loaded/);
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
  });
  it('an absent authorization URL offers a NEW authorization only as the explicit second choice, preserving the original account ID', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt());
    mockApi.mt.express.start.mockResolvedValue(attempt({attemptId:'ea2',authorizationUrl:'https://login.microsoftonline.com/authorize'}));
    render(<MantineProvider><ExpressConnectFlow target={{accountId:'a1'}} initialAttemptId="ea1"/></MantineProvider>);
    await screen.findByRole('button',{name:'Start a new authorization'});
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button',{name:'Start a new authorization'}));
    await screen.findByRole('link',{name:'Continue to Microsoft'});
    expect(mockApi.mt.express.start).toHaveBeenCalledExactlyOnceWith({accountId:'a1'});
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });
  it('a sponsor cannot reconcile a guest-owned partial grant', async () => {
    mockApi.mt.express.start.mockResolvedValue(attempt({state:'partial',handoffId:'guest-handoff',preview,retryable:true,operation:{status:'partial',journal}}));
    ui(); await screen.findByText(/Your page is read-only/);
    expect(screen.queryByRole('button',{name:'Reconcile and retry the same grant'})).toBeNull();
    expect(screen.queryByRole('button',{name:'Read available subscriptions'})).toBeNull();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });
});


describe('MS-CONNECT-REMEDIATION W2/W4 (2026-10-04): no dead ends after an interruption', () => {
  it('continues the SAME setup when its Microsoft link was lost, instead of opening a new one', async () => {
    // jsdom cannot leave the page; a same-document address proves the browser was sent to the re-issued link.
    mockApi.mt.express.get.mockResolvedValue(attempt({accountId:'',pendingAccount:{name:'Test connection'}}));
    mockApi.mt.express.reauthorize.mockResolvedValue(attempt({authorizationUrl:'#reissued-for-ea1'}));
    render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByRole('button',{name:'Continue to Microsoft'}));
    await waitFor(() => expect(window.location.hash).toBe('#reissued-for-ea1'));
    expect(mockApi.mt.express.reauthorize).toHaveBeenCalledExactlyOnceWith('ea1');
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
    window.location.hash = '';
  });

  it('offers Finish setup for a stopped grant whose window closed, and opens one linked setup', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({state:'partial',accountId:'',pendingAccount:{name:'Test connection'},consentedTenantId:'tenant1',
      failureReason:'expired',preview,retryable:false,resumable:true,operation:{status:'partial',journal}}));
    mockApi.mt.express.resumeSetup.mockResolvedValue(attempt({attemptId:'ea2',accountId:'',resumeOf:'ea1',
      authorizationUrl:'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize'}));
    render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByRole('button',{name:'Finish setup'}));
    expect(await screen.findByRole('link',{name:'Continue to Microsoft'})).toHaveAttribute('href','https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize');
    expect(mockApi.mt.express.resumeSetup).toHaveBeenCalledExactlyOnceWith('ea1');
    expect(screen.queryByRole('button',{name:'Restart authorization for this connection'})).toBeNull();
    expect(screen.getByText('Previous attempt and recorded progress')).toBeInTheDocument();
    expect(mockApi.mt.express.start).not.toHaveBeenCalled();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });

  it('prefers retrying inside the open window over Finish setup', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({state:'partial',preview,retryable:true,resumable:true,operation:{status:'partial',journal}}));
    render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
    await screen.findByRole('button',{name:'Reconcile and retry the same grant'});
    expect(screen.queryByRole('button',{name:'Finish setup'})).toBeNull();
  });

  it('shows the recorded progress after a refused grant click, not the stale pre-click screen', async () => {
    mockApi.mt.express.get.mockResolvedValueOnce(attempt({state:'granting',preview}))
      .mockResolvedValueOnce(attempt({state:'partial',preview,failureReason:'assignment-refused',retryable:false,resumable:true,operation:{status:'partial',journal}}));
    mockApi.mt.express.grant.mockRejectedValue(new Error('Azure refused the assignment'));
    render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection'}} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByRole('button',{name:'Confirm and grant Azure access'}));
    expect(await screen.findByText('Azure refused the assignment')).toBeInTheDocument();
    expect(await screen.findByRole('button',{name:'Finish setup'})).toBeInTheDocument();
    expect(screen.getByText('Recorded permission progress')).toBeInTheDocument();
  });

  it('keeps the directory it was given when a restart is requested without one', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({accountId:'',pendingAccount:{name:'Test connection'}}));
    mockApi.mt.express.start.mockResolvedValue(attempt({attemptId:'ea2',authorizationUrl:'https://login.microsoftonline.com/x'}));
    render(<MantineProvider><ExpressConnectFlow target={{name:'Test connection',tenantId:'contoso.example'}} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByRole('button',{name:'Start a new authorization'}));
    expect(mockApi.mt.express.start).toHaveBeenCalledExactlyOnceWith({name:'Test connection',tenantId:'contoso.example'});
  });
});

describe('GRANT-1 W5 (2026-10-08): the review, the scope choice, provider registration and results', () => {
  const refusal = 'This connection grants machine access inside one resource group only. An account connected to a whole subscription keeps its earlier, smaller role; to use the current permissions, connect again and choose a resource group.';
  const withProviders = (providerRegistration: NonNullable<DiscoveryResultV1['providerRegistration']>, over: Partial<DiscoveryResultV1> = {}): DiscoveryResultV1 =>
    ({ ...discovery(SUB), providerRegistration, ...over });

  it('offers resource groups only — never the whole subscription', async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValue({ ...discovery(SUB), visibleResourceGroups: ['production', 'staging'] });
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    const options = (await screen.findAllByRole('option')).map(option => option.textContent);
    expect(options).toEqual(['production', 'staging']);
    expect(screen.queryByRole('option', { name: /whole subscription/i })).toBeNull();
    expect(screen.getByLabelText('Machine access scope', { selector: 'input' })).toHaveAttribute('placeholder', 'Choose a resource group');
  });

  it("shows the server's resource-group-only refusal as is", async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValue(discovery(SUB));
    mockApi.mt.express.chooseScope.mockRejectedValue(new Error(refusal));
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    await user.click(await screen.findByRole('option', { name: 'production' }));
    expect(await screen.findByText(refusal)).toBeVisible();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });

  it('re-authorizing a whole-subscription account shows the same refusal instead of a review', async () => {
    mockApi.mt.accounts.mockResolvedValue([{ id: 'a1', cloud: 'azure', source: 'express-app', azureTenantId: 'tenant1', subscriptionId: SUB, scopeRg: null }]);
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting', suggestedScope: `/subscriptions/${SUB}` }));
    mockApi.mt.express.discover.mockResolvedValue(discovery(SUB));
    mockApi.mt.express.chooseScope.mockRejectedValue(new Error(refusal));
    render(<MantineProvider><ExpressConnectFlow target={{ accountId: 'a1' }}/></MantineProvider>);
    expect(await screen.findByText(refusal)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
  });

  it('a pre-GRANT-1 (v2) review renders without crashing but cannot be confirmed', async () => {
    const v2 = { v: 2 as const, tenantId: 'tenant1', clientId: 'app1', scope, costScope: `/subscriptions/${SUB}`,
      machineActions: ['Microsoft.Compute/virtualMachines/read'], costActions: ['Microsoft.CostManagement/query/read'], digest: 'old-digest' };
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granting', scope, preview: v2 }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Test connection' }} initialAttemptId="ea1"/></MantineProvider>);
    expect(await screen.findByText('This review is out of date — read available subscriptions again to review the current permissions.')).toBeVisible();
    expect(screen.getByText(`Machine access: ${scope}`)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm and grant Azure access' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Read available subscriptions' })).toBeEnabled();
    expect(mockApi.mt.express.grant).not.toHaveBeenCalled();
  });

  it('the provider advisory explains and never disables the confirm button', async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValue(withProviders([
      { namespace: 'Microsoft.Compute', observedState: 'Registered', mayRegister: 'no' },
      { namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' },
    ]));
    mockApi.mt.express.chooseScope.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    await user.click(await screen.findByRole('option', { name: 'production' }));
    expect(await screen.findByText('Microsoft.Network is not registered and your Microsoft account may not register it: the roles will still be granted; an Owner or Contributor on the subscription can usually finish the registration in the Azure portal; this app then notices it on its next account check.')).toBeVisible();
    expect(screen.queryByText(/Microsoft\.Compute is not registered/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeEnabled();
  });

  it('an unknown register right is said, and still does not disable the confirm button', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granting', suggestedScope: scope }));
    mockApi.mt.express.discover.mockResolvedValue(withProviders([{ namespace: 'Microsoft.Network', observedState: 'unreadable', mayRegister: 'unknown' }],
      { grantPermissionStatus: 'unknown', signerCanAssignRoles: false }));
    mockApi.mt.express.chooseScope.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    expect(await screen.findByText('Could not check whether you may register Microsoft.Network.')).toBeVisible();
    expect(screen.queryByText(/is not registered/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeEnabled();
  });

  it('a granted result shows one line per provider from the contract sentence', async () => {
    const providers = [
      { namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'Registered' as const, outcome: 'registered' as const, dispatch: 'none' as const, observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' as const },
      { namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered' as const, outcome: 'refused-forbidden' as const, dispatch: 'sent' as const, observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' as const },
    ];
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granted', scope, preview, evidence: { v: 1, roleDefinitionId: 'r', assignmentId: 'a', scope, verifiedAt: '2026-10-08T10:00:00Z', providers } }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    for (const p of providers) expect(await screen.findByText(providerResultLine(p))).toBeVisible();
  });

  it('provider steps are listed apart from the role checkpoints in the recorded steps', async () => {
    const providerJournal = [
      { kind: 'provider-registration' as const, subscriptionId: SUB, namespace: 'Microsoft.Network', observedState: 'NotRegistered' as const, observedAt: '2026-10-08T10:00:00Z',
        observedBy: 'administrator' as const, dispatch: 'none' as const, outcome: 'not-registered' as const, at: '2026-10-08T10:00:00Z' },
      { kind: 'provider-registration' as const, subscriptionId: SUB, namespace: 'Microsoft.Network', observedState: 'NotRegistered' as const, observedAt: '2026-10-08T10:00:01Z',
        observedBy: 'administrator' as const, dispatch: 'sent-outcome-unknown' as const, outcome: 'unknown' as const, at: '2026-10-08T10:00:01Z' },
    ];
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'partial', preview, retryable: false, operation: { status: 'partial', journal, providerJournal } }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    await userEvent.click(await screen.findByText('Recorded permission steps'));
    expect(screen.getAllByRole('group', { name: /^Permission checkpoint/ })).toHaveLength(journal.length);
    expect(screen.getAllByRole('group', { name: /^Provider step/ })).toHaveLength(2);
    expect(screen.getByRole('group', { name: 'Provider step 2' })).toHaveTextContent('Microsoft.Network: a register request may have been sent; the outcome is unknown.');
    expect(screen.getByText(`${journal.length} checkpoints retained. Cancellation cannot undo a completed Azure write. Existing roles are reconciled before a retry; shared roles are not deleted.`)).toBeVisible();
  });

  it('a superseded setup says a connection for the target is already saved and nothing else is needed', async () => {
    expect(expressFailureMessage('superseded')).toBe('A connection for the same Azure subscription and resource group is already saved. Nothing else is needed for this attempt.');
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'recovery-required', failureReason: 'superseded', preview, retryable: false, resumable: false, operation: { status: 'recovery-required', journal } }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    expect(await screen.findByText('Already connected')).toBeVisible();
    expect(screen.getByText(/is already saved\. Nothing else is needed for this attempt\./)).toBeVisible();
    expect(screen.getByText('A connection for the same target is already saved. These steps are kept for reference.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Confirm and grant Azure access|Reconcile and retry the same grant/ })).toBeNull();
  });

  it('a TAKEN-OVER setup never says it is done: it says the other setup may have finished and offers Finish setup', async () => {
    expect(expressFailureMessage('taken-over', true)).toBe('Another setup for the same Azure subscription and resource group took over after this one ran out of time. If it finished, the connection is saved and nothing else is needed; otherwise use Finish setup.');
    expect(expressFailureMessage('taken-over')).toBe('Another setup for the same Azure subscription and resource group took over after this one ran out of time. If it finished, the connection is saved; otherwise start the permission review again.');
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'recovery-required', failureReason: 'taken-over', preview, retryable: false, resumable: true, operation: { status: 'recovery-required', journal } }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    expect(await screen.findByText('Another setup took over')).toBeVisible();
    expect(screen.getByText(/otherwise use Finish setup\./)).toBeVisible();
    expect(screen.getByRole('button', { name: /Finish setup/ })).toBeVisible();
    expect(screen.queryByText('Already connected')).toBeNull();
  });

  it('an empty resource-group list says to create one for this app; a list says to pick a group holding only its machines', async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValueOnce({ ...discovery(SUB), visibleResourceGroups: [] }).mockResolvedValueOnce(discovery(SUB));
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    expect(await screen.findByText('This connection needs a resource group of its own. Create an empty resource group for this app in the Azure portal, then read subscriptions again.')).toBeVisible();
    expect(screen.queryByLabelText('Machine access scope')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Read available subscriptions' }));
    expect(await screen.findByText('Choose a resource group that holds only this app’s machines.')).toBeVisible();
    expect(screen.queryByText(/needs a resource group of its own/)).toBeNull();
  });

  it('says why subscription-level role rights are needed, for both the refused and the unknown answer', async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValueOnce({ ...discovery(SUB), signerCanAssignRoles: false, grantPermissionStatus: 'admin-required' })
      .mockResolvedValueOnce({ ...discovery(SUB), signerCanAssignRoles: false, grantPermissionStatus: 'unknown' });
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    expect(await screen.findByText('Your Microsoft account cannot create and assign the required roles at subscription scope (the read-only subscription role is assigned there). Create a link below for an Azure administrator to finish.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Read available subscriptions' }));
    expect(await screen.findByText('Azure has not confirmed permission to create and assign the required roles at subscription scope (the read-only subscription role is assigned there). An administrator may need to finish this step.')).toBeVisible();
  });

  it('a timed-out setup points at Finish setup when it is offered, and at a new review otherwise', () => {
    expect(expressFailureMessage('timed-out', true)).toBe('This setup ran out of time before its next Azure change; nothing further was started. Use Finish setup to complete it.');
    expect(expressFailureMessage('timed-out')).toBe('This setup ran out of time before its next Azure change; nothing further was started. Start the permission review again.');
  });
});

describe('round 5 (codex 5W1) — messages name an action the reader has; discovery advice ends with the grant', () => {
  // Compile-time exhaustiveness: a new failure reason must be added here, so its guest wording gets checked.
  const REASONS: Record<NonNullable<ExpressConnectAttemptV1['failureReason']>, true> = {
    'azure-directory-required': true, 'consent-declined': true, 'no-role-assignment-right': true, 'role-definition-rejected': true,
    'assignment-refused': true, 'grant-identity-mismatch': true, 'provider-unavailable': true, expired: true, superseded: true,
    'taken-over': true, 'timed-out': true, 'name-taken': true, 'names-not-ready': true,
  };
  const OWNER_ONLY = /Finish setup|start (?:a new|the permission review|again)|Start again|Restart|Start a new|Choose the directory|reconnect|Create a link/i;
  it.each([...Object.keys(REASONS), 'admin-rights-missing', null])('5W1-B3: the guest wording for %s names only what the guest can do', reason => {
    const guest = (expressFailureMessage as (r: string | null, f?: boolean, a?: 'owner' | 'guest') => string)(reason, false, 'guest');
    expect(guest).not.toMatch(OWNER_ONLY);
    expect(guest).toMatch(/ask the person who sent you this link|nothing else is needed/i);
  });
  it('a setup stopped because an older version may still reach the database tells the owner to restart, then to finish', () => {
    expect(expressFailureMessage('names-not-ready', true)).toBe('IdleZero could not check that every part of it is up to date, so this setup stopped before its next step. Restart IdleZero with its current version, then use Finish setup.');
    expect(expressFailureMessage('names-not-ready')).toMatch(/Restart IdleZero with its current version, then start again\.$/);
  });
  it('5W1-B3: the owner wording is unchanged by the audience', () => {
    expect(expressFailureMessage('timed-out', true)).toBe('This setup ran out of time before its next Azure change; nothing further was started. Use Finish setup to complete it.');
    expect(expressFailureMessage('expired')).toBe('This connection attempt expired. Start a new attempt.');
  });

  it('5W1-B2: the owner flow shows the retained-roles disclosure exactly once (from the shared body)', async () => {
    mockApi.mt.express.get.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
    render(<MantineProvider><ExpressConnectFlow target={{ name: 'Personal' }} initialAttemptId="ea1"/></MantineProvider>);
    await screen.findByText('Review the Azure permissions this connection grants');
    expect(screen.getAllByText('Previously granted roles and assignments are retained; this application identity may also serve other connections.')).toHaveLength(1);
  });

  it('5W1-N4: the discovery advisory and permission notice disappear once the grant is saved', async () => {
    const user = userEvent.setup();
    mockApi.mt.express.start.mockResolvedValue(attempt({ state: 'granting' }));
    mockApi.mt.express.discover.mockResolvedValue({ ...discovery(SUB), signerCanAssignRoles: false, grantPermissionStatus: 'unknown',
      providerRegistration: [{ namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' }] });
    mockApi.mt.express.chooseScope.mockResolvedValue(attempt({ state: 'granting', scope, preview }));
    mockApi.mt.express.grant.mockResolvedValue(attempt({ state: 'granted', scope, preview, evidence: { v: 1, roleDefinitionId: 'r', assignmentId: 'a', scope, verifiedAt: '2026-10-08T10:00:00Z',
      providers: [{ namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered', outcome: 'refused-forbidden', dispatch: 'sent', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' }] } }));
    ui();
    await user.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    await user.click(await screen.findByRole('option', { name: 'production' }));
    expect(await screen.findByText(/the roles will still be granted/)).toBeVisible();
    expect(screen.getByText(/Azure has not confirmed permission/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Confirm and grant Azure access' }));
    expect(await screen.findByRole('group', { name: 'Azure resource provider results' })).toBeVisible();
    expect(screen.queryByText(/the roles will still be granted/)).toBeNull();
    expect(screen.queryByText(/Azure has not confirmed permission/)).toBeNull();
  });
});
