import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { _resetCsrf } from './api';

function res(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    text: async () => JSON.stringify(body),
  } as Response;
}

function routeFetch(routes: Array<[string, () => Response]>) {
  return vi.fn(async (url: string) => {
    for (const [prefix, fn] of routes) if (url.startsWith(prefix)) return fn();
    return res(404, {});
  });
}

// The App mounts the full SaaS shell, which fires SEVERAL queries on load (auth/me · orgs/context · mt/vms ·
// mt/alerts · notifications). A test asserts on one of them and ends; the others can still be in flight, and their
// cache updates then land AFTER the env tears down — a non-deterministic "update after teardown" that fails the run
// even when every assertion passed (§4.6). Fix at the React-Query seam: `gcTime: 0` drops each query the instant its
// component unmounts, and `afterEach → qc.clear()` cancels/removes anything still pending, so nothing updates the
// (gone) tree post-teardown. Keep the client at module scope so the afterEach can reach the one the test created.
let qc: QueryClient | undefined;
function renderApp() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <MantineProvider>
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

describe('App auth gate', () => {
  beforeEach(() => {
    _resetCsrf();
    vi.restoreAllMocks();
  });
  afterEach(async () => {
    // DRAIN before teardown (§4.6). The shell fires several queries on load (auth/me, orgs/context, mt/vms, mt/alerts,
    // notifications); a test asserts on ONE and ends while the others are still fetching, and their fetch promises
    // (mocked but resolved on a microtask via `text: async () => …`) settle AFTER the env tears down → the
    // "caught after test environment was torn down" flake. Neither gcTime:0, qc.clear, nor cancelQueries alone killed
    // it (the underlying fetch has no AbortSignal). So WAIT for every in-flight query to settle here, while `window`
    // still exists, THEN cancel + clear — nothing is left pending to resolve post-teardown.
    if (qc) {
      for (let i = 0; i < 40 && qc.isFetching() > 0; i++) await new Promise((r) => setTimeout(r, 5));
      await qc.cancelQueries();
      qc.clear();
      qc = undefined;
    }
  });

  it('shows the login screen when not authenticated (me → 401)', async () => {
    global.fetch = routeFetch([['/api/auth/me', () => res(401, { message: 'Authentication required' })]]) as never;
    renderApp();
    expect(await screen.findByText('Sign in to manage your machines')).toBeInTheDocument();
  });

  it('shows the SaaS shell (Overview) when authenticated — SaaS is the default app now', async () => {
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'admin', role: 'admin' })],
      ['/api/orgs/context', () => res(200, { orgId: 'o1', role: 'org-admin' })], // UI authority = active-ORG role
      ['/api/mt/vms', () => res(200, [])],
    ]) as never;
    renderApp();
    // The home URL opens the Overview (UI redesign wave 2); the legacy "Machines" page is no longer the default.
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Machines' })).toBeNull();
    // Every Overview read settles (the unrouted ones fail soft) before the test ends — nothing updates after teardown.
    await waitFor(() => {
      expect(screen.queryAllByLabelText(/^Loading/)).toHaveLength(0);
      expect(screen.queryByText('…')).toBeNull();
    });
    expect(screen.getAllByText('Nothing needs attention').length).toBeGreaterThan(0);
  });

  it('shows a "No organization" state when authenticated but with no active-org membership (context → 403)', async () => {
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'nobody', role: 'admin' })], // session role admin, but NO org membership
      ['/api/orgs/context', () => res(403, { error: 'no membership' })],
    ]) as never;
    renderApp();
    expect(await screen.findByText('No organization')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Azure boxes' })).toBeNull(); // no SaaS shell without an org
  });
});
