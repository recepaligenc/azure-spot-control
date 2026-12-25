import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { AzureInteractiveConnectPanel } from './AzureInteractiveConnectPanel';
import { api } from '../api';
import type { AzureInteractiveDiscoveryV1 } from '@idlezero/contracts';

vi.mock('../api', () => ({ api: { azureInteractive: {
  status: vi.fn(), start: vi.fn(), groups: vi.fn(), selectDirectory: vi.fn(), cancelDiscovery: vi.fn(), disconnect: vi.fn(),
} } }));
const first = '11111111-2222-3333-4444-555555555555';
const second = '22222222-3333-4444-5555-666666666666';
const id = 'a'.repeat(48);
const attempt = 'b'.repeat(48);
const pending = (changes: Partial<AzureInteractiveDiscoveryV1> = {}): AzureInteractiveDiscoveryV1 => ({
  id, metricAttemptId: attempt, expiresAt: new Date(Date.now() + 600_000).toISOString(),
  directories: [{ id: first, name: 'Personal projects' }, { id: second, name: 'Team resources' }], ...changes,
});
const status = (rows: AzureInteractiveDiscoveryV1[] = []) => ({ enabled: true, connections: [], discovery: { configured: true, pending: rows } });
const renderPanel = () => render(<MantineProvider><AzureInteractiveConnectPanel /></MantineProvider>);
const selectReturn = (value: string = id) => window.history.replaceState({}, '', `/accounts?azure_connection=directory-selection-required&azure_discovery_id=${value}`);
beforeEach(() => {
  vi.resetAllMocks(); sessionStorage.clear(); window.history.replaceState({}, '', '/accounts');
  vi.mocked(api.azureInteractive.status).mockResolvedValue(status());
  vi.mocked(api.azureInteractive.start).mockRejectedValue(new Error('Microsoft navigation paused'));
  vi.mocked(api.azureInteractive.selectDirectory).mockRejectedValue(new Error('Directory navigation paused'));
  vi.mocked(api.azureInteractive.cancelDiscovery).mockResolvedValue({ cancelled: true });
});

describe('automatic Azure discovery wizard', () => {
  it('starts first-time discovery without an account-type or directory field', async () => {
    const user = userEvent.setup(); renderPanel();
    await screen.findByText('Connect Azure in three steps');
    expect(screen.queryByRole('textbox', { name: /directory/i })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('Microsoft navigation paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.stringMatching(/^[0-9a-f]{48}$/));
  });

  it('replaces an old recovery URL with the updated flow, without silently posting', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    const user = userEvent.setup(); renderPanel();
    await screen.findByText('Automatic Azure discovery is ready');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('link', { name: /Azure Portal/ })).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft and discover Azure' }));
    await screen.findByText('Microsoft navigation paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.any(String));
    expect(window.location.search).toBe('');
  });

  it('does not turn another account’s unchosen directory history into an explicit automatic-discovery target', async () => {
    window.history.replaceState({}, '', '/accounts?azure_connection=directory-required');
    vi.mocked(api.azureInteractive.status).mockResolvedValue({ ...status(), directoryHistory: { available: true, directories: [{ id: first, name: 'Previous account directory' }] } });
    const user = userEvent.setup(); renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Connect Microsoft and discover Azure' }));
    await screen.findByText('Microsoft navigation paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.any(String));
    expect(screen.queryByRole('textbox', { name: 'Azure directory' })).toBeNull();
  });

  it('uses only the exact actor-owned discovery returned in the callback', async () => {
    selectReturn();
    vi.mocked(api.azureInteractive.status).mockResolvedValue(status([pending({ id: 'c'.repeat(48), directories: [{ id: second, name: 'Wrong tab' }] }), pending()]));
    const user = userEvent.setup(); renderPanel();
    await screen.findByText('Choose your Azure directory');
    expect(screen.queryByRole('textbox', { name: /domain or ID/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue to Azure resources' })).toBeDisabled();
    await user.click(screen.getByRole('textbox', { name: 'Azure directory' }));
    expect(screen.queryByText('Wrong tab')).toBeNull();
    await user.click(screen.getByRole('option', { name: 'Team resources' }));
    expect(api.azureInteractive.selectDirectory).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue to Azure resources' }));
    await screen.findByText('Directory navigation paused');
    expect(api.azureInteractive.selectDirectory).toHaveBeenCalledWith(id, second);
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });

  it.each(['missing', 'expired', 'ambiguous'] as const)('does not replace a %s selection with another attempt', async kind => {
    selectReturn(kind === 'missing' ? 'd'.repeat(48) : id);
    let rows = [pending()];
    if (kind === 'expired') rows = [pending({ expiresAt: new Date(Date.now() - 1).toISOString() }), pending({ id: 'c'.repeat(48) })];
    if (kind === 'ambiguous') { window.history.replaceState({}, '', '/accounts?azure_connection=directory-selection-required'); rows.push(pending({ id: 'c'.repeat(48) })); }
    vi.mocked(api.azureInteractive.status).mockResolvedValue(status(rows)); renderPanel();
    await screen.findByText('This Azure directory selection expired or is no longer available. Start a new Microsoft connection.');
    expect(screen.queryByText('Choose your Azure directory')).toBeNull();
    expect(api.azureInteractive.selectDirectory).not.toHaveBeenCalled();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
  });

  it('cancels only the selected discovery and returns to connection entry', async () => {
    selectReturn(); vi.mocked(api.azureInteractive.status).mockResolvedValue(status([pending()]));
    const user = userEvent.setup(); renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Cancel connection' }));
    await screen.findByRole('button', { name: 'Connect Microsoft' });
    expect(api.azureInteractive.cancelDiscovery).toHaveBeenCalledWith(id);
    expect(api.azureInteractive.disconnect).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
    expect(screen.queryByText('Choose your Azure directory')).toBeNull();
  });

  it('retains the selection after cancellation fails so cancellation can be retried', async () => {
    selectReturn(); vi.mocked(api.azureInteractive.status).mockResolvedValue(status([pending()]));
    vi.mocked(api.azureInteractive.cancelDiscovery).mockRejectedValueOnce(new Error('Cancellation failed'));
    const user = userEvent.setup(); renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Cancel connection' }));
    await screen.findByText('Cancellation failed');
    expect(screen.getByText('Choose your Azure directory')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel connection' }));
    await waitFor(() => expect(screen.queryByText('Choose your Azure directory')).toBeNull());
    expect(api.azureInteractive.cancelDiscovery).toHaveBeenCalledTimes(2);
  });

  it.each(['select', 'cancel'] as const)('recovers a terminal unavailable discovery from %s without waiting for local expiry', async action => {
    selectReturn(); vi.mocked(api.azureInteractive.status).mockResolvedValue(status([pending()]));
    const failure = Object.assign(new Error('Unavailable choice'), { status: 403, code: 'azure-discovery-unavailable' });
    vi.mocked(api.azureInteractive.selectDirectory).mockRejectedValue(failure);
    vi.mocked(api.azureInteractive.cancelDiscovery).mockRejectedValue(failure);
    const user = userEvent.setup(); renderPanel();
    await screen.findByText('Choose your Azure directory');
    if (action === 'select') {
      await user.click(screen.getByRole('textbox', { name: 'Azure directory' }));
      await user.click(screen.getByRole('option', { name: 'Personal projects' }));
    }
    await user.click(screen.getByRole('button', { name: action === 'select' ? 'Continue to Azure resources' : 'Cancel connection' }));
    await screen.findByText('This Azure directory selection is no longer available. Start a new Microsoft connection.');
    expect(screen.queryByText('Choose your Azure directory')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start a new Microsoft connection' })).toBeEnabled();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    expect(api.azureInteractive.disconnect).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
  });

  it.each(['discovery-empty', 'discovery-failed'] as const)('reports %s without a redirect loop or a fabricated connection', async outcome => {
    window.history.replaceState({}, '', `/accounts?azure_connection=${outcome}`); renderPanel();
    await screen.findByText(outcome === 'discovery-empty' ? /Microsoft authorization completed, but Azure returned no accessible/ : /Azure directory discovery could not finish/);
    expect(screen.queryByText('Your Azure connections')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(api.azureInteractive.start).not.toHaveBeenCalled();
    expect(api.azureInteractive.groups).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
  });

  it('keeps manual directory input behind an explicit advanced choice', async () => {
    const user = userEvent.setup(); renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Advanced directory options' }));
    const field = screen.getByRole('textbox', { name: /Azure directory domain or ID/ });
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
    await user.type(field, first);
    expect(screen.getByRole('button', { name: 'Connect Microsoft' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Use automatic Azure discovery' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Connect Microsoft' }));
    await screen.findByText('Microsoft navigation paused');
    expect(api.azureInteractive.start).toHaveBeenCalledWith(undefined, undefined, expect.any(String));
  });

  it('expires an open selector without posting an obsolete selection', async () => {
    selectReturn(); vi.mocked(api.azureInteractive.status).mockResolvedValue(status([pending({ expiresAt: new Date(Date.now() + 2000).toISOString() })]));
    renderPanel(); await screen.findByText('Choose your Azure directory');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2100)); });
    await screen.findByText('This Azure directory selection expired. Start a new Microsoft connection.');
    expect(api.azureInteractive.selectDirectory).not.toHaveBeenCalled();
  });
});
