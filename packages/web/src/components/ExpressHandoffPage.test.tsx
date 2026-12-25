import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ExpressHandoffPage } from './ExpressHandoffPage';
import { providerResultLine, type DiscoveryResultV1, type ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { previewV3 } from '../test/expressPreview';

const SUB = '11111111-2222-3333-4444-555555555555', scope = `/subscriptions/${SUB}/resourceGroups/production`;
const attempt = (over: Partial<ExpressConnectAttemptV1> = {}): ExpressConnectAttemptV1 => ({
  v: 2, attemptId: 'ea1', orgId: 'o1', accountId: 'a1', state: 'granting', pendingExchange: null,
  failureReason: null, handoffId: 'hf1', evidence: null, consentedTenantId: 'tenant1', startedAt: '2026-09-26T00:00:00Z', updatedAt: '2026-09-26T00:00:00Z', ...over,
});
const preview = previewV3({ tenantId: 'tenant1', clientId: 'app1', scope, costScope: `/subscriptions/${SUB}`, digest: 'confirmed-preview-digest' });
const discovery = (subscriptionId = ''): DiscoveryResultV1 => ({ v: 1, subscriptionId, visibleResourceGroups: subscriptionId ? ['production'] : [], signerCanAssignRoles: true,
  observedAt: '2026-09-26T00:00:00Z', subscriptions: [{ subscriptionId: SUB, displayName: 'My Azure subscription' }] });
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1#handoff=one-time-secret');
  fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const ui = () => render(<MantineProvider><ExpressHandoffPage /></MantineProvider>);

it('shows an empty-journal mismatch without claiming completed Azure writes', async () => {
  fetchMock.mockResolvedValue(json(attempt({state:'partial',failureReason:'grant-identity-mismatch',retryable:true,preview,operation:{status:'partial',journal:[]}})));
  ui();
  expect(await screen.findByText(/The saved connection or an Azure role assignment no longer matches/)).toBeVisible();
  // 5W1-B3: the guest is sent to the person who started the connection (they hold the app's controls), support named.
  expect(screen.getByText(/Ask the person who sent you this link to review it in the app; if the Azure assignment differs, they can ask application support to reconcile it/)).toBeVisible();
  expect(screen.getByText(/No steps have been recorded/)).toBeVisible();
  expect(screen.queryByText('Azure changes were recorded')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('an expired saved guest attempt asks the sponsor for a new link without granting or creating an app attempt', async () => {
  fetchMock.mockResolvedValue(json(attempt({state:'abandoned',failureReason:'expired',retryable:false,preview,operation:{status:'partial',journal:[]}})));
  ui();
  expect(await screen.findByText(/Ask the connection owner for a new link/)).toBeVisible();
  expect(screen.queryByRole('button',{name:'Confirm Azure role grants'})).toBeNull();
  expect(screen.queryByRole('button',{name:'Restart authorization for this connection'})).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toContain('/handoff/redeem');
});

it('removes stale grant controls when the guest authorization becomes unavailable during a grant', async () => {
  fetchMock.mockResolvedValueOnce(json(attempt({state:'partial',retryable:true,preview,operation:{status:'partial',journal:[]}})))
    .mockResolvedValueOnce(json({message:'secret-provider-detail'},403));
  ui();
  await userEvent.click(await screen.findByRole('button',{name:'Confirm Azure role grants'}));
  await screen.findByText('Administrator authorization unavailable');
  expect(screen.queryByRole('button',{name:'Confirm Azure role grants'})).toBeNull();
  expect(screen.getByText(/No steps have been recorded/)).toBeVisible();
  expect(screen.queryByText(/secret-provider-detail/)).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('removes the fragment before a single StrictMode redemption and never creates product login', async () => {
  const stored = vi.spyOn(Storage.prototype, 'setItem');
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    expect(window.location.hash).toBe(''); expect(url).not.toContain('one-time-secret');
    expect(init).toMatchObject({ credentials: 'include', method: 'POST', headers: { 'X-Express-Handoff': '1' } });
    expect(JSON.parse(init.body as string)).toEqual({ orgId: 'o1', attemptId: 'ea1', token: 'one-time-secret' });
    return json(attempt({ state: 'awaiting-admin-consent', authorizationUrl: 'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize?response_type=code&code_challenge=pkce' }));
  });
  render(<StrictMode><MantineProvider><ExpressHandoffPage /></MantineProvider></StrictMode>);
  expect(await screen.findByRole('link', { name: 'Authorize this Azure directory' })).toHaveAttribute('href', expect.stringContaining('response_type=code'));
  expect(fetchMock).toHaveBeenCalledTimes(1); expect(fetchMock.mock.calls[0][0]).toBe('/api/mt/express/handoff/redeem');
  expect(screen.getByText(/does not create an application account or organization membership/)).toBeInTheDocument();
  expect(JSON.stringify(stored.mock.calls)).not.toContain('one-time-secret');
});

it('reload restores only the guest cookie session and never resends the consumed bearer', async () => {
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
  fetchMock.mockResolvedValue(json(attempt())); ui();
  await screen.findByRole('button', { name: 'Read subscriptions' });
  expect(fetchMock).toHaveBeenCalledWith('/api/mt/express/handoff/session', expect.objectContaining({ method: 'GET', credentials: 'include', body: undefined }));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('discovers a real choice, reviews both scopes and grants only the current confirmed preview digest', async () => {
  const user = userEvent.setup();
  fetchMock.mockResolvedValueOnce(json(attempt())).mockResolvedValueOnce(json(discovery())).mockResolvedValueOnce(json(discovery(SUB)))
    .mockResolvedValueOnce(json(attempt({ preview, scope }))).mockResolvedValueOnce(json(attempt({ state: 'granted', preview, scope })));
  ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
  expect(fetchMock.mock.calls[1][0]).toBe('/api/mt/express/handoff/discover');
  await user.click(await screen.findByLabelText('Azure subscription', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'My Azure subscription' }));
  expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ subscriptionId: SUB });
  await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'production' }));
  expect(fetchMock.mock.calls[3][0]).toBe('/api/mt/express/handoff/scope');
  expect(JSON.parse(fetchMock.mock.calls[3][1].body)).toEqual({ scope });
  await screen.findByText('Review the Azure permissions this connection grants');
  expect(screen.getByText('This covers the whole subscription My Azure subscription, including resources outside production.')).toBeInTheDocument();
  expect(screen.getByText('Application: app1')).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(4);
  await user.click(screen.getByRole('button', { name: 'Confirm Azure role grants' }));
  expect(fetchMock.mock.calls[4][0]).toBe('/api/mt/express/handoff/grant');
  expect(JSON.parse(fetchMock.mock.calls[4][1].body)).toEqual({ previewDigest: 'confirmed-preview-digest' });
  expect(await screen.findByText('Azure connected')).toBeInTheDocument();
  expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/api/mt/express/handoff/'))).toBe(true);
});

it('partial writes remain visible and are never labelled complete', async () => {
  fetchMock.mockResolvedValue(json(attempt({ state: 'partial', retryable: true, preview, operation: { status: 'partial', journal: [{ key: 'machine', scope, roleDefinitionId: 'r1', assignmentId: 'a1', principalId: 'p1', stage: 'assignment-written', ownership: 'created', at: '2026-09-26T00:00:00Z' }] } })));
  ui(); expect(await screen.findByText(/1 checkpoints are retained/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm Azure role grants' })).toBeInTheDocument();
  expect(screen.queryByText('Azure connected')).toBeNull(); expect(screen.getByText(/Existing permissions were not deleted/)).toBeInTheDocument();
});

it('removes the inherited preview after fresh administrator discovery until a new scope is reviewed', async () => {
  const user = userEvent.setup();
  fetchMock.mockResolvedValueOnce(json(attempt({preview,scope}))).mockResolvedValueOnce(json(discovery(SUB)))
    .mockResolvedValueOnce(json(attempt({preview:{...preview,digest:'fresh-preview'},scope})));
  ui(); await screen.findByRole('button',{name:'Confirm Azure role grants'});
  await user.click(screen.getByRole('button',{name:'Read subscriptions'}));
  expect(screen.queryByRole('button',{name:'Confirm Azure role grants'})).toBeNull();
  expect(screen.getByLabelText('Machine access scope',{selector:'input'})).toHaveValue('');
  await user.click(screen.getByLabelText('Machine access scope',{selector:'input'}));
  await user.click(await screen.findByRole('option',{name:'production'}));
  await screen.findByRole('button',{name:'Confirm Azure role grants'});
  expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/grant'))).toBe(false);
});

it('an expired guest session asks for a new link without echoing a provider/secret error body', async () => {
  fetchMock.mockResolvedValue(json({ message: 'secret-provider-token-detail' }, 403)); ui();
  expect(await screen.findByText(/Ask the connection owner for a new link/)).toBeInTheDocument();
  expect(screen.queryByText(/secret-provider-token-detail/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm Azure role grants' })).toBeNull();
});

it('a refused Microsoft return explains itself and lets the administrator authorize again (W2, 2026-10-04)', async () => {
  window.history.replaceState({}, '', '/express-handoff?result=refused');
  fetchMock.mockResolvedValueOnce(json(attempt({ state: 'awaiting-subscription-admin', pendingExchange: 'authorization-code' })))
    .mockResolvedValueOnce(json(attempt({ state: 'awaiting-subscription-admin', authorizationUrl: 'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize' })));
  ui();
  expect(await screen.findByText('Microsoft authorization was not accepted')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Authorize this Azure directory again' }));
  expect(await screen.findByRole('link', { name: 'Authorize this Azure directory' })).toHaveAttribute('href', 'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize');
  expect(String(fetchMock.mock.calls[0][0])).toContain('/handoff/session');
  expect(String(fetchMock.mock.calls[1][0])).toContain('/handoff/authorize');
  expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', headers: { 'X-Express-Handoff': '1' } });
});

it('a successful Microsoft return says what to do next and grants nothing by itself', async () => {
  window.history.replaceState({}, '', '/express-handoff?result=ready');
  fetchMock.mockResolvedValueOnce(json(attempt({ state: 'granting' })));
  ui();
  expect(await screen.findByText('Microsoft authorization completed')).toBeVisible();
  expect(screen.queryByText('Microsoft authorization was not accepted')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('a plain reload before authorizing is not a dead end: the page asks for a fresh Microsoft address (review F5)', async () => {
  window.history.replaceState({}, '', '/express-handoff');
  fetchMock.mockResolvedValueOnce(json(attempt({ state: 'awaiting-subscription-admin', pendingExchange: 'authorization-code' })))
    .mockResolvedValueOnce(json(attempt({ state: 'awaiting-subscription-admin', authorizationUrl: 'https://login.microsoftonline.com/tenant1/oauth2/v2.0/authorize' })));
  ui();
  await userEvent.click(await screen.findByRole('button', { name: 'Continue to Microsoft sign-in' }));
  expect(await screen.findByRole('link', { name: 'Authorize this Azure directory' })).toBeVisible();
  expect(screen.queryByText('Microsoft authorization was not accepted')).toBeNull();
  expect(String(fetchMock.mock.calls[1][0])).toContain('/handoff/authorize');
});

const REFUSAL = 'This connection grants machine access inside one resource group only. An account connected to a whole subscription keeps its earlier, smaller role; to use the current permissions, connect again and choose a resource group.';

it('GRANT-1: offers resource groups only, and passes the server’s resource-group-only refusal through as is', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
  fetchMock.mockResolvedValueOnce(json(attempt())).mockResolvedValueOnce(json(discovery(SUB)))
    .mockResolvedValueOnce(json({ statusCode: 400, message: REFUSAL }, 400));
  ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
  await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['production']);
  await user.click(screen.getByRole('option', { name: 'production' }));
  expect(await screen.findByText(REFUSAL)).toBeVisible();
});

it('GRANT-1: any other refusal on this public page keeps the generic text, never the server detail', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
  fetchMock.mockResolvedValueOnce(json(attempt())).mockResolvedValueOnce(json(discovery(SUB)))
    .mockResolvedValueOnce(json({ statusCode: 400, message: 'provider detail that must stay private' }, 400));
  ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
  await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'production' }));
  expect(await screen.findByText('Azure connection could not continue. Retry or ask the connection owner for a new link.')).toBeVisible();
  expect(screen.queryByText(/provider detail/)).toBeNull();
});

it('GRANT-1: a pre-GRANT-1 (v2) review still renders but cannot be confirmed', async () => {
  const v2 = { v: 2 as const, tenantId: 'tenant1', clientId: 'app1', scope, costScope: `/subscriptions/${SUB}`, machineActions: ['Microsoft.Compute/virtualMachines/read'], costActions: [], digest: 'old' };
  fetchMock.mockResolvedValue(json(attempt({ preview: v2, scope })));
  ui();
  expect(await screen.findByText('This review is out of date — read available subscriptions again to review the current permissions.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Confirm Azure role grants' })).toBeNull();
});

it('GRANT-1: the advisory shows beside discovery, the confirm button stays enabled, and the result lists each provider', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
  const providers = [{ namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered' as const, outcome: 'refused-forbidden' as const,
    dispatch: 'sent' as const, observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' as const }];
  fetchMock.mockResolvedValueOnce(json(attempt()))
    .mockResolvedValueOnce(json({ ...discovery(SUB), providerRegistration: [{ namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' }] }))
    .mockResolvedValueOnce(json(attempt({ preview, scope })))
    .mockResolvedValueOnce(json(attempt({ state: 'granted', preview, scope, evidence: { v: 1, roleDefinitionId: 'r', assignmentId: 'a', scope, verifiedAt: '2026-10-08T10:00:00Z', providers } })));
  ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
  expect(await screen.findByText(/Microsoft\.Network is not registered and your Microsoft account may not register it/)).toBeVisible();
  await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
  await user.click(await screen.findByRole('option', { name: 'production' }));
  const confirm = await screen.findByRole('button', { name: 'Confirm Azure role grants' });
  expect(confirm).toBeEnabled();
  await user.click(confirm);
  expect(await screen.findByText(providerResultLine(providers[0]))).toBeVisible();
});

it('GRANT-1: a superseded setup is not shown as incomplete', async () => {
  fetchMock.mockResolvedValue(json(attempt({ state: 'recovery-required', failureReason: 'superseded', preview, operation: { status: 'recovery-required', journal: [] } })));
  ui();
  expect(await screen.findByText('Already connected')).toBeVisible();
  expect(screen.queryByText('Permission setup is incomplete')).toBeNull();
});

it('GRANT-1: a taken-over setup IS still incomplete — the other setup may not have finished', async () => {
  fetchMock.mockResolvedValue(json(attempt({ state: 'recovery-required', failureReason: 'taken-over', preview, operation: { status: 'recovery-required', journal: [] } })));
  ui();
  expect(await screen.findByText('Another setup took over')).toBeVisible();
  expect(screen.getByText('Permission setup is incomplete')).toBeVisible();
});

it('GRANT-1: an empty resource-group list says to create one for this app, not an empty picker', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
  fetchMock.mockResolvedValueOnce(json(attempt())).mockResolvedValueOnce(json({ ...discovery(SUB), visibleResourceGroups: [] }));
  ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
  expect(await screen.findByText('This connection needs a resource group of its own. Create an empty resource group for this app in the Azure portal, then read subscriptions again.')).toBeVisible();
  expect(screen.queryByLabelText('Machine access scope')).toBeNull();
});

describe('round 5 (codex 5W1) — the guest page', () => {
  it('5W1-B1: a signer who cannot assign roles cannot press Confirm, and is told what they can do', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
    fetchMock.mockResolvedValueOnce(json(attempt()))
      .mockResolvedValueOnce(json({ ...discovery(SUB), signerCanAssignRoles: false, grantPermissionStatus: 'admin-required' }))
      .mockResolvedValueOnce(json(attempt({ preview, scope })));
    ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    await user.click(await screen.findByRole('option', { name: 'production' }));
    expect(await screen.findByRole('button', { name: 'Confirm Azure role grants' })).toBeDisabled();
    expect(screen.getByText(/cannot create and assign the required roles at subscription scope/)).toBeVisible();
    expect(screen.getByText(/Ask the person who sent you this link/)).toBeVisible();
    expect(screen.queryByText(/Create a link below/)).toBeNull();
  });

  it('5W1-B2: the guest review carries the retained-roles disclosure', async () => {
    fetchMock.mockResolvedValue(json(attempt({ preview, scope })));
    ui();
    expect(await screen.findByText('Previously granted roles and assignments are retained; this application identity may also serve other connections.')).toBeVisible();
  });

  it.each(['timed-out', 'taken-over', 'role-definition-rejected', 'consent-declined'] as const)('5W1-B3: a %s attempt tells the guest an action they have', async reason => {
    fetchMock.mockResolvedValue(json(attempt({ state: 'recovery-required', failureReason: reason, retryable: false, resumable: true, preview, operation: { status: 'recovery-required', journal: [] } })));
    ui();
    expect(await screen.findByText(/ask the person who sent you this link/i)).toBeVisible();
    expect(screen.queryByText(/Finish setup|start the permission review again|Start a new attempt|Start again/i)).toBeNull();
  });

  it('5W1-N4: once granted, the discovery advisory is gone and only the recorded results speak', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/express-handoff?org=o1&attempt=ea1');
    fetchMock.mockResolvedValueOnce(json(attempt()))
      .mockResolvedValueOnce(json({ ...discovery(SUB), providerRegistration: [{ namespace: 'Microsoft.Network', observedState: 'NotRegistered', mayRegister: 'no' }] }))
      .mockResolvedValueOnce(json(attempt({ preview, scope })))
      .mockResolvedValueOnce(json(attempt({ state: 'granted', preview, scope, evidence: { v: 1, roleDefinitionId: 'r', assignmentId: 'a', scope, verifiedAt: '2026-10-08T10:00:00Z',
        providers: [{ namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered', outcome: 'refused-forbidden', dispatch: 'sent', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator' }] } })));
    ui(); await user.click(await screen.findByRole('button', { name: 'Read subscriptions' }));
    expect(await screen.findByText(/the roles will still be granted/)).toBeVisible();
    await user.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }));
    await user.click(await screen.findByRole('option', { name: 'production' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm Azure role grants' }));
    expect(await screen.findByRole('group', { name: 'Azure resource provider results' })).toBeVisible();
    expect(screen.queryByText(/the roles will still be granted/)).toBeNull();
  });
});
