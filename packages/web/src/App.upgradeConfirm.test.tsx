/**
 * Returning from Stripe Checkout must not announce a plan the server has not confirmed (F10, 2026-09-08).
 *
 * The old effect fired a green "Subscription updated" the instant `?upgraded=<tier>` appeared, with zero
 * entitlement reads — so a webhook still in flight showed success over an unchanged plan, and the tier in the
 * message was whatever the address bar said. These tests pin both halves: the claim waits for the server, and the
 * tier shown comes from the server's answer rather than from the URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const show = vi.fn();
const update = vi.fn();
vi.mock('@mantine/notifications', () => ({ notifications: { show: (a: unknown) => show(a), update: (a: unknown) => update(a) } }));
vi.mock('./lib/createDraft', () => ({ hasCreateDraft: () => false, clearCreateDraft: vi.fn() }));

const billingMe = vi.fn();

/**
 * The SaaS shell fans out several queries on mount (`api.mt.vms.list`, alerts, notifications, …), at arbitrary
 * nesting. A one-level stub makes the shell throw INSIDE a React commit, which vitest reports as an unhandled
 * error and — measured — exits 1 while still printing "4 passed". So the stub is recursive and callable, and
 * every call hangs: this file is about the confirmation effect, and a query that never settles simply never
 * distracts it. `then` is excluded so the proxy is never mistaken for a thenable.
 */
function deepStub(): unknown {
  const fn = () => new Promise(() => {});
  return new Proxy(fn, {
    get: (_t, prop) => (prop === 'then' ? undefined : deepStub()),
    apply: () => new Promise(() => {}),
  });
}
vi.mock('./api', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    api: {
      me: vi.fn().mockResolvedValue({ username: 'alice', role: 'org-admin' }),
      orgContext: vi.fn().mockResolvedValue({ role: 'org-admin', orgId: 'o1', orgName: 'Acme' }),
      billing: { me: () => billingMe() },
      mt: deepStub(),
    },
    setUnauthorizedHandler: vi.fn(),
    gatewayAvailable: vi.fn().mockResolvedValue(false),
    gatewaySession: vi.fn().mockResolvedValue(null),
    gatewayLogin: vi.fn(),
    gatewayLogout: vi.fn(),
    setGatewayMode: vi.fn(),
  };
});

import { App } from './App';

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

describe('returning from Checkout — the URL is not evidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/?upgraded=enterprise');
  });
  afterEach(() => {
    qc?.clear();
    window.history.replaceState({}, '', '/');
  });

  it('shows a PENDING state first and never claims success before the server answers', async () => {
    billingMe.mockReturnValue(new Promise(() => {})); // never settles — the read is still in flight
    renderApp();
    await waitFor(() => expect(show).toHaveBeenCalled());
    const first = show.mock.calls[0][0] as { color?: string; title?: string; loading?: boolean };
    expect(first.loading, 'the first notification must be a pending state').toBe(true);
    expect(first.color).not.toBe('green');
    expect(String(first.title)).toMatch(/confirming/i);
    expect(update).not.toHaveBeenCalled();
  });

  it('THE REGRESSION: when the plan has NOT changed yet, it does not say "updated"', async () => {
    // Payment complete, entitlement webhook still in flight — the exact case the old code called success.
    billingMe.mockResolvedValue({ planTier: 'free', status: 'active', entitlement: {}, canGrow: true, reason: '', usage: {} });
    renderApp();
    await waitFor(() => expect(update).toHaveBeenCalled());
    const u = update.mock.calls[0][0] as { color?: string; title?: string; message?: string };
    expect(u.color).not.toBe('green');
    expect(String(u.title)).toMatch(/hasn.t changed yet/i);
    expect(String(u.title)).not.toMatch(/payment received/i); // the client cannot know a payment happened
    // It must state the plan the SERVER reports, and must never echo the tier from the URL — those two
    // assertions together are the whole finding: the address bar is not evidence of an entitlement.
    expect(String(u.message)).toMatch(/Free/);
    expect(String(u.message)).not.toMatch(/Enterprise/);
  });

  it('confirms success only when the SERVER reports the new tier, and uses the server label', async () => {
    billingMe.mockResolvedValue({ planTier: 'enterprise', status: 'active', entitlement: {}, canGrow: true, reason: '', usage: {} });
    renderApp();
    await waitFor(() => expect(update).toHaveBeenCalled());
    const u = update.mock.calls[0][0] as { color?: string; title?: string; message?: string };
    expect(u.color).toBe('green');
    expect(String(u.title)).toMatch(/updated/i);
    expect(String(u.message)).toMatch(/Enterprise/);
  });

  it('a failed entitlement read is reported honestly, never as success', async () => {
    billingMe.mockRejectedValue(new Error('offline'));
    renderApp();
    await waitFor(() => expect(update).toHaveBeenCalled());
    const u = update.mock.calls[0][0] as { color?: string; title?: string };
    expect(u.color).not.toBe('green');
    expect(String(u.title)).toMatch(/could not confirm/i);
  });

  it('THE NARROWER FALSE CLAIM: a matching tier with a non-entitling status is NOT success', async () => {
    // An `incomplete` subscription carries the purchased planTier but entitles at FREE
    // (subscription-state.ts:41-43), so a tier-only check announces a plan the org does not have.
    billingMe.mockResolvedValue({ planTier: 'enterprise', status: 'incomplete', entitlement: {}, canGrow: true, reason: 'incomplete-never-confirmed', usage: {} });
    renderApp();
    await waitFor(() => expect(update).toHaveBeenCalled());
    const u = update.mock.calls[0][0] as { color?: string; title?: string; message?: string };
    expect(u.color).not.toBe('green');
    expect(String(u.title)).toMatch(/hasn.t changed yet/i);
    expect(String(u.message)).toMatch(/incomplete/);
  });
});
