import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderWithMock } from '../test-utils';
import { SaasShell } from './SaasShell';
import { parseLocation } from '../lib/routes';

// UI redesign wave 5: the observe screen became part of the one Existing machines page (the `governance` view). An old
// link to it must still open that page.
beforeEach(() => { localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { localStorage.clear(); window.history.replaceState({}, '', '/'); });

describe('the former observe screen', () => {
  it('parses /observe and ?view=observe as the Existing machines view, flagged legacy so the URL is rewritten', () => {
    expect(parseLocation('/observe', '')).toEqual({ view: 'governance', settingsTab: 'policies', entityId: null, legacy: true });
    expect(parseLocation('/', '?view=observe')).toEqual({ view: 'governance', settingsTab: 'policies', entityId: null, legacy: true });
    expect(parseLocation('/observe/extra', '').view).toBeNull();
  });

  it('an old /observe link opens Existing machines, as one page without a tab row, at /governance', async () => {
    window.history.replaceState({}, '', '/observe');
    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Existing machines' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/governance');
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Existing machines' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('tablist', { name: 'Section pages' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Refresh AWS data' })).toBeInTheDocument();
  });
});
