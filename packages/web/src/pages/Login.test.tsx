import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Login } from './Login';
import { AuthContext, TwoFactorRequiredError } from '../auth';
import { AUTH_LOGIN_FIELDS } from '../ui-model/clusters';
import { _resetCsrf } from '../api';

function renderLogin(value: Partial<React.ComponentProps<typeof AuthContext.Provider>['value']> = {}) {
  const auth = { user: null, ready: true, login: vi.fn(), verifyTwoFactor: vi.fn(), logout: vi.fn(), ...value } as never;
  // respectReducedMotion + the setup.ts `prefers-reduced-motion: reduce` matchMedia mock makes Mantine
  // resolve Transitions SYNCHRONOUSLY, so no animation setTimeout can fire after the test env tears down
  // (a non-deterministic post-teardown timer leak in use-transition; §4.6).
  return {
    auth,
    ...render(
      <MantineProvider theme={{ respectReducedMotion: true }}>
        <AuthContext.Provider value={auth}>
          <Login />
        </AuthContext.Provider>
      </MantineProvider>,
    ),
  };
}
function res(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, statusText: `s${status}`, text: async () => JSON.stringify(body) } as Response;
}

describe('Login screen', () => {
  beforeEach(() => { _resetCsrf(); vi.restoreAllMocks(); });

  it('signs in with username + password', async () => {
    const login = vi.fn().mockResolvedValue(undefined);
    renderLogin({ login });
    await userEvent.type(screen.getByLabelText('Username'), 'alice');
    await userEvent.type(screen.getByLabelText(/Password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('alice', 'pw'));
  });

  it('on TwoFactorRequiredError it shows the OTP step, then verifies the code', async () => {
    const login = vi.fn().mockRejectedValue(new TwoFactorRequiredError());
    const verifyTwoFactor = vi.fn().mockResolvedValue(undefined);
    renderLogin({ login, verifyTwoFactor });
    await userEvent.type(screen.getByLabelText(/Password/i), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByText(/emailed you a 6-digit code/i)).toBeInTheDocument();
    const cells = screen.getAllByRole('textbox'); // the 6 PinInput cells; typing the 1st auto-advances
    await userEvent.type(cells[0], '123456');
    await userEvent.click(screen.getByRole('button', { name: /verify/i }));
    await waitFor(() => expect(verifyTwoFactor).toHaveBeenCalledWith('123456'));
  });

  it('switches to the registration form and back', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(201, { username: 'bob' })));
    renderLogin();
    await userEvent.click(screen.getByRole('button', { name: /create an account/i }));
    expect(await screen.findByText(/At least 12 characters/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /sign in/i })); // the "Sign in" anchor on the register form
    await waitFor(() => expect(screen.getByRole('button', { name: /^Sign in$/i })).toBeInTheDocument());
  });
});

// §4.8 typed inputs + UI-CONSISTENCY auth-login canon (divergence-debt 3): the RENDERED
// accessible order derives from AUTH_LOGIN_FIELDS — reordering the form fails HERE, not in prose.
function canonOrderOf(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('input'))
    .map((el) => el.getAttribute('aria-label') || container.querySelector(`label[for="${el.id}"]`)?.textContent || '')
    .map((l) => AUTH_LOGIN_FIELDS.find((f) => l.startsWith(f.label))?.id) // Mantine appends the required *
    .filter((id): id is string => Boolean(id));
}

describe('auth-login canon + §4.8 username assistance', () => {
  it('renders the auth fields in the canon order (derived from AUTH_LOGIN_FIELDS, not hard-coded)', () => {
    const { container } = renderLogin();
    expect(canonOrderOf(container)).toEqual(AUTH_LOGIN_FIELDS.map((f) => f.id));
  });

  it('the REGISTER variant renders the same canon order (codex R5v2 hardening)', async () => {
    const { container } = renderLogin();
    await userEvent.click(screen.getByRole('button', { name: /create an account/i }));
    await screen.findByText(/At least 12 characters/i);
    expect(canonOrderOf(container)).toEqual(AUTH_LOGIN_FIELDS.map((f) => f.id));
  });

  it('filters impossible username characters as typed and NAMES the allowed set', async () => {
    renderLogin();
    const u = screen.getByLabelText('Username') as HTMLInputElement;
    await userEvent.type(u, 'ali genc!');
    expect(u.value).toBe('aligenc'); // space + ! can never appear (mirror of the API grammar)
    expect(screen.getByText(/Letters, digits/)).toBeTruthy(); // allowed set named
  });

  it('a paste that DROPS username characters is reported, never silently mutated', async () => {
    renderLogin();
    const u = screen.getByLabelText('Username') as HTMLInputElement;
    await userEvent.click(u);
    await userEvent.paste('alice smith!');
    expect(u.value).toBe('alicesmith');
    expect(await screen.findByText(/2 character\(s\) a username can't include — they were removed/)).toBeTruthy();
  });

  // ── gateway/Keycloak SSO affordance (design/ARCH-GATEWAY-KEYCLOAK.md §3.1) ──────────────────────────────
  it('gateway present → SSO-ONLY: single sign-in button, NO local form, NO local register (owner rule)', async () => {
    const ssoLogin = vi.fn();
    renderLogin({ ssoAvailable: true, ssoLogin });
    expect(screen.queryByLabelText('Username')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Password/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create an account/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(ssoLogin).toHaveBeenCalled();
  });

  it('no gateway (probe failed) → the LOCAL form renders (dev/mock fallback), no SSO button', () => {
    renderLogin({ ssoAvailable: false });
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(screen.queryByText(/secure sign-in page/i)).not.toBeInTheDocument();
  });
});

it('never offers Microsoft app login even if an old server advertises it', async () => {
  const fetch = vi.fn(async () => res(200, { enabled: true, personalEnabled: true }));
  vi.stubGlobal('fetch', fetch);
  renderLogin({ ssoAvailable: true, ssoLogin: vi.fn() });
  expect(screen.getByRole('button', { name: /^Sign in$/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Microsoft|Connect Azure/i })).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

// UI-F-003: each sign-in failure says what happened and what to do (happy path: one rendered message per kind).
describe('sign-in failure messages (UI-F-003)', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['wrong password (401)', Object.assign(new Error('Unauthorized'), { status: 401 }), /^Invalid credentials$/],
    ['locked out (429, retryAfterSec 540)', Object.assign(new Error('Too many attempts'), { status: 429, retryAfterSec: 540 }), /try again in 9 minutes/],
    ['backend down (502)', Object.assign(new Error('Bad Gateway'), { status: 502 }), /sign-in service is not reachable/],
    ['no answer at all (network)', new TypeError('Failed to fetch'), /sign-in service is not reachable/],
  ];
  for (const [name, err, expected] of cases) {
    it(name, async () => {
      renderLogin({ login: vi.fn().mockRejectedValue(err) });
      await userEvent.type(screen.getByLabelText(/Password/i), 'pw');
      await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent(expected);
    });
  }
});

// UI-F-004: a gateway build never falls back to the local form.
describe('gateway build sign-in states (UI-F-004)', () => {
  it('while the gateway probe runs it shows a connecting state and no local form', () => {
    renderLogin({ ssoState: 'checking' });
    expect(screen.getByText(/Connecting to the sign-in service/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Username')).not.toBeInTheDocument();
  });

  it('when the gateway cannot be reached it says so and offers a retry, with no local form', async () => {
    const retrySso = vi.fn();
    renderLogin({ ssoState: 'unreachable', retrySso });
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be reached from this address/);
    expect(screen.queryByLabelText('Username')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create an account/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(retrySso).toHaveBeenCalled();
  });
});
