import { expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { SaasAccounts } from './SaasAccounts';

// 5W2-B2 (codex round 5): the demo review → grant → verification step on MOCK data, through the same dispatcher the
// running prototype uses. Before the fix the demo grant saved no account, so the wizard could never reach its check.
it('confirms the demo review and reaches the access check with the provider results', async () => {
  window.history.replaceState({}, '', '/accounts?attempt=ea-review-demo');
  try {
    renderWithMock(<SaasAccounts role="admin" />, 'admin', 'provider-refused');
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and grant Azure access' }, { timeout: 5000 }));
    expect(await screen.findByText(/The reviewed permissions were saved/, undefined, { timeout: 5000 })).toBeVisible();
    const results = await screen.findByRole('group', { name: 'Azure resource provider results' });
    expect(within(results).getByText(/^Microsoft\.Network: registration was refused/)).toBeVisible();
    expect(await screen.findByRole('button', { name: /Continue/ }, { timeout: 5000 })).toBeEnabled();
  } finally { window.history.replaceState({}, '', '/accounts'); }
});
