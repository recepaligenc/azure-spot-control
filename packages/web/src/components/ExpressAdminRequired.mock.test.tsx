import { expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { SaasAccounts } from './SaasAccounts';
import { ExpressHandoffPage } from './ExpressHandoffPage';

// R7W-B3 (codex round 7W): the named mock scenario 'admin-required' reaches a signer who cannot create and assign roles
// on BOTH approval surfaces, through the same dispatcher the running prototype uses — Confirm is disabled with the reason
// written for whoever is reading.

it('owner flow: the review shows why, Confirm is disabled, and the administrator link is the way forward', async () => {
  window.history.replaceState({}, '', '/accounts?attempt=ea-review-demo');
  try {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'admin-required');
    expect(await screen.findByText(/Your Microsoft account cannot create and assign the required roles at subscription scope/, undefined, { timeout: 5000 })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Confirm and grant Azure access' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create a link for another Azure administrator' })).toBeEnabled();
  } finally { window.history.replaceState({}, '', '/accounts'); }
});

it('administrator page: after sign-in and discovery, Confirm is disabled and the guest is told what they can do', async () => {
  window.history.replaceState({}, '', '/express-handoff');
  try {
    renderWithMock(<ExpressHandoffPage />, 'admin', 'admin-required');
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Microsoft sign-in' }, { timeout: 5000 }));
    await userEvent.click(await screen.findByRole('button', { name: 'Read subscriptions' }, { timeout: 5000 }));
    await userEvent.click(await screen.findByLabelText('Machine access scope', { selector: 'input' }, { timeout: 5000 }));
    await userEvent.click(await screen.findByRole('option', { name: 'rg-dev' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm Azure role grants' }, { timeout: 5000 });
    expect(confirm).toBeDisabled();
    const reason = screen.getByText(/cannot create and assign the required roles at subscription scope/);
    expect(reason).toHaveTextContent(/ask the person who sent you this link/i);
    expect(within(document.body).queryByText(/Create a link below/)).toBeNull();
  } finally { window.history.replaceState({}, '', '/accounts'); }
});
