import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { clearCreateDraft } from './lib/createDraft';
import { useQueryClient } from '@tanstack/react-query';
import { api, setUnauthorizedHandler, gatewayAvailable, GATEWAY_BUILD, gatewayLogin, gatewayLogout, gatewaySession, setGatewayMode } from './api';

interface User {
  username: string;
  role: string;
}

/** Thrown by login() when the password was accepted but an email OTP 2nd factor is still required. */
export class TwoFactorRequiredError extends Error {
  constructor() {
    super('two-factor required');
    this.name = 'TwoFactorRequiredError';
  }
}

interface AuthValue {
  user: User | null;
  ready: boolean;
  login: (username: string, password: string) => Promise<void>;
  /** Complete a login that returned TwoFactorRequiredError, with the emailed code. */
  verifyTwoFactor?: (code: string) => Promise<void>;
  logout: () => Promise<void>;
  /** True when an API GATEWAY fronts this deployment — the Login page then offers SSO (Keycloak). */
  ssoAvailable: boolean;
  /** Full-page navigation into the gateway's OIDC login (design/ARCH-GATEWAY-KEYCLOAK.md §3.1). */
  ssoLogin: () => void;  /**
   * Where the sign-in path stands (UI-F-004): 'checking' while the gateway probe runs in a gateway build,
   * 'available' (SSO button), 'unreachable' (a gateway build whose probe failed — the local form would be a dead end
   * because users live in Keycloak), 'none' (a no-gateway build: the local form). Optional so fixed test values that
   * predate it still type-check; absent, the Login page derives it from `ssoAvailable`.
   */
  ssoState?: SsoState;
  /** Run the gateway probe again (the "Try again" on the unreachable notice). */
  retrySso?: () => void;
}

export type SsoState = 'checking' | 'available' | 'unreachable' | 'none';

// Exported so tests can provide a fixed auth value without the network me() flow.
export const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [ssoAvailable, setSsoAvailable] = useState(false);
  const [ssoState, setSsoState] = useState<SsoState>(GATEWAY_BUILD ? 'checking' : 'none');
  const probeSso = useCallback(() => {
    if (GATEWAY_BUILD) setSsoState('checking');
    gatewayAvailable()
      .then((ok) => {
        setSsoAvailable(ok);
        setSsoState(ok ? 'available' : GATEWAY_BUILD ? 'unreachable' : 'none');
      })
      .catch(() => setSsoState(GATEWAY_BUILD ? 'unreachable' : 'none'));
  }, []);
  // 'session' = legacy in-api login; 'gateway' = BFF cookie session established via Keycloak (coexistence).
  const [authMode, setAuthMode] = useState<'session' | 'gateway'>('session');
  const authModeRef = useRef(authMode);
  authModeRef.current = authMode;
  const queryClient = useQueryClient();

  useEffect(() => {
    // Any 401 from the API (e.g. session expiry) drops us back to login AND purges cached tenant data, so a
    // different next user can never render from the previous user's org context/role (codex: stale-admin leak).
    setUnauthorizedHandler(async () => {
      // GATEWAY MODE GUARD (root fix for the login loop): a stray legacy-endpoint 401 (e.g. /api/auth/me from an
      // old component) must NOT kill a LIVE gateway session — re-check the BFF session and only log out when the
      // session itself is really gone.
      if (authModeRef.current === 'gateway') {
        const gw = await gatewaySession().catch(() => null);
        if (gw) return; // session alive — the 401 was a legacy endpoint, not an expiry
      }
      setUser(null);
      queryClient.clear();
      clearCreateDraft(); // expiry is a user boundary too — the next login may be someone else (codex R2)
    });
    // Legacy in-api session first (coexistence); else a gateway BFF session (Keycloak login); else logged out.
    // NOTE: under a gateway, /api/auth/me can answer 200 with EMPTY fields (the request authenticates via the
    // signed gateway context, but the api-session fields the controller reads are absent) — so the gateway
    // probe must run on an EMPTY me too, not only on a thrown 401 (codex round-2).
    // GATEWAY FIRST (root fix for the login loop): under a gateway, the legacy /api/auth/me ALWAYS 401s and the
    // global 401-handler would wrongly clear a perfectly valid gateway user — so never ask it when a gateway
    // session exists; the legacy endpoint is only the no-gateway fallback.
    gatewaySession()
      .then(async (gw) => {
        if (gw) {
          authModeRef.current = 'gateway'; // SYNCHRONOUS: the 401 handler reads this ref — it must already say
          // 'gateway' when the best-effort /auth/me below runs, or a race could clear a valid user (codex)
          setAuthMode('gateway');
          setGatewayMode(true);
          // Prefer a real name, then the Keycloak username, then email — the opaque userId is the LAST resort
          // so the UI never shows a ULID when a human handle exists (gateway now exposes `username`).
          setUser({ username: gw.displayName ?? gw.username ?? gw.email ?? gw.userId, role: gw.role ?? '' });
          // The gateway payload's role is the ORG role — the GLOBAL platform role (drives platform-admin nav)
          // comes from /auth/me, which now answers under gateway auth too (guard-stamped DB binding). Best-effort:
          // a failure just leaves the org role (no platform nav), never a cleared user.
          const globalMe = await api.me().catch(() => null);
          if (globalMe?.role) {
            setUser({ username: gw.displayName ?? gw.username ?? gw.email ?? gw.userId, role: globalMe.role });
          }
          return;
        }
        const me = await api.me().catch(() => null);
        if (me?.username) setUser({ username: me.username, role: me.role ?? '' });
      })
      .catch(() => undefined)
      .finally(() => setReady(true));
    // Offer SSO on the login screen iff a gateway answers. A failed probe means "no gateway" only in a no-gateway
    // build; in a gateway build it means the sign-in service is unreachable from this address (UI-F-004).
    probeSso();
  }, [queryClient, probeSso]);

  const login = async (username: string, password: string) => {
    // A LOCAL login always (re)enters session mode — a prior gateway session in this SPA lifetime may have
    // expired and left gateway mode on; local mutations must use the LEGACY csrf pair and api.logout (codex
    // round-3: mode is per-AUTHENTICATION, not per-deployment).
    setAuthMode('session');
    setGatewayMode(false);
    const r = await api.login(username, password);
    if ('twoFactorRequired' in r) throw new TwoFactorRequiredError(); // password ok; need the emailed OTP
    setUser({ username: r.username, role: r.role });
  };

  const verifyTwoFactor = async (code: string) => {
    const r = await api.loginTwoFactor(code);
    setUser({ username: r.username, role: r.role });
  };

  /**
   * Sign out — and never CLAIM a sign-out we did not get.
   *
   * The local branch used to end `.catch(() => undefined)`. That turned three different outcomes into one
   * success: the server ended the session, the server refused, and the request never arrived. When the request
   * failed before reaching the server the cookie stayed valid, so the person saw a signed-out screen while their
   * session was still live — and a refresh brought it back. On a shared machine that is the whole risk.
   *
   * `gatewayLogout` had the contract right all along (api.ts: "the caller MUST NOT clear the local signed-in
   * state on a throw"), and `UserMenu` was already written to catch a throw and say "your session is still
   * active". The swallow here is what stopped that path from ever running. Removing it makes both branches obey
   * one rule.
   *
   * A 401 is the exception, and the reason is narrower than "otherwise you'd be stranded" — which is what this
   * comment used to say, and which is not what the code does. `api.ts` fires the global unauthorized handler on
   * the SAME 401 before it throws, so the local state is already cleared and nobody was ever stuck. What the
   * carve-out actually prevents is a LIE: without it the 401 propagates, and `UserMenu` tells the person "your
   * session is still active" — when it is gone and we have just cleared it. A guard defended by the wrong reason
   * is the next thing someone deletes (§1.1).
   */
  const logout = async () => {
    // Best-effort token erasure; a failed cleanup must never prevent ending the application session.
    await api.azureInteractive?.disconnectSession().catch(() => undefined);
    // The draft is cleared AFTER a confirmed sign-out, never before. It used to be cleared here, which was
    // harmless while a failed logout was swallowed and the user was signed out locally regardless — but once the
    // failure propagates (F07), clearing first destroys the customer's in-progress create draft and then leaves
    // them signed in. "The sign-out failed, nothing changed" has to be true, and the pre-call made it false.
    // Session expiry is unaffected: the 401 handler above clears the draft on its own path.
    if (authMode === 'gateway') await gatewayLogout();
    else {
      try {
        await api.logout();
      } catch (err) {
        // Read the status STRUCTURALLY rather than with `instanceof ApiError`: an identity check across module
        // boundaries fails silently when the class is duplicated (two bundles, or a test that mocks the module),
        // and it would fail in the direction that rethrows a legitimate 401 — stranding someone on an expired
        // session. A network error carries no `status`, so it still rethrows.
        if ((err as { status?: unknown } | null)?.status !== 401) throw err;
        // 401 — the session was already gone; falling through clears the local state, which is the truth.
      }
    }
    setUser(null);
    queryClient.clear(); // purge cached org context/tenant data so the next user starts clean (codex)
    clearCreateDraft(); // only now, on a CONFIRMED sign-out: a create draft (SSH key, CIDR, account id) must never
    // cross into another user's session, and a still-mounted form's save-effect may have re-written it mid-logout
  };

  return (
    <AuthContext.Provider value={{ user, ready, login, verifyTwoFactor, logout, ssoAvailable, ssoLogin: gatewayLogin, ssoState, retrySso: probeSso }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
