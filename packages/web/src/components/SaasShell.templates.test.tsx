import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { parseLocation, viewToPath } from '../lib/routes';
import { SaasShell } from './SaasShell';
import { openFullFormWhenShown } from './create/test-helpers';

// REQ-BOX-TEMPLATE reachability END TO END on the real mock: the Templates entry in the shell, its deep link, and the
// hand-off "Start again" → New machine prefilled (and a plain visit to New machine afterwards is NOT prefilled).

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); window.history.replaceState({}, '', '/'); });

describe('Templates in the shell', () => {
  it('has its own path (/templates ↔ the view), and a deep link lands on the screen', async () => {
    expect(viewToPath('templates')).toBe('/templates');
    expect(parseLocation('/templates', '')).toMatchObject({ view: 'templates', entityId: null });
    window.history.replaceState({}, '', '/templates');
    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByText('Saved settings you can start again as a fresh machine.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Templates' })).toHaveAttribute('aria-selected', 'true');
  });

  it('the Machines section offers Templates as a tab, and a click opens the screen', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    await userEvent.click(within(nav).getByRole('button', { name: 'Machines' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Templates' }));
    expect(await screen.findByText('Saved settings you can start again as a fresh machine.')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/templates');
  });

  it('a member (operator) reaches Templates and sees no Start again', async () => {
    window.history.replaceState({}, '', '/templates');
    renderWithMock(<SaasShell role="operator" />, 'operator');
    expect(await screen.findByRole('region', { name: 'Template build-box' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull();
  });

  it('Start again opens New machine prefilled from THAT template; a later plain visit to New machine is not prefilled', async () => {
    window.history.replaceState({}, '', '/templates');
    renderWithMock(<SaasShell role="org-admin" />);
    const card = within(await screen.findByRole('region', { name: 'Template build-box' }));
    await userEvent.click(card.getByRole('button', { name: 'Start again' }));
    expect(await screen.findByText('Started from template build-box')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New machine' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText(/box name/i)).toHaveValue('build-box-2'));
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    sessionStorage.clear(); // (an unfinished form is kept as a DRAFT and would come back — that is the draft's job, not the template's)
    await userEvent.click(within(nav).getByRole('button', { name: 'Machines' }));
    await userEvent.click(within(nav).getByRole('button', { name: 'New machine' }));
    await openFullFormWhenShown(); // UI-P1-003 W6: a plain New machine opens on the guided wizard; the form is one click away
    expect(await screen.findByLabelText(/box name/i)).toHaveValue('');
    expect(screen.queryByText(/Started from template/)).toBeNull();
  });
});
