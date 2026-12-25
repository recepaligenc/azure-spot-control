/**
 * Deterministic mock IdP for dev/tests (GATEWAY_MOCK_IDP=true — config REFUSES it in production). Implements
 * the same OidcPort the real Keycloak client does, so the session routes are exercised unchanged: the "IdP"
 * immediately redirects back to /session/callback with the expected state, and completeLogin returns a fixed
 * identity (overridable per test). No network, no crypto — the SEAM is what's under test, not Keycloak.
 */
import { randomUUID } from 'node:crypto';
import type { OidcPort, StartLogin, VerifiedLogin } from './oidc';

export class MockOidc implements OidcPort {
  constructor(private readonly identity: Partial<VerifiedLogin> = {}) {}

  async startLogin(redirectUri: string): Promise<StartLogin> {
    const state = randomUUID();
    return {
      url: `${redirectUri}?code=mock-code&state=${encodeURIComponent(state)}`,
      state,
      nonce: randomUUID(),
      codeVerifier: randomUUID(),
    };
  }

  async completeLogin(callbackUrl: URL, expected: { state: string }): Promise<VerifiedLogin> {
    const state = callbackUrl.searchParams.get('state');
    const code = callbackUrl.searchParams.get('code');
    if (!code || state !== expected.state) throw new Error('mock-oidc: state/code mismatch');
    return {
      idp: this.identity.idp ?? { iss: 'https://mock.idp/realms/idlezero', sub: 'mock-user-1' },
      username: this.identity.username ?? 'mockuser',
      email: this.identity.email ?? 'dev@example.com',
      displayName: this.identity.displayName ?? 'Dev User',
      authStrength: this.identity.authStrength ?? 'pwd+2fa',
      kcSid: this.identity.kcSid ?? 'mock-sid-1',
      idTokenHint: undefined,
      accessExpiresAt: this.identity.accessExpiresAt ?? Math.floor(Date.now() / 1000) + 300,
      refreshToken: this.identity.refreshToken,
    };
  }

  async refresh(refreshToken: string): Promise<{ accessExpiresAt?: number; refreshToken?: string }> {
    if (refreshToken === 'mock-refresh-REVOKED') throw new Error('mock-oidc: session revoked');
    if (refreshToken === 'mock-refresh-NOEXPIRY') return { refreshToken }; // succeeds but yields NO expiry → must fail closed
    return { accessExpiresAt: Math.floor(Date.now() / 1000) + 300, refreshToken };
  }

  endSessionUrl(): string | null {
    return null; // no IdP session to end — BFF session destruction is the whole logout
  }

  async verifyBackchannelLogout(logoutToken: string): Promise<{ sid?: string }> {
    // test hook: the "token" is the sid itself, prefixed — anything else is invalid
    if (!logoutToken.startsWith('mock-logout:')) throw new Error('mock-oidc: invalid logout token');
    return { sid: logoutToken.slice('mock-logout:'.length) };
  }
}
