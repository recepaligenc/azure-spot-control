/**
 * Gateway-session detection in AuthProvider (design/ARCH-GATEWAY-KEYCLOAK.md §3.1 + codex round-2 finding):
 * under a gateway, /api/auth/me can answer 200 with EMPTY fields (the request authenticates via the signed
 * context, not an api session) — the provider must STILL detect the gateway BFF session and enter gateway mode.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const setGatewayMode = vi.fn();
vi.mock('./api', () => ({
  api: { me: vi.fn(), logout: vi.fn(), login: vi.fn() },
  setUnauthorizedHandler: vi.fn(),
  gatewayAvailable: vi.fn().mockResolvedValue(true),
  GATEWAY_BUILD: true, // UI-F-004: a gateway build
  gatewaySession: vi.fn(),
  gatewayLogin: vi.fn(),
  gatewayLogout: vi.fn(),
  setGatewayMode: (on: boolean) => setGatewayMode(on),
}));

import { api, gatewaySession } from './api';
import { AuthProvider, useAuth } from './auth';

function Probe() {
  const { user, ready } = useAuth();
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

describe('AuthProvider — gateway session detection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('an EMPTY 200 /api/auth/me (gateway-authenticated, no api session) still detects the BFF session', async () => {
    vi.mocked(api.me).mockResolvedValue({} as never);
    vi.mocked(gatewaySession).mockResolvedValue({ userId: 'u1', displayName: 'Dev User', role: 'org-admin' } as never);
    renderProvider();
    expect(await screen.findByText('user:Dev User')).toBeInTheDocument();
    expect(setGatewayMode).toHaveBeenCalledWith(true); // mutations now use the gateway csrf pair
  });

  it('a THROWN /api/auth/me (legacy 401) also probes the gateway session', async () => {
    vi.mocked(api.me).mockRejectedValue(new Error('401'));
    vi.mocked(gatewaySession).mockResolvedValue({ userId: 'u1', email: 'a@b.c' } as never);
    renderProvider();
    expect(await screen.findByText('user:a@b.c')).toBeInTheDocument();
  });

  it('shows the Keycloak username (preferred_username) when no display name — NEVER the opaque userId', async () => {
    vi.mocked(api.me).mockResolvedValue({} as never);
    // admin-style identity: no display name, no email — only the username + the ULID userId
    vi.mocked(gatewaySession).mockResolvedValue({ userId: 'u07ab707ff0d2e6e9d', username: 'admin', role: 'org-admin' } as never);
    renderProvider();
    expect(await screen.findByText('user:admin')).toBeInTheDocument();
  });

  it('a real display name STILL wins over the username handle (displayName is more meaningful)', async () => {
    vi.mocked(api.me).mockResolvedValue({} as never);
    vi.mocked(gatewaySession).mockResolvedValue({ userId: 'u1', username: 'admin', displayName: 'Ada Lovelace' } as never);
    renderProvider();
    expect(await screen.findByText('user:Ada Lovelace')).toBeInTheDocument();
  });

  it('no api session AND no gateway session → logged out (login screen)', async () => {
    vi.mocked(api.me).mockResolvedValue({} as never);
    vi.mocked(gatewaySession).mockResolvedValue(null);
    renderProvider();
    expect(await screen.findByText('logged-out')).toBeInTheDocument();
  });

  it('a LOCAL login after an expired gateway session RESETS the mode (legacy csrf + api.logout)', async () => {
    vi.mocked(api.me).mockResolvedValue({} as never);
    vi.mocked(gatewaySession).mockResolvedValue({ userId: 'u1', displayName: 'Dev User' } as never);
    vi.mocked(api.login).mockResolvedValue({ username: 'alice', role: 'operator' } as never);
    let doLogin: ((u: string, p: string) => Promise<void>) | undefined;
    function Grab() {
      const { login, ready } = useAuth();
      doLogin = login;
      return <div>{ready ? 'ready' : 'loading'}</div>;
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <Grab />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await screen.findByText('ready');
    expect(setGatewayMode).toHaveBeenCalledWith(true); // gateway session was live first
    setGatewayMode.mockClear();
    await doLogin!('alice', 'pw'); // …it expires; the user signs in LOCALLY
    expect(setGatewayMode).toHaveBeenCalledWith(false); // mode follows the AUTHENTICATION, not the deployment
  });
});
