import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { SaasShell } from './SaasShell';

// The Assistant page (UI-P1-003 wave 8, approved Mock 2 `aiM2()`) on the real mock layer: the seeded chats, one
// conversation with its "Records read", a question that appends its answer, rename and delete, the role filter, and the
// Events tab.

beforeEach(() => { localStorage.clear(); window.history.replaceState({}, '', '/assistant'); });
afterEach(() => { localStorage.clear(); window.history.replaceState({}, '', '/'); });

const chats = async () => screen.findByRole('navigation', { name: 'Your chats' });

describe('Assistant page', () => {
  it('lists the seeded chats newest first and opens one with its answers, records read and action button', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Assistant' })).toBeInTheDocument();
    const list = await chats();
    await waitFor(() => expect(within(list).getAllByRole('button').map((b) => b.querySelector('p')?.textContent)).toEqual([
      'Why did spot-blocked not start?', 'Why did the cost go up this month?', 'Which machine should I use for my project?',
    ]));
    await userEvent.click(within(list).getByRole('button', { name: /Why did spot-blocked not start\?/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Why did spot-blocked not start?' })).toBeInTheDocument();
    const log = screen.getByRole('log', { name: 'Conversation' });
    expect(await within(log).findByText(/spot price for this size in East US is above the maximum price/)).toBeInTheDocument();
    expect(within(log).getAllByText('Records read (3)')).toHaveLength(2);
    expect(within(log).getByText('Azure activity log (live) · spot-blocked — read live with your organisation’s Azure account')).toBeInTheDocument();
    expect(within(log).getByText('Organisation audit')).toBeInTheDocument(); // the admin may read it
    expect(within(log).getByRole('button', { name: 'Try another size…' })).toBeInTheDocument();
    expect(screen.getByText('38 of 200 questions this month')).toBeInTheDocument();
  });

  it('a question appends the question and the answer with its records, lists the new chat first and counts it', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await chats();
    await userEvent.type(await screen.findByRole('textbox', { name: 'Your question' }), 'What happened today?{Enter}');
    const log = screen.getByRole('log', { name: 'Conversation' });
    expect(await within(log).findByText(/In the last 24 hours: one eviction/)).toBeInTheDocument();
    expect(within(log).getByText('What happened today?')).toBeInTheDocument();
    expect(within(log).getByText('Records read (1)')).toBeInTheDocument();
    expect(within(log).getByText('Notifications')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'What happened today?' })).toBeInTheDocument();
    const first = within(await chats()).getAllByRole('button')[0];
    expect(first).toHaveTextContent('What happened today?');
    expect(first).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('39 of 200 questions this month')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue('');
  });

  it('rename and delete a chat from its ⋯ menu (delete asks first)', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await userEvent.click(within(await chats()).getByRole('button', { name: /Why did spot-blocked not start\?/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Chat options' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Price limit');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Price limit' })).toBeInTheDocument();
    expect(within(await chats()).getByRole('button', { name: /Price limit/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete chat' }));
    await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Your chats' })).queryByRole('button', { name: /Price limit/ })).toBeNull());
    expect(screen.getByRole('heading', { level: 2, name: 'New chat' })).toBeInTheDocument();
  });

  it('an operator sees "not read: your role does not see this" and the answers hidden after a role change', async () => {
    renderWithMock(<SaasShell role="operator" />, 'operator');
    const list = await chats();
    const cost = await within(list).findByRole('button', { name: /Why did the cost go up this month\?/ });
    expect(cost).toHaveTextContent('Answer hidden for your current role');
    await userEvent.click(cost);
    expect(await screen.findByText('Some earlier answers are hidden because your role changed.')).toBeInTheDocument();

    await userEvent.click(within(list).getByRole('button', { name: /Why did spot-blocked not start\?/ }));
    expect(await screen.findByText('Organisation audit — not read: your role does not see this')).toBeInTheDocument();
  });

  it('at the monthly limit the usage line says so and Send is off', async () => {
    renderWithMock(<SaasShell role="org-admin" />, 'admin', 'assistant-limit');
    await chats();
    expect(await screen.findByText(/200 of 200 questions this month — the limit is reached/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('the Events tab lists recent events, each with "Ask the assistant" opening the drawer about that machine', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await chats();
    await userEvent.click(screen.getByRole('tab', { name: 'Events' }));
    const ask = await screen.findAllByRole('button', { name: 'Ask the assistant about spot-recovering' });
    // UI-F-007: rows are titled by machine (or "Organisation"), with the category as a separate label — never "A machine".
    expect(screen.queryByText('A machine')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Ask the assistant about Organisation' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Ask the assistant about Budget' })).toBeNull();
    expect(screen.getAllByText('Eviction').length).toBeGreaterThan(0);
    await userEvent.click(ask[0]);
    const drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(within(drawer).getByText('Topic: spot-recovering')).toBeInTheDocument();
  });

  it('with the assistant turned off the page says so and offers nothing to ask', async () => {
    renderWithMock(<SaasShell role="org-admin" />, 'admin', 'assistant-off');
    expect(await screen.findByText('The assistant is turned off')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Your question' })).toBeNull();
  });
});
