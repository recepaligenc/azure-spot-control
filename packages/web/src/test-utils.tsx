import type { ReactNode } from 'react';
import { render } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { AuthContext } from './auth';
import { handle, resetMockState, setRole, setScenario, type Scenario } from '@idlezero/web-mock';

// Wire global.fetch to the real mock handlers so component tests exercise the same
// data + RBAC + scenarios the running prototype does.
export function installMockFetch(): void {
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://localhost');
    // the query is part of the request (e.g. GET /mt/disks?state=kept is refused without it), as in the browser seam
    const path = u.pathname.replace(/^\/api/, '') + u.search;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = undefined;
      }
    }
    const r = handle(method, path, body);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: `s${r.status}`,
      text: async () => JSON.stringify(r.body),
      // The administrator's page reads `json()` directly, as the browser's Response offers it (round 7W): without it the
      // public handoff page could not be exercised on mock data at all.
      json: async () => JSON.parse(JSON.stringify(r.body)),
    } as Response;
  }) as never;
}

export function renderWithMock(ui: ReactNode, role = 'admin', scenario: Scenario = 'healthy') {
  // Reset the in-memory mock store to its seed FIRST so each test is order-independent
  // (web-mock/data.ts §16): a prior test's mutations (e.g. a connected account) must not
  // leak into the next — the cause of the SaasAccounts e2e test passing alone but failing
  // in the full suite once other tests mutate the shared account store.
  resetMockState();
  setRole(role as never);
  setScenario(scenario);
  installMockFetch();
  const authValue = { user: { username: role, role }, ready: true, login: async () => {}, logout: async () => {}, ssoAvailable: false, ssoLogin: () => {} };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    // respectReducedMotion + the setup.ts reduced-motion matchMedia mock resolves Transitions synchronously,
    // so animation timers can't outlive teardown (§4.6).
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <Notifications />
      <ModalsProvider>
        <AuthContext.Provider value={authValue}>
          <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
        </AuthContext.Provider>
      </ModalsProvider>
    </MantineProvider>,
  );
}
