import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithMock } from '../test-utils';
import { SaasShell } from './SaasShell';

// The redesigned navigation shell (UI redesign 2026-12, wave 1) on the real mock layer: sections in the sidebar, the
// active section's screens as tabs (Azure and AWS side by side — there is no cloud switch), and the remembered desktop
// rail.

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); window.history.replaceState({}, '', '/'); });

const nav = () => screen.getByRole('navigation', { name: 'Primary' });
const openSection = async (name: string) => {
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Primary' })).getByRole('button', { name }));
};

describe('sections and tabs', () => {
  it('clicking a section shows its tabs, and clicking a tab navigates (the URL path changes)', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await openSection('Settings');
    // The page h1 is the SECTION name; the open tab is the selected tab (the approved Mock 2 `ttl(m, …)`).
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Settings & policies' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.pathname).toBe('/settings');
    expect(within(nav()).getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    const tabs = within(screen.getByRole('tablist', { name: 'Section pages' })).getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Settings & policies', 'Members & invites', 'Roles & RBAC', 'Subscription & seats', 'Activity log']);

    await userEvent.click(screen.getByRole('tab', { name: 'Activity log' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Activity log' })).toHaveAttribute('aria-selected', 'true'));
    expect(window.location.pathname).toBe('/activity');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('/ Settings / Activity log')).toBeInTheDocument();
  });

  it('the header bell opens Notifications, which belongs to no section', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications' }));
    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/notifications');
    expect(screen.queryByRole('tablist', { name: 'Section pages' })).toBeNull();
  });
});

describe('the home page (UI redesign wave 2)', () => {
  it('"/" opens the Overview as the first sidebar entry, and the old "/?cloud=aws" link lands on the machines list filtered to AWS', async () => {
    const first = renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(within(nav()).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(window.location.pathname).toBe('/');
    expect(await screen.findByRole('heading', { name: 'Spot status (last 30 days)' })).toBeInTheDocument();
    first.unmount();

    window.history.replaceState({}, '', '/?cloud=aws');
    renderWithMock(<SaasShell role="org-admin" />);
    // UI redesign wave 3: AWS machines are rows of the merged list, so the old AWS list link opens it filtered to AWS.
    expect(await screen.findByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText(/No connected AWS accounts/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^AWS \d+$/ })).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.pathname).toBe('/boxes');
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
  });
});

describe('the desktop rail', () => {
  const realMatchMedia = window.matchMedia;
  afterEach(() => { window.matchMedia = realMatchMedia; });

  it('the rail toggle collapses the sidebar to labelled icons and the choice is remembered in localStorage', async () => {
    // A desktop width: the rail applies at Mantine's `sm` breakpoint and up (below it the navbar is the mobile drawer).
    window.matchMedia = ((query: string) => ({
      ...realMatchMedia(query),
      matches: /min-width/.test(query) || /prefers-reduced-motion:\s*reduce/.test(query),
    })) as typeof window.matchMedia;

    const first = renderWithMock(<SaasShell role="org-admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Collapse sidebar to icons' }));
    expect(localStorage.getItem('idlezero.navRail')).toBe('1');
    const overview = within(nav()).getByRole('button', { name: 'Overview' }); // home ('/') is the Overview
    expect(overview.textContent).toBe(''); // icon only — its name comes from aria-label (and a tooltip)
    expect(overview).toHaveAttribute('aria-current', 'page');
    first.unmount();

    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument(); // remembered
    await userEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(localStorage.getItem('idlezero.navRail')).toBe('0');
    expect(within(nav()).getByRole('button', { name: 'Overview' }).textContent).toBe('Overview');
  });
});

describe('Azure and AWS in one place (no cloud switch)', () => {
  it('there is no cloud switch; the AWS screens are tabs of the same sections and set ?cloud=aws', async () => {
    renderWithMock(<SaasShell role="org-admin" />);
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    expect(screen.queryByRole('radiogroup', { name: 'Cloud' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Cloud' })).toBeNull();
    // the Assistant entry appears once its status says it is on (the mock default; UI-P1-003 wave 8)
    await waitFor(() => expect(within(nav()).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Overview', 'Machines', 'Existing machines', 'New machine', 'Cost', 'Cloud accounts', 'Assistant', 'Settings',
    ]));

    await openSection('Cost');
    // UI redesign wave 5: the Cost section opens on its Overview tab; the page h1 is the SECTION name, and the header
    // breadcrumb names both
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.pathname).toBe('/cost');
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    expect(screen.getByText('/ Cost / Overview')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'AWS tagged cost' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'AWS tagged cost' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    expect(screen.getByText('/ Cost / AWS tagged cost')).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('cloud')).toBe('aws');
    expect(within(nav()).getByRole('button', { name: 'Cost' })).toHaveAttribute('aria-current', 'page');
    // the sidebar is the same list on an AWS screen
    expect(within(nav()).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Overview', 'Machines', 'Existing machines', 'New machine', 'Cost', 'Cloud accounts', 'Assistant', 'Settings',
    ]);

    await userEvent.click(screen.getByRole('tab', { name: 'Budgets' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Budgets' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Budgets' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
  });

  it('the header bell opened from an AWS screen returns the workspace to Azure', async () => {
    // AWS accounts are rows of the one Accounts list since wave 7 (no AWS workspace there), so the AWS screen here is the
    // Cost section's "AWS tagged cost" tab.
    window.history.replaceState({}, '', '/cost?cloud=aws');
    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'AWS tagged cost' })).toHaveAttribute('aria-selected', 'true');
    expect(new URLSearchParams(window.location.search).get('cloud')).toBe('aws');
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
  });
});

describe('AWS reachability in a REAL (non-mock) build', () => {
  // Project rule (CLAUDE.md, 2026-07-19): a screen is not done until its persona can navigate to it in a real build.
  // The owner rejected the Azure | AWS cloud switch: AWS is reached through the same sections, as tabs.
  beforeEach(() => { vi.stubGlobal('__MOCK__', false); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('an admin opens Machines → the merged list, finds the AWS machines in it, and an AWS VM detail opens under it', async () => {
    window.history.replaceState({}, '', '/create');
    const first = renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'New machine' })).toBeInTheDocument();
    expect(within(nav()).getByRole('button', { name: 'New machine' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('tablist', { name: 'Section pages' })).toBeNull(); // a single-screen section has no tabs

    await openSection('Machines');
    expect(await screen.findByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'AWS virtual machines' })).toBeNull(); // no separate AWS tab since wave 3
    // The AWS machines are one filter of the same list (UI redesign wave 3).
    await userEvent.click(await screen.findByRole('button', { name: /^AWS \d+$/ }));
    expect(await screen.findByText(/No connected AWS accounts/)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/boxes'); // the boxes list's own path (home is the Overview)
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
    expect(within(nav()).getByRole('button', { name: 'Machines' })).toHaveAttribute('aria-current', 'page');
    first.unmount();

    // An AWS VM's detail keeps its refresh-safe link and opens under the merged list's tab.
    window.history.replaceState({}, '', `/boxes/${encodeURIComponent(JSON.stringify({ connectionId: 'cc-gone', resourceId: 'arn:vm' }))}?cloud=aws`);
    renderWithMock(<SaasShell role="org-admin" />);
    expect(await screen.findByText(/unavailable in the current organization/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(within(nav()).getByRole('button', { name: 'Machines' })).toHaveAttribute('aria-current', 'page');
    expect(new URLSearchParams(window.location.search).get('cloud')).toBe('aws');
  });
});
