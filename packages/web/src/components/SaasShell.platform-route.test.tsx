import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
      platformOrgs: vi.fn().mockResolvedValue([]),
      systemHealth: vi.fn().mockRejectedValue(new Error('not under test here')),
    },
    platformBilling: { subscriptions: vi.fn().mockResolvedValue({ subscriptions: [], summary: {} }), invoices: vi.fn(), cancel: vi.fn(), reconcile: vi.fn(), reconcileStatus: vi.fn() },
  },
}));
import { AuthContext } from '../auth';
import { SaasShell } from './SaasShell';

const authValue = {
  user: { username: 'admin', role: 'admin' }, ready: true,
  login: async () => {}, logout: async () => {}, ssoAvailable: false, ssoLogin: () => {},
} as React.ComponentProps<typeof AuthContext.Provider>['value'];

function renderAt(path: string, platformAdmin: boolean) {
  window.history.replaceState({}, '', path);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={authValue}>
          <SaasShell role="org-admin" platformAdmin={platformAdmin} />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}
afterEach(() => window.history.replaceState({}, '', '/'));

describe('DIRECT /platform deep link (owner report: /platform çalışmıyor)', () => {
  it('a platform admin landing on /platform gets the Platform console, not home', async () => {
    renderAt('/platform', true);
    expect(await screen.findByRole('tab', { name: 'Platform console' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
  });

  it('a NON-platform admin landing on /platform falls back to home safely (no crash, no leak)', async () => {
    renderAt('/platform', false);
    expect(await screen.findByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
  });
});
