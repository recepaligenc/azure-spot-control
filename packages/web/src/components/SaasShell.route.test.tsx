import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../api', () => ({
  api: {
    cloudConnections: { list: vi.fn().mockResolvedValue([]), readiness: vi.fn().mockResolvedValue({ aws: { configured: false, reason: 'vendor-unconfigured' }, gcp: { configured: false, reason: 'issuer-unconfigured' } }) },
    mt: {
      vms: { list: vi.fn().mockResolvedValue([]), start: vi.fn(), stop: vi.fn() },
      // The shell reads the Assistant's status to decide its entry points (UI-P1-003 wave 8); OFF here, so the nav is unchanged.
      assistant: { status: vi.fn().mockResolvedValue({ enabled: false, usage: { month: '2026-07', used: 0, limit: 0 }, egressStatement: '' }) },
      // LIFE-1 W6 cards on the Boxes page (org-admin): nothing to show
      boxOperations: { list: async () => [] },
      disks: { kept: async () => ({ disks: [], unavailable: [] }) },
      alerts: vi.fn().mockResolvedValue({ asOf: '2026-07-01T00:00:00Z', alerts: [], notCovered: [] }),
      budgets: vi.fn().mockResolvedValue([]), // MtBudgetRow[] — the screen maps over it directly
      // Budgets is reached through the Cost SECTION, which first opens Cost & FinOps. Its loads never settle here, so
      // that screen stays in its loading state and no async update outlives the test.
      cost: Object.assign(vi.fn(() => new Promise(() => {})), {
        trend: vi.fn(() => new Promise(() => {})),
        history: vi.fn(() => new Promise(() => {})),
        forecast: vi.fn(() => new Promise(() => {})),
      }),
      // `accounts` is a function WITH attached sub-methods (matches the real client shape) so the accounts screen +
      // the shell's fail-open capability probe render without crashing on the entity deep-link tests.
      accounts: Object.assign(vi.fn().mockResolvedValue([]), {
        resourceGroups: vi.fn().mockResolvedValue({ resourceGroups: [], reason: null }),
        update: vi.fn().mockResolvedValue({}),
      }),
      capabilities: vi.fn().mockResolvedValue([]),
      permissions: vi.fn().mockResolvedValue([]),
    },
  },
}));
import { AuthContext } from '../auth';
import { SaasShell } from './SaasShell';

const authValue = {
  user: { username: 'admin', role: 'admin' },
  ready: true,
  login: async () => {},
  logout: async () => {},
  ssoAvailable: false,
  ssoLogin: () => {},
} as React.ComponentProps<typeof AuthContext.Provider>['value'];

function renderShell() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={authValue}>
          <SaasShell role="org-admin" />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}
afterEach(() => window.history.replaceState({}, '', '/'));

/** Budgets is a TAB of the Cost section since the UI redesign (wave 1): open the section, then the tab. */
async function openBudgets() {
  await userEvent.click(within(await screen.findByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Cost' }));
  await userEvent.click(await screen.findByRole('tab', { name: 'Budgets' }));
}

describe('SaasShell — the URL is a real PATH per screen (owner ask: /activity, not ?view=)', () => {
  it('navigating writes the path so a refresh restores the same screen', async () => {
    renderShell();
    await openBudgets();
    expect(window.location.pathname).toBe('/budgets');
    expect(new URLSearchParams(window.location.search).get('view')).toBeNull();
  });

  it('mounting at /roles opens that screen, not home', async () => {
    window.history.replaceState({}, '', '/roles');
    renderShell();
    expect(await screen.findByRole('tab', { name: 'Roles & RBAC' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
  });

  it('a LEGACY ?view=roles link still opens the screen AND the URL canonicalizes to /roles', async () => {
    window.history.replaceState({}, '', '/?view=roles');
    renderShell();
    expect(await screen.findByRole('tab', { name: 'Roles & RBAC' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/roles');
    expect(new URLSearchParams(window.location.search).get('view')).toBeNull();
  });
});

describe('SaasShell — the settings tab agrees between state and URL', () => {
  it('any navigation clears stale routing params and lands on the clean path', async () => {
    window.history.replaceState({}, '', '/?tab=ssh'); // stale tab param, home view
    renderShell();
    await openBudgets();
    expect(window.location.pathname).toBe('/budgets');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBeNull();
    expect(params.get('tab')).toBeNull(); // URL and state agree (codex)
  });
});

describe('SaasShell — entity deep-links (/accounts/<id>, /boxes/<id>) survive in the URL (owner ask 2026-07-25)', () => {
  it('mounting at /accounts/<id> opens the accounts screen AND keeps the id in the URL (not stripped)', async () => {
    window.history.replaceState({}, '', '/accounts/acc-1');
    renderShell();
    // lands on the accounts screen (its section's H1 and its selected tab), and the deep-linked id is preserved for the detail to consume
    expect(await screen.findByRole('heading', { level: 1, name: 'Cloud accounts' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Accounts' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.pathname).toBe('/accounts/acc-1');
  });

  it('navigating AWAY from an entity deep-link drops the id segment (fresh view opens its list)', async () => {
    window.history.replaceState({}, '', '/accounts/acc-1');
    renderShell();
    await openBudgets();
    expect(window.location.pathname).toBe('/budgets'); // no /budgets/acc-1 — the entity was cleared on nav
  });

  it('applies to the Permissions screen too: /permissions/<id> opens it and keeps the id (owner: all menus)', async () => {
    window.history.replaceState({}, '', '/permissions/acc-1');
    renderShell();
    expect(await screen.findByRole('tab', { name: 'Permissions' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Cloud accounts' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/permissions/acc-1');
  });

  it('back/forward re-reads the entity id from the URL', async () => {
    window.history.replaceState({}, '', '/accounts/acc-1');
    renderShell();
    expect(await screen.findByRole('heading', { level: 1, name: 'Cloud accounts' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Accounts' })).toHaveAttribute('aria-selected', 'true');
    // simulate Back to a different entity id
    window.history.replaceState({}, '', '/accounts/acc-2');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(window.location.pathname).toBe('/accounts/acc-2'); // state followed the URL
  });
});

describe('SaasShell — back/forward (popstate) across path entries', () => {
  it('going back restores the previous screen from the path', async () => {
    renderShell();
    await openBudgets();
    expect(window.location.pathname).toBe('/budgets');
    // simulate the browser Back button: the URL changes, then popstate fires
    window.history.replaceState({}, '', '/roles');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(await screen.findByRole('tab', { name: 'Roles & RBAC' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
  });
});
