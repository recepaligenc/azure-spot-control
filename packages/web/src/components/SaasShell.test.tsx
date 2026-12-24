import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// The shell mounts the cross-page SaasAlertsBanner (useQuery → api.mt.alerts). Mock it to a quiet fleet (no
// alerts) so the banner renders NOTHING and the shell/routing assertions below are unaffected by it.
vi.mock('../api', () => ({
  api: {
    cloudConnections: { list: vi.fn().mockResolvedValue([]), readiness: vi.fn().mockResolvedValue({ aws: { configured: false, reason: 'vendor-unconfigured' }, gcp: { configured: false, reason: 'issuer-unconfigured' } }) },
    mt: {
      vms: { list: vi.fn().mockResolvedValue([]), start: vi.fn(), stop: vi.fn() },
      // The shell reads the Assistant's status to decide its entry points (UI-P1-003 wave 8); OFF here, so the nav is unchanged.
      assistant: { status: vi.fn().mockResolvedValue({ enabled: false, usage: { month: '2026-07', used: 0, limit: 0 }, egressStatement: '' }) },
      // The Cloud accounts section opens on its one Accounts list (Azure and AWS): no accounts.
      accounts: vi.fn().mockResolvedValue([]),
      // LIFE-1 W6 cards on the Boxes page (org-admin): nothing to show
      boxOperations: { list: async () => [] },
      disks: { kept: async () => ({ disks: [], unavailable: [] }) },
      alerts: vi.fn().mockResolvedValue({ asOf: '2026-07-01T00:00:00Z', alerts: [], notCovered: [] }),
      // Added 2026-08-25 with the drawer tests: choosing a destination MOUNTS that screen, so the mock has to cover
      // it. Picking a destination whose screen needs no data would have dodged the error instead of the point.
      activity: vi.fn().mockResolvedValue([]),
      // The drawer test's destination is now the Settings SECTION, whose first screen loads the org settings. A load
      // that never settles keeps that screen in its loading state, so no async update can outlive the test.
      settings: vi.fn(() => new Promise(() => {})),
    },
  },
}));
// navigation now PERSISTS the view in the URL (refresh-keeps-view); reset it between tests
afterEach(() => window.history.replaceState({}, '', '/'));
import { AuthContext } from '../auth';
import { api } from '../api';
import { SaasShell } from './SaasShell';

// The header now renders <UserMenu/> which reads useAuth — provide a signed-in context so the shell mounts.
const authValue = {
  user: { username: 'admin', role: 'admin' },
  ready: true,
  login: async () => {},
  logout: async () => {},
  ssoAvailable: false,
  ssoLogin: () => {},
} as React.ComponentProps<typeof AuthContext.Provider>['value'];

function renderShell(role = 'admin') {
  // respectReducedMotion + the setup.ts reduced-motion matchMedia mock resolves Mantine Transitions SYNCHRONOUSLY,
  // so no transition timer can outlive teardown (the prior bare <MantineProvider> left the VmDetail-class timer flake here).
  // A QueryClientProvider is required now the shell mounts the SaasAlertsBanner (a useQuery consumer).
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={authValue}>
          <SaasShell role={role} />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

// These tests start on the boxes list (`/boxes`; the home URL opens the Overview since UI redesign wave 2) → SaasBoxes
// mounts and runs `api.mt.vms.list().then(setLoad)` (mocked to []). EVERY test
// must AWAIT that load settling (the "No boxes yet" empty state) BEFORE it ends, else the .then(setState) resolves AFTER
// jsdom tears down → an intermittent post-teardown "window is not defined" async flake. This helper makes that explicit.
async function renderShellLoaded(role = 'admin') {
  window.history.replaceState({}, '', '/boxes');
  const r = renderShell(role);
  await screen.findByText('No boxes yet in this workspace.'); // SaasBoxes finished loading (list → []) → no pending async
  return r;
}

describe('SaasShell (new SaaS app shell — sidebar + routing)', () => {
  it('routes the AWS tabs to the AWS screens and the real connection form, preserving URL history', async () => {
    vi.mocked(api.cloudConnections.readiness).mockResolvedValueOnce({ aws: { configured: true, reason: null }, gcp: { configured: false, reason: 'issuer-unconfigured' } });
    await renderShellLoaded('org-admin');
    const user = userEvent.setup();
    // No cloud switch: the Machines section's ONE list holds the AWS VMs (UI redesign wave 3), and the Cloud accounts
    // section's ONE accounts list opens the AWS connection form from its "Connect AWS account" (UI redesign wave 7).
    expect(screen.getByRole('heading', { level: 1, name: 'Machines' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'AWS virtual machines' })).toBeNull();
    expect(await screen.findByText(/No connected AWS accounts/)).toBeVisible(); // the AWS part of the same list
    await user.click(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Cloud accounts' }));
    await user.click(await screen.findByRole('button', { name: 'Connect AWS account' }));
    expect(await screen.findByRole('heading', { name: 'AWS connections' })).toBeVisible();
    expect(window.location.pathname).toBe('/accounts');
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
    // No Azure create operation inside the AWS screen.
    expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Create box' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Other connection methods' })).toBeNull();
    await user.type(screen.getByLabelText('Connection name'), 'AWS Frankfurt');
    await user.type(screen.getByLabelText('AWS account ID'), '123456789012');
    expect(screen.getByRole('button', { name: 'Prepare cloud connection' })).toBeEnabled();
    await act(async () => { window.history.replaceState({}, '', '/boxes'); window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(await screen.findByText('No boxes yet in this workspace.')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'AWS connections' })).toBeNull();
  });

  it('reloads an AWS accounts link as the one accounts list filtered to AWS, without an Azure operations screen', async () => {
    window.history.replaceState({}, '', '/accounts?cloud=aws');
    renderShell('org-admin');
    expect(await screen.findByText('No AWS accounts connected yet.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Cloud accounts' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Accounts' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('radio', { name: 'AWS' })).toBeChecked();
    expect(screen.queryByText('No boxes yet in this workspace.')).toBeNull();
    expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Create box' })).toBeNull();
  });

  it('keeps unauthorized roles out of the AWS form on direct links', async () => {
    window.history.replaceState({}, '', '/accounts?cloud=aws');
    renderShell('viewer');
    // A viewer has no Cloud accounts: the direct link falls back to the machine list, never the AWS form.
    expect(await screen.findByText('No boxes yet in this workspace.')).toBeVisible();
    expect(screen.queryByLabelText('Connection name')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Cloud account connections' })).toBeNull();
  });

  it('routes AWS VM navigation to provider inventory without Azure operations', async () => {
    window.history.replaceState({}, '', '/accounts?cloud=aws');
    renderShell('org-admin');
    await screen.findByText('No AWS accounts connected yet.');
    // The Machines section's ONE list reads the AWS virtual-machine inventory too (UI redesign wave 3).
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Machines' }));
    expect(await screen.findByText(/No connected AWS accounts/)).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Machines' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(api.cloudConnections.list).toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('cloud')).toBeNull();
    expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Create box' })).toBeNull();
  });

  it('allows FinOps into AWS saved costs without granting connection management', async () => {
    window.history.replaceState({}, '', '/cost?cloud=aws'); renderShell('finops');
    expect(await screen.findByText(/No connected AWS billing scope/)).toBeVisible();
    // The AWS cost screen is the "AWS tagged cost" tab of the Cost section (the page heading is the section name).
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'AWS tagged cost' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Cost' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cloud accounts' })).toBeNull();
    expect(screen.queryByLabelText('Connection name')).toBeNull();
  });

  it('opens the machines list at /boxes and renders the sidebar', async () => {
    await renderShellLoaded('admin');
    // the selected tab says All machines (the h1 and the header name the Machines section); sidebar sections present
    expect(screen.getAllByText('All machines').length).toBeGreaterThan(0);
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Settings' })).toBeTruthy(); // admin nav
  });

  it('navigating the sidebar swaps the content screen', async () => {
    await renderShellLoaded('admin'); // Boxes load settled before we leave the screen
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Roles & RBAC' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Roles & RBAC' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
    expect(screen.getByText('Capability')).toBeTruthy(); // SaasRoles matrix rendered in the content area
  });

  it('maps org-admin → admin so org admins keep admin nav (boundary normalization)', async () => {
    await renderShellLoaded('org-admin');
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Settings' })).toBeTruthy();
  });

  it('an unknown role falls back to least-privilege (no admin-only nav)', async () => {
    await renderShellLoaded('totally-unknown-role');
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).queryByRole('button', { name: 'Settings' })).toBeNull(); // least-privilege fallback → no admin items
    expect(screen.queryByText('Settings & policies')).toBeNull();
  });
});

/**
 * THE MOBILE DRAWER (2026-08-25).
 *
 * `navbar={{ breakpoint: 'sm' }}` alone does NOT collapse anything — without `collapsed`, Mantine renders the navbar
 * full-width and always open, which at 400px filled the viewport and pushed every screen a full screen-height down.
 * Tapping a nav item then looked like it did nothing.
 *
 * jsdom has no real media queries, so these do not assert the WIDTH at which it collapses — Mantine owns that, and a
 * test that mocked matchMedia would only be re-asserting Mantine's own behaviour. What they pin is the half that was
 * MISSING and is ours: a control exists to open and close it, and choosing a destination closes it rather than
 * leaving the drawer over the page the customer just asked for.
 */
describe('mobile navigation drawer', () => {
  it('exposes a real, labelled control for the collapsed navbar', async () => {
    renderShell();
    const burger = await screen.findByRole('button', { name: /open navigation/i });
    expect(burger.tagName).toBe('BUTTON'); // a real button, not a div with a role
    await userEvent.click(burger);
    expect(await screen.findByRole('button', { name: /close navigation/i })).toBeInTheDocument();
  });

  it('closes itself when a destination is chosen — the drawer must not cover the page it just opened', async () => {
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: /open navigation/i }));
    expect(await screen.findByRole('button', { name: /close navigation/i })).toBeInTheDocument();

    // Pick any destination from the nav (a section); the drawer must return to closed.
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /open navigation/i })).toBeInTheDocument();
    });
  });
});
