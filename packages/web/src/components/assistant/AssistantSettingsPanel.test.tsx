import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { handle } from '@idlezero/web-mock';
import type { AssistantSettingsV1 } from '@idlezero/contracts';
import { ASSISTANT_SOURCES } from '@idlezero/contracts';
import { renderWithMock } from '../../test-utils';
import { SaasSettings } from '../SaasSettings';

// Settings → Assistant (UI-P1-003 wave 8, approved Mock 2 `set()` Asistan tab): org-admin only; turning it ON first shows
// what is sent to the AI provider and needs an explicit confirm; nothing is written until Save (PUT /mt/assistant/settings).

const saved = () => handle('GET', '/mt/assistant/settings', undefined).body as AssistantSettingsV1;

describe('Settings → Assistant', () => {
  it('turning it on shows the egress statement first; confirm + Save writes the switch, the sources, the limit and the retention', async () => {
    renderWithMock(<SaasSettings role="admin" initialTab="assistant" />, 'admin', 'assistant-off');
    const toggle = await screen.findByRole('switch', { name: /Assistant on for every member/ });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    const confirm = await screen.findByRole('dialog', { name: 'Turn the assistant on?' });
    expect(within(confirm).getByText(/sent to the AI provider to write the answer/)).toBeInTheDocument();
    expect(toggle).not.toBeChecked(); // not until the statement is confirmed
    await userEvent.click(within(confirm).getByRole('button', { name: 'I have read this — turn it on' }));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(saved().enabled).toBe(false); // …and not saved until Save

    await userEvent.click(screen.getByRole('checkbox', { name: 'Cost history' }));
    const limit = screen.getByRole('textbox', { name: 'Questions per month (whole organisation)' });
    await userEvent.clear(limit);
    await userEvent.type(limit, '50');
    const keep = screen.getByRole('textbox', { name: 'Keep chats for (days)' });
    await userEvent.clear(keep);
    await userEvent.type(keep, '30');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved()).toMatchObject({ enabled: true, monthlyQuestionLimit: 50, retentionDays: 30 }));
    expect(saved().sources).not.toContain('cost-history');
    expect(saved().sources).toHaveLength(ASSISTANT_SOURCES.length - 1); // every source but the one turned off
  });

  it('cancelling the statement leaves it off', async () => {
    renderWithMock(<SaasSettings role="admin" initialTab="assistant" />, 'admin', 'assistant-off');
    await userEvent.click(await screen.findByRole('switch', { name: /Assistant on for every member/ }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Turn the assistant on?' })).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: /Assistant on for every member/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('the tab is org-admin only', async () => {
    renderWithMock(<SaasSettings role="operator" initialTab="assistant" />, 'operator');
    expect(await screen.findByRole('tab', { name: 'SSH Keys' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Assistant' })).toBeNull();
  });
});
