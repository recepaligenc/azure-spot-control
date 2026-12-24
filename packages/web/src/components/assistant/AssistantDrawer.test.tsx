import { afterEach, beforeEach, describe, expect, it, type Mock } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../../test-utils';
import { SaasShell } from '../SaasShell';

/**
 * The assistant reachable from every screen (UI-P1-003 wave 8, BUILD-PLAN acceptance 10 / Codex R1–R4) on the real mock
 * layer: the machine page pre-fills its machine, a removed topic sends no machine id, the chat and the draft survive
 * close → navigate → reopen, "Full screen" opens the same chat, keyboard-only use with Esc returning focus, the entry point
 * at 760 / 761 px, and no entry point at all while the assistant is off.
 */

const originalMatchMedia = window.matchMedia;
/** jsdom has no layout: answer width media queries for a pretend viewport `w` px wide (reduced motion stays on). */
function setWidth(w: number) {
  window.matchMedia = ((query: string) => {
    const px = (m: RegExpExecArray) => Number(m[1]) * (m[2] === 'em' ? 16 : 1);
    const max = /max-width:\s*([\d.]+)(px|em)/.exec(query);
    const min = /min-width:\s*([\d.]+)(px|em)/.exec(query);
    const matches = /prefers-reduced-motion:\s*reduce/.test(query) || (max ? w <= px(max) : false) || (min ? w >= px(min) : false);
    return { matches, media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false };
  }) as typeof window.matchMedia;
}

beforeEach(() => { localStorage.clear(); setWidth(1280); });
afterEach(() => { window.matchMedia = originalMatchMedia; localStorage.clear(); window.history.replaceState({}, '', '/'); });

const whyBox = () => screen.findByRole('region', { name: 'Why is it in this state?' });
const topBar = () => within(screen.getByRole('banner')).getByRole('button', { name: 'Ask the assistant' });
const askBodies = () => (global.fetch as unknown as Mock).mock.calls
  .filter(([url]) => String(url).includes('/mt/assistant/ask'))
  .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
const openSection = async (name: string) =>
  userEvent.click(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name }));

describe('Assistant drawer', () => {
  it('opened from the machine page pre-fills that machine; removing the topic before sending sends no machine id', async () => {
    window.history.replaceState({}, '', '/boxes/vm2');
    renderWithMock(<SaasShell role="org-admin" />);
    await userEvent.click(within(await whyBox()).getByRole('button', { name: 'Ask the assistant' }));
    const drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(drawer).toHaveAttribute('aria-modal', 'false'); // wide: a side panel, the page stays usable
    expect(within(drawer).getByText('Topic: spot-recovering')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Remove topic' }));
    expect(within(drawer).getByText('Topic: general')).toBeInTheDocument();
    await userEvent.type(within(drawer).getByRole('textbox', { name: 'Your question' }), 'Is everything fine?{Enter}');
    expect(await within(drawer).findByText(/In the last 24 hours: one eviction/)).toBeInTheDocument();
    expect(askBodies()).toEqual([{ topic: null, text: 'Is everything fine?' }]);
    expect(JSON.stringify(askBodies())).not.toContain('vm2');
  });

  it('a starter asks it at once about the machine; the chat and an unsent draft survive close → navigate → reopen', async () => {
    window.history.replaceState({}, '', '/boxes/vm2');
    renderWithMock(<SaasShell role="org-admin" />);
    await userEvent.click(within(await whyBox()).getByRole('button', { name: 'Ask the assistant' }));
    let drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    await userEvent.click(within(drawer).getByRole('button', { name: 'Why is it in this state?' }));
    expect(await within(drawer).findByText(/spot-recovering is asleep/)).toBeInTheDocument();
    expect(askBodies()[0]).toEqual({ topic: { kind: 'vm', vmId: 'vm2' }, text: 'Why is it in this state?' });
    await userEvent.type(within(drawer).getByRole('textbox', { name: 'Your question' }), 'and the disk?');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Close (Esc)' }));
    expect(screen.queryByRole('dialog', { name: 'Assistant' })).toBeNull();

    await openSection('Cost');
    expect(await screen.findByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    await userEvent.click(topBar());
    drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(within(drawer).getByText(/spot-recovering is asleep/)).toBeInTheDocument();
    expect(within(drawer).getByRole('textbox', { name: 'Your question' })).toHaveValue('and the disk?');
    expect(within(drawer).getByText('Topic: spot-recovering')).toBeInTheDocument(); // a sent chat keeps its topic
  });

  it('a pending first question appears in the list at once, and "Full screen" opens the same chat on the Assistant page', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    await userEvent.click(topBar());
    const drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(within(drawer).getByText('Topic: Overview')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'What should I look at today?' }));
    expect(await within(drawer).findByText(/In the last 24 hours/)).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Full screen' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Assistant' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/assistant');
    expect(screen.queryByRole('dialog', { name: 'Assistant' })).toBeNull();
    // The page heading (h1) is the shell's; the Assistant page itself loads on its first visit (UI-F-002), so wait for it.
    expect(await screen.findByRole('heading', { level: 2, name: 'What should I look at today?' })).toBeInTheDocument();
    const chats = await screen.findByRole('navigation', { name: 'Your chats' });
    await waitFor(() => expect(within(chats).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'true'));
    expect(within(chats).getAllByRole('button')[0]).toHaveTextContent('What should I look at today?');
    // On the Assistant page the entry button starts a new empty chat instead of opening the drawer (Codex R4).
    await userEvent.click(topBar());
    expect(screen.getByRole('heading', { level: 2, name: 'New chat' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Assistant' })).toBeNull();
  });

  it('keyboard only: open, remove the topic, pick a starter, Esc closes and focus returns to the opener', async () => {
    const user = userEvent.setup();
    renderWithMock(<SaasShell role="org-admin" />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    const opener = topBar();
    act(() => opener.focus());
    await user.keyboard('{Enter}');
    const drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    await waitFor(() => expect(drawer).toHaveFocus()); // focus moves into the panel
    const tabTo = async (name: string) => {
      for (let i = 0; i < 40 && document.activeElement?.getAttribute('aria-label') !== name && document.activeElement?.textContent !== name; i += 1) await user.tab();
      expect(document.activeElement).toBe(within(drawer).getByRole('button', { name }));
    };
    await tabTo('Remove topic');
    await user.keyboard('{Enter}');
    expect(within(drawer).getByText('Topic: general')).toBeInTheDocument();
    await tabTo('What should I look at today?');
    await user.keyboard('{Enter}');
    expect(await within(drawer).findByText(/In the last 24 hours/)).toBeInTheDocument();
    expect(askBodies()).toEqual([{ topic: null, text: 'What should I look at today?' }]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Assistant' })).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('keyboard only: a recent chat opens on the Assistant page', async () => {
    const user = userEvent.setup();
    renderWithMock(<SaasShell role="org-admin" />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    act(() => topBar().focus());
    await user.keyboard('{Enter}');
    const drawer = await screen.findByRole('dialog', { name: 'Assistant' });
    const recent = await within(drawer).findByRole('button', { name: /Why did the cost go up this month\?/ });
    for (let i = 0; i < 25 && document.activeElement !== recent; i += 1) await user.tab();
    expect(recent).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { level: 2, name: 'Why did the cost go up this month?' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/assistant');
  });
});

describe('Assistant entry points', () => {
  it('761 px: the top-bar button, no floating button', async () => {
    setWidth(761);
    renderWithMock(<SaasShell role="org-admin" />);
    await waitFor(() => expect(topBar()).toBeInTheDocument());
    expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Ask the assistant' })).toBeNull();
  });

  it('760 px: a floating button opens a full-screen modal (background inert); Esc closes it without losing the draft', async () => {
    setWidth(760);
    renderWithMock(<SaasShell role="org-admin" />);
    const fab = await within(screen.getByRole('main')).findByRole('button', { name: 'Ask the assistant' });
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: 'Ask the assistant' })).toBeNull();
    await userEvent.click(fab);
    const dialog = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(document.querySelector('[data-assistant-inert-root]')).toHaveAttribute('inert');
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Your question' }), 'half a question');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Assistant' })).toBeNull());
    expect(document.querySelector('[data-assistant-inert-root]')).not.toHaveAttribute('inert');
    await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: 'Ask the assistant' }));
    expect(within(await screen.findByRole('dialog', { name: 'Assistant' })).getByRole('textbox', { name: 'Your question' })).toHaveValue('half a question');
  });

  it('with the assistant turned off there is no entry point anywhere: top bar, floating button, "why" box, sidebar', async () => {
    window.history.replaceState({}, '', '/boxes/vm2');
    const view = renderWithMock(<SaasShell role="org-admin" />, 'admin', 'assistant-off');
    const why = await whyBox();
    await waitFor(() => expect((global.fetch as unknown as Mock).mock.calls.some(([url]) => String(url).includes('/mt/assistant/status'))).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryAllByRole('button', { name: 'Ask the assistant' })).toHaveLength(0);
    expect(within(why).queryByRole('button', { name: 'Ask the assistant' })).toBeNull();
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).queryByRole('button', { name: 'Assistant' })).toBeNull();
    view.unmount();

    setWidth(760);
    renderWithMock(<SaasShell role="org-admin" />, 'admin', 'assistant-off');
    await screen.findByRole('main');
    await waitFor(() => expect((global.fetch as unknown as Mock).mock.calls.some(([url]) => String(url).includes('/mt/assistant/status'))).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryAllByRole('button', { name: 'Ask the assistant' })).toHaveLength(0);
  });

  it('with it on, the sidebar has the Assistant entry and the machine page has "Ask the assistant" in its "why" box', async () => {
    window.history.replaceState({}, '', '/boxes/vm2');
    renderWithMock(<SaasShell role="operator" />, 'operator');
    expect(await within(await whyBox()).findByRole('button', { name: 'Ask the assistant' })).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Assistant' })).toBeInTheDocument();
  });
});
