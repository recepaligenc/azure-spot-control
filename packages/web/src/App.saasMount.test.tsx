import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { _resetCsrf } from './api';

function res(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, statusText: `status ${status}`, text: async () => JSON.stringify(body) } as Response;
}
function routeFetch(routes: Array<[string, () => Response]>) {
  return vi.fn(async (url: string) => {
    for (const [prefix, fn] of routes) if (url.startsWith(prefix)) return fn();
    return res(404, {});
  });
}
/**
 * An admin-only sidebar entry. Since the UI redesign (wave 1) "Settings & policies" is a tab of the Settings SECTION,
 * and that section also holds the Platform console — which these sessions (session role admin = GLOBAL platform admin)
 * rightly see — so the section itself is no longer admin-only. New machine is: an org-admin-only section (money).
 */
const adminOnlySection = () => within(screen.getByRole('navigation', { name: 'Primary' })).queryByRole('button', { name: /^New machine/ });

function renderApp() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider><QueryClientProvider client={qc}><App /></QueryClientProvider></MantineProvider>,
  );
}

describe('SaaS shell is the DEFAULT app (no ?saas=1 flag — cut-over L1)', () => {
  // These tests assert the role-driven nav on the boxes list, so they open '/boxes' (home is the Overview since wave 2).
  beforeEach(() => { _resetCsrf(); vi.restoreAllMocks(); window.history.pushState({}, '', '/boxes'); });
  afterEach(() => { window.history.pushState({}, '', '/'); });

  it('an org-admin gets the SaaS shell (Boxes + admin nav) — driven by the ACTIVE-ORG role, no flag', async () => {
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'admin', role: 'admin' })],
      ['/api/orgs/context', () => res(200, { orgId: 'o1', role: 'org-admin' })],
      ['/api/mt/vms', () => res(200, [])],
    ]) as never;
    renderApp();
    expect(await screen.findByText(/No boxes yet in this workspace/i)).toBeInTheDocument();
    expect(adminOnlySection()).toBeInTheDocument(); // admin-only SaaS nav item
  });

  it('nav follows the ORG role, NOT the session role: session=admin but org=operator → operator nav (no admin items)', async () => {
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'sam', role: 'admin' })], // legacy session role says admin…
      ['/api/orgs/context', () => res(200, { orgId: 'o1', role: 'operator' })], // …but the ACTIVE-ORG role is operator
      ['/api/mt/vms', () => res(200, [])],
    ]) as never;
    renderApp();
    expect(await screen.findByText(/No boxes yet in this workspace/i)).toBeInTheDocument();
    // legacy app is gone: the one "Machines" heading is the shell's section title (the page h1 is the section name)
    expect(screen.getAllByRole('heading', { name: 'Machines' })).toEqual([screen.getByRole('heading', { level: 1, name: 'Machines' })]);
    expect(adminOnlySection()).toBeNull(); // operator must NOT see the admin-only nav (org role wins)
  });

  it('authed but no org membership → "No organization" state, not the SaaS shell', async () => {
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'nobody', role: 'admin' })],
      ['/api/orgs/context', () => res(403, { error: 'no membership' })],
    ]) as never;
    renderApp();
    expect(await screen.findByText('No organization')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Azure boxes' })).toBeNull();
  });

  it('REGRESSION: a SHARED QueryClient does not leak the previous user’s org role to the next user (codex)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderShared = () =>
      render(<MantineProvider><QueryClientProvider client={qc}><App /></QueryClientProvider></MantineProvider>);
    // User 1 — admin / org-admin: sees the admin-only nav.
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'admin', role: 'admin' })],
      ['/api/orgs/context', () => res(200, { orgId: 'o1', role: 'org-admin' })],
      ['/api/mt/vms', () => res(200, [])],
    ]) as never;
    const { unmount } = renderShared();
    expect(await screen.findByRole('button', { name: /^New machine/ })).toBeInTheDocument();
    unmount();
    // User 2 — DIFFERENT identity, operator role, SAME QueryClient: must NOT render the cached admin nav.
    global.fetch = routeFetch([
      ['/api/auth/me', () => res(200, { username: 'sam', role: 'admin' })],
      ['/api/orgs/context', () => res(200, { orgId: 'o1', role: 'operator' })],
      ['/api/mt/vms', () => res(200, [])],
    ]) as never;
    renderShared();
    expect(await screen.findByText(/No boxes yet in this workspace/i)).toBeInTheDocument();
    expect(adminOnlySection()).toBeNull(); // no stale org-admin nav from the shared cache
  });
});
