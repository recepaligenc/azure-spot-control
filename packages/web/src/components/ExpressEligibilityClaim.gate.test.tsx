import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ConnectAccountWizard } from './ConnectAccountWizard';
import { api } from '../api';
import type { MtAccount } from '../api';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';

vi.mock('../api', () => ({ api: { mt: { express: { availability: vi.fn(), start: vi.fn(), directories: vi.fn() }, vms: { list: vi.fn() } } } }));
const tenant = '11111111-2222-3333-4444-555555555555';
const attempt: ExpressConnectAttemptV1 = {
  v: 2, attemptId: 'ea1', orgId: 'o1', accountId: 'a1', state: 'awaiting-admin-consent', pendingExchange: 'authorization-code',
  failureReason: null, handoffId: null, evidence: null, consentedTenantId: null,
  startedAt: '2026-09-26T00:00:00.000Z', updatedAt: '2026-09-26T00:00:00.000Z',
  authorizationUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?response_type=code`,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.mt.express.availability).mockResolvedValue({ready:true,reason:'ready'});
  vi.mocked(api.mt.express.directories).mockResolvedValue([]);
  vi.mocked(api.mt.express.start).mockResolvedValue(attempt);
  vi.mocked(api.mt.vms.list).mockResolvedValue([]);
});

async function openExpress() {
  const user = userEvent.setup();
  render(<MantineProvider><ConnectAccountWizard opened onClose={vi.fn()} onChanged={vi.fn()} /></MantineProvider>);
  expect(screen.queryByText(/accepts only work or school accounts|administers no directory|can never finish/i)).toBeNull();
  expect(screen.getByText(/Microsoft handles account selection/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Connect with Microsoft sign-in — approve permissions, no secret to paste' }));
  await user.type(screen.getByRole('textbox', { name: 'Name for this account' }), 'My Azure');
  return user;
}

describe('Express entry uses automatic Microsoft account selection', () => {
  it('an existing projected Express account opens Manage without starting a new authorization attempt', async () => {
    const managing: MtAccount = {
      id: 'existing-account', cloud: 'azure', name: 'Existing Azure', source: 'express-app',
      subscriptionId: tenant, identity: 'Express application', health: 'healthy', healthDetail: 'Ready', tier: 'power',
    };
    render(<MantineProvider><ConnectAccountWizard opened managing={managing} onClose={vi.fn()} onChanged={vi.fn()} /></MantineProvider>);
    expect(await screen.findByRole('button', { name: 'Verify access' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect with Microsoft sign-in — approve permissions, no secret to paste' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
    expect(api.mt.express.start).not.toHaveBeenCalled();
    expect(api.mt.express.directories).not.toHaveBeenCalled();
  });

  it('starts with the name alone, without asking users to classify their Microsoft account', async () => {
    const user = await openExpress();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Azure directory domain or ID' })).toBeNull();
    const continueButton = screen.getByRole('button', { name: 'Continue to Microsoft' });
    expect(continueButton).toBeEnabled();
    await user.click(continueButton);
    expect(await screen.findByRole('link', { name: 'Continue to Microsoft' })).toHaveAttribute('href', attempt.authorizationUrl);
    expect(api.mt.express.start).toHaveBeenCalledWith({ name: 'My Azure' });
  });

  it.each(['person@contoso.com', 'https://contoso.onmicrosoft.com', 'common'])('does not interpret %s as an Azure directory', async directory => {
    const user = await openExpress();
    await user.click(screen.getByText('Choose an Azure directory (optional)'));
    await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), directory);
    expect(screen.getByRole('button', { name: 'Continue to Microsoft' })).toBeDisabled();
    expect(api.mt.express.start).not.toHaveBeenCalled();
  });

  it.each([undefined, 'guest.onmicrosoft.com'])('accepts an optional guest directory (%s)', async directory => {
    const user = await openExpress();
    if (directory) await user.click(screen.getByText('Choose an Azure directory (optional)'));
    if (directory) await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), directory);
    await user.click(screen.getByRole('button', { name: 'Continue to Microsoft' }));
    await screen.findByRole('link', { name: 'Continue to Microsoft' });
    expect(api.mt.express.start).toHaveBeenCalledWith({ name: 'My Azure', ...(directory ? { tenantId: directory } : {}) });
  });

  it('uses a previously connected directory without asking users to classify their account', async () => {
    vi.mocked(api.mt.express.directories).mockResolvedValue([{ tenantId: tenant, grantedAt: '2026-09-26T00:00:00.000Z', verified: true }]);
    const user = await openExpress();
    await user.click(await screen.findByRole('textbox', { name: 'Directory' }));
    await user.click(await screen.findByRole('option', { name: new RegExp(tenant) }));
    expect(screen.queryByRole('textbox', { name: 'Azure directory domain or ID' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue to Microsoft' }));
    await screen.findByRole('link', { name: 'Continue to Microsoft' });
    expect(api.mt.express.start).toHaveBeenCalledWith({ name: 'My Azure', tenantId: tenant });
  });

  it('leaves an unconfigured Express start blocked without fabricating a Microsoft authorization link', async () => {
    vi.mocked(api.mt.express.start).mockRejectedValue(new Error('Express is unconfigured; an operator must configure client credentials and explicit HTTPS callback URIs'));
    const user = await openExpress();
    await user.click(screen.getByText('Choose an Azure directory (optional)'));
    await user.type(screen.getByRole('textbox', { name: 'Azure directory domain or ID' }), 'contoso.onmicrosoft.com');
    await user.click(screen.getByRole('button', { name: 'Continue to Microsoft' }));
    await waitFor(() => expect(screen.getByText(/Express is unconfigured/)).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: 'Continue to Microsoft' })).toBeNull();
  });
});
