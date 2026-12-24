/**
 * Signing out must never CLAIM a sign-out the server did not give us (F07, plan/code review 2026-09-08).
 *
 * The reproduction the review recorded, and the first test below: Alice signs in, the logout request fails
 * before reaching the server, the app shows a signed-out screen — and a remount brings Alice straight back,
 * because the session cookie was never invalidated. On a shared machine that is the whole risk.
 *
 * `gatewayLogout` already documented the correct contract ("the caller MUST NOT clear the local signed-in state
 * on a throw") and `UserMenu` was already written to catch a throw and tell the user their session is still
 * active. The `.catch(() => undefined)` in the local branch is what stopped that path from ever running.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

/**
 * Capture what `logout()` did, without `await expect(act(...)).rejects`.
 *
 * That pattern is a FALSE GREEN here: the rejection escapes the assertion chain, vitest reports it as an
 * "unhandled error" and still prints a ✓ for the test. Proven while mutation-testing this very file — the fix was
 * reverted and all four tests still passed. The error is captured in the test body instead, so a wrong outcome
 * fails the test rather than decorating the run with a warning nobody reads.
 */
async function runLogout(fn: () => Promise<void>): Promise<Error | null> {
  let caught: Error | null = null;
  await act(async () => {
    await fn().catch((e: Error) => {
      caught = e;
    });
  });
  return caught;
}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('./api', () => ({
  api: { me: vi.fn(), logout: vi.fn(), login: vi.fn() },
  setUnauthorizedHandler: vi.fn(),
  gatewayAvailable: vi.fn().mockResolvedValue(false),
  GATEWAY_BUILD: false, // UI-F-004: a no-gateway build (local form)
  gatewaySession: vi.fn().mockResolvedValue(null),
  gatewayLogin: vi.fn(),
  gatewayLogout: vi.fn(),
  setGatewayMode: vi.fn(),
}));
vi.mock('./lib/createDraft', () => ({ clearCreateDraft: vi.fn(), hasCreateDraft: vi.fn(() => false) }));

import { api } from './api';
import { AuthProvider, useAuth } from './auth';

let doLogout: () => Promise<void>;

function Probe() {
  const { user, ready, logout } = useAuth();
  doLogout = logout;
  if (!ready) return <div>loading</div>;
  return <div>{user ? `user:${user.username}` : 'logged-out'}</div>;
}

function renderProvider() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('AuthProvider — sign-out only when the server actually signed us out', () => {
  beforeEach(() => vi.clearAllMocks());

  it('THE REGRESSION: a logout that never reached the server leaves the user SIGNED IN', async () => {
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    expect(await screen.findByText('user:alice')).toBeTruthy();

    // The request dies in the network stack — no status, because there was no response.
    vi.mocked(api.logout).mockRejectedValue(new Error('Failed to fetch'));

    // The failure must REACH the caller: UserMenu is written to catch it and say the session is still active.
    const err = await runLogout(doLogout);
    expect(err, 'logout must PROPAGATE the failure, not swallow it').not.toBeNull();
    expect(String((err as unknown as Error).message)).toMatch(/Failed to fetch/);

    // And the screen must NOT show a signed-out state, because the session cookie is still valid.
    expect(screen.queryByText('logged-out')).toBeNull();
    expect(screen.getByText('user:alice')).toBeTruthy();
  });

  it('a 5xx refusal also keeps the user signed in — the session survived', async () => {
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    await screen.findByText('user:alice');

    vi.mocked(api.logout).mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    const err = await runLogout(doLogout);
    expect(err, 'a 5xx is a refusal, not a sign-out').not.toBeNull();
    expect(String((err as unknown as Error).message)).toMatch(/server error/);
    expect(screen.getByText('user:alice')).toBeTruthy();
  });

  it('a 401 is NOT a failure — the session was already gone, so the local state is cleared', async () => {
    // Treating this as an error would strand someone on an expired session with no way to clear it.
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    await screen.findByText('user:alice');

    vi.mocked(api.logout).mockRejectedValue(Object.assign(new Error('unauthorized'), { status: 401 }));
    const err = await runLogout(doLogout);
    expect(err, 'a 401 means the session was already gone — not an error to surface').toBeNull();
    expect(await screen.findByText('logged-out')).toBeTruthy();
  });

  it('a successful logout signs the user out', async () => {
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    await screen.findByText('user:alice');

    vi.mocked(api.logout).mockResolvedValue(undefined as never);
    const err = await runLogout(doLogout);
    expect(err).toBeNull();
    expect(await screen.findByText('logged-out')).toBeTruthy();
  });
});

/**
 * A failed sign-out must change NOTHING (F07-3, found by the adversarial pass).
 *
 * `clearCreateDraft()` used to run before the request. That was harmless while a failure was swallowed and the
 * user was signed out locally anyway — but once the failure propagates, clearing first destroys the customer's
 * in-progress create draft and then leaves them signed in, so UserMenu's "your session is still active" is true
 * and "nothing changed" is not.
 */
import { clearCreateDraft } from './lib/createDraft';

describe('a failed sign-out changes nothing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does NOT clear the create draft when the sign-out fails', async () => {
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    await screen.findByText('user:alice');

    vi.mocked(api.logout).mockRejectedValue(new Error('Failed to fetch'));
    const err = await runLogout(doLogout);
    expect(err).not.toBeNull();
    expect(clearCreateDraft).not.toHaveBeenCalled();
    expect(screen.getByText('user:alice')).toBeTruthy();
  });

  it('DOES clear the draft on a successful sign-out — it must never cross into another user session', async () => {
    vi.mocked(api.me).mockResolvedValue({ username: 'alice', role: 'org-admin' } as never);
    renderProvider();
    await screen.findByText('user:alice');

    vi.mocked(api.logout).mockResolvedValue(undefined as never);
    await runLogout(doLogout);
    expect(clearCreateDraft).toHaveBeenCalled();
  });
});
